const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = parseInt(process.env.PORT || '3030', 10);
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const TRACKS_DIR = path.join(ROOT_DIR, 'tracks');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const YT_CACHE_DIR = path.join(DATA_DIR, 'yt-cache');
const COVERS_DIR = path.join(DATA_DIR, 'covers');
const STEMS_DIR = path.join(DATA_DIR, 'stems');
const VENDOR_DIR = path.join(ROOT_DIR, '.vendor');
const CRATE_FILE = path.join(DATA_DIR, 'crate.json');

for (const dir of [PUBLIC_DIR, TRACKS_DIR, DATA_DIR, YT_CACHE_DIR, COVERS_DIR, STEMS_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.webm': 'audio/webm',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac'
};

const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.opus', '.m4a', '.webm', '.aac', '.flac']);

const activeYtJobs = new Map();
const activeStemJobs = new Map();
const activeBpmJobs = new Map();
const bpmResultCache = new Map();
const ytSearchCache = new Map();
const MAX_CACHE_BYTES = 1500 * 1024 * 1024; // 1.5 GB automatic LRU ceiling

let audioAnalysisModulePromise = null;
function loadAudioAnalysisModule() {
  if (!audioAnalysisModulePromise) {
    const modPath = path.join(PUBLIC_DIR, 'js', 'shared', 'audioAnalysis.mjs');
    audioAnalysisModulePromise = import(`file://${modPath}`);
  }
  return audioAnalysisModulePromise;
}

let mmModulePromise = null;
function loadMusicMetadata() {
  if (!mmModulePromise) {
    mmModulePromise = import('music-metadata').catch(() => null);
  }
  return mmModulePromise;
}

async function parseAudioMetadata(filePath, fallbackTitle) {
  const result = {
    title: fallbackTitle,
    artist: 'Local Vinyl File',
    bpm: null,
    thumbnail: null
  };
  try {
    const mm = await loadMusicMetadata();
    if (!mm) return result;
    const meta = await mm.parseFile(filePath, { duration: false });
    if (meta && meta.common) {
      if (meta.common.title) result.title = meta.common.title.trim();
      if (meta.common.artist) result.artist = meta.common.artist.trim();
      if (meta.common.bpm && Number.isFinite(meta.common.bpm)) {
        result.bpm = Math.round(meta.common.bpm * 10) / 10;
      }
      if (Array.isArray(meta.common.picture) && meta.common.picture.length > 0) {
        const pic = meta.common.picture[0];
        const ext = pic.format && pic.format.includes('png') ? '.png' : '.jpg';
        const hash = crypto.createHash('sha1').update(filePath).digest('hex').slice(0, 14);
        const coverName = `${hash}${ext}`;
        fs.writeFileSync(path.join(COVERS_DIR, coverName), pic.data);
        result.thumbnail = `/covers/${coverName}`;
      }
    }
  } catch {}
  return result;
}

function resolvePythonBin() {
  const candidates = [
    '/opt/homebrew/Caskroom/miniconda/base/bin/python3',
    '/opt/homebrew/bin/python3',
    '/usr/bin/python3',
    'python3'
  ];
  for (const c of candidates) {
    if (c === 'python3' || fs.existsSync(c)) return c;
  }
  return 'python3';
}

function resolveFfmpegBin() {
  if (fs.existsSync('/opt/homebrew/bin/ffmpeg')) return '/opt/homebrew/bin/ffmpeg';
  if (fs.existsSync('/usr/local/bin/ffmpeg')) return '/usr/local/bin/ffmpeg';
  return 'ffmpeg';
}

function findCachedYtFile(videoId) {
  if (!fs.existsSync(YT_CACHE_DIR)) return null;
  const prefix = `${videoId}.`;
  const files = fs.readdirSync(YT_CACHE_DIR);
  const hit = files.find(
    (f) => f.startsWith(prefix) && !f.endsWith('.part') && !f.endsWith('.ytdl')
  );
  return hit || null;
}

function extractYouTubeAudio(videoId) {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return Promise.reject(new Error('Invalid YouTube video ID'));
  }

  const cached = findCachedYtFile(videoId);
  if (cached) {
    return Promise.resolve({
      ready: true,
      cached: true,
      audioUrl: `/yt-cache/${encodeURIComponent(cached)}`
    });
  }

  if (activeYtJobs.has(videoId)) {
    return activeYtJobs.get(videoId);
  }

  const job = new Promise((resolve) => {
    const pyBin = resolvePythonBin();
    const outTemplate = path.join(YT_CACHE_DIR, `${videoId}.%(ext)s`);
    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;

    const env = {
      ...process.env,
      PYTHONPATH: VENDOR_DIR + (process.env.PYTHONPATH ? `:${process.env.PYTHONPATH}` : ''),
      PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`
    };

    const args = [
      '-m',
      'yt_dlp',
      '--no-playlist',
      '--no-warnings',
      '-f',
      'bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio',
      '-o',
      outTemplate,
      watchUrl
    ];

    const proc = spawn(pyBin, args, { env });
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve({ ready: false, fallback: 'iframe', reason: 'timeout' });
    }, 45000);

    proc.on('close', (code) => {
      clearTimeout(timeout);
      const savedFile = findCachedYtFile(videoId);
      if (code === 0 && savedFile) {
        resolve({
          ready: true,
          cached: false,
          audioUrl: `/yt-cache/${encodeURIComponent(savedFile)}`
        });
      } else {
        console.warn('[yt-audio fallback]', videoId, stderr.slice(0, 240));
        resolve({ ready: false, fallback: 'iframe', reason: 'extract_failed' });
      }
    });

    proc.on('error', () => {
      clearTimeout(timeout);
      resolve({ ready: false, fallback: 'iframe', reason: 'spawn_error' });
    });
  }).finally(() => {
    activeYtJobs.delete(videoId);
  });

  activeYtJobs.set(videoId, job);
  return job;
}

function resolveLocalAudioPathFromUrl(audioUrl) {
  if (!audioUrl || typeof audioUrl !== 'string') return null;
  const decoded = decodeURIComponent(audioUrl.split('?')[0]);
  if (decoded.startsWith('/tracks/')) {
    const base = path.basename(decoded.slice('/tracks/'.length));
    const full = path.join(TRACKS_DIR, base);
    return fs.existsSync(full) ? full : null;
  }
  if (decoded.startsWith('/yt-cache/')) {
    const base = path.basename(decoded.slice('/yt-cache/'.length));
    const full = path.join(YT_CACHE_DIR, base);
    return fs.existsSync(full) ? full : null;
  }
  return null;
}

function getStemCacheInfo(localAudioPath) {
  const key = crypto.createHash('sha1').update(localAudioPath).digest('hex').slice(0, 16);
  const outDir = path.join(STEMS_DIR, key);
  const vocalsFile = path.join(outDir, 'vocals.m4a');
  const instFile = path.join(outDir, 'instrumental.m4a');
  const drumsFile = path.join(outDir, 'drums.m4a');
  const bassFile = path.join(outDir, 'bass.m4a');
  const otherFile = path.join(outDir, 'other.m4a');
  const exists = fs.existsSync(vocalsFile) && fs.existsSync(instFile);
  const has4Stems =
    fs.existsSync(vocalsFile) &&
    fs.existsSync(drumsFile) &&
    fs.existsSync(bassFile) &&
    fs.existsSync(otherFile);
  return {
    key,
    outDir,
    vocalsFile,
    instFile,
    drumsFile,
    bassFile,
    otherFile,
    exists,
    has4Stems,
    vocalsUrl: `/stems/${key}/vocals.m4a`,
    instUrl: `/stems/${key}/instrumental.m4a`,
    drumsUrl: has4Stems ? `/stems/${key}/drums.m4a` : null,
    bassUrl: has4Stems ? `/stems/${key}/bass.m4a` : null,
    otherUrl: has4Stems ? `/stems/${key}/other.m4a` : null
  };
}

function separateTrackStems(localAudioPath, { want4Stems = false } = {}) {
  const cache = getStemCacheInfo(localAudioPath);
  if (cache.exists && (!want4Stems || cache.has4Stems)) {
    return Promise.resolve({
      ready: true,
      cached: true,
      has4Stems: cache.has4Stems,
      vocalsUrl: cache.vocalsUrl,
      instUrl: cache.instUrl,
      drumsUrl: cache.drumsUrl,
      bassUrl: cache.bassUrl,
      otherUrl: cache.otherUrl
    });
  }

  if (activeStemJobs.has(cache.key)) {
    return activeStemJobs.get(cache.key);
  }

  const job = new Promise((resolve) => {
    const pyBin = resolvePythonBin();
    const scriptPath = path.join(ROOT_DIR, 'scripts', 'separate_stems.py');
    const env = {
      ...process.env,
      PYTHONPATH: VENDOR_DIR + (process.env.PYTHONPATH ? `:${process.env.PYTHONPATH}` : ''),
      PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`
    };

    const proc = spawn(pyBin, [scriptPath, localAudioPath, cache.outDir], { env });
    let stderr = '';
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve({ ready: false, error: 'AI 스템 분리 시간이 초과되었습니다.' });
    }, 180000);

    proc.on('close', (code) => {
      clearTimeout(timeout);
      const after = getStemCacheInfo(localAudioPath);
      if (code === 0 && after.exists) {
        resolve({
          ready: true,
          cached: false,
          has4Stems: after.has4Stems,
          vocalsUrl: after.vocalsUrl,
          instUrl: after.instUrl,
          drumsUrl: after.drumsUrl,
          bassUrl: after.bassUrl,
          otherUrl: after.otherUrl
        });
      } else {
        console.warn('[stems error]', stderr.slice(0, 320));
        resolve({
          ready: false,
          error: 'AI 스템 분리에 실패했습니다. 잠시 후 다시 시도해 주세요.'
        });
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      resolve({ ready: false, error: err.message });
    });
  }).finally(() => {
    activeStemJobs.delete(cache.key);
  });

  activeStemJobs.set(cache.key, job);
  return job;
}

function analyzeBpmForLocalFile(localAudioPath, audioUrl = '') {
  const stat = fs.statSync(localAudioPath);
  const cacheKey = `${localAudioPath}:${stat.mtimeMs}`;
  if (bpmResultCache.has(cacheKey)) {
    return Promise.resolve({ ...bpmResultCache.get(cacheKey), cached: true });
  }
  if (activeBpmJobs.has(cacheKey)) {
    return activeBpmJobs.get(cacheKey);
  }

  const job = new Promise((resolve) => {
    const ffmpegBin = resolveFfmpegBin();
    const sr = 11025;
    const chunks = [];
    let totalBytes = 0;
    const maxBytes = 12 * 1024 * 1024;

    const proc = spawn(ffmpegBin, [
      '-v',
      'error',
      '-t',
      '180',
      '-i',
      localAudioPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      String(sr),
      '-f',
      'f32le',
      'pipe:1'
    ]);

    const timeout = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      resolve({ ready: false, bpm: null, beatOffset: 0, musicalKey: null, camelot: null, trimDb: 0 });
    }, 20000);

    proc.stdout.on('data', (chunk) => {
      if (totalBytes + chunk.length <= maxBytes) {
        chunks.push(chunk);
        totalBytes += chunk.length;
      }
    });

    proc.on('close', async (code) => {
      clearTimeout(timeout);
      if (code !== 0 || totalBytes < sr * 4 * 3) {
        return resolve({ ready: false, bpm: null, beatOffset: 0, musicalKey: null, camelot: null, trimDb: 0 });
      }
      try {
        const mod = await loadAudioAnalysisModule();
        const buf = Buffer.concat(chunks, totalBytes);
        const samples = new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
        const detected = mod.analyzeMonoPcmFull(samples, sr);
        const out = {
          ready: Boolean(detected.bpm || detected.camelot),
          bpm: detected.bpm,
          beatOffset: detected.beatOffset,
          musicalKey: detected.musicalKey,
          camelot: detected.camelot,
          rmsDb: detected.rmsDb,
          trimDb: detected.trimDb
        };
        if (out.ready) {
          bpmResultCache.set(cacheKey, out);
          try {
            const items = loadCrate();
            let changed = false;
            const ytMatch = audioUrl && audioUrl.match(/\/yt-cache\/([a-zA-Z0-9_-]{11})\./);
            const ytId = ytMatch ? ytMatch[1] : null;
            for (const item of items) {
              if ((ytId && item.videoId === ytId) || (audioUrl && item.url === audioUrl)) {
                if (!item.bpm && out.bpm) { item.bpm = out.bpm; changed = true; }
                if (!item.camelot && out.camelot) {
                  item.camelot = out.camelot;
                  item.musicalKey = out.musicalKey;
                  changed = true;
                }
                if (typeof item.trimDb !== 'number' && typeof out.trimDb === 'number') {
                  item.trimDb = out.trimDb;
                  changed = true;
                }
              }
            }
            if (changed) saveCrate(items);
          } catch {}
        }
        resolve({ ...out, cached: false });
      } catch {
        resolve({ ready: false, bpm: null, beatOffset: 0, musicalKey: null, camelot: null, trimDb: 0 });
      }
    });

    proc.on('error', () => {
      clearTimeout(timeout);
      resolve({ ready: false, bpm: null, beatOffset: 0, musicalKey: null, camelot: null, trimDb: 0 });
    });
  }).finally(() => {
    activeBpmJobs.delete(cacheKey);
  });

  activeBpmJobs.set(cacheKey, job);
  return job;
}

function runYtDlpJson(args, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const pyBin = resolvePythonBin();
    const env = {
      ...process.env,
      PYTHONPATH: VENDOR_DIR + (process.env.PYTHONPATH ? `:${process.env.PYTHONPATH}` : ''),
      PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`
    };
    const proc = spawn(pyBin, ['-m', 'yt_dlp', '--no-warnings', ...args], { env });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch {}
      reject(new Error('YouTube 검색 시간 초과'));
    }, timeoutMs);
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !stdout.trim()) {
        return reject(new Error(stderr.slice(0, 200) || 'yt-dlp failed'));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(err);
      }
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function searchYouTubeTracks(query) {
  const q = String(query || '').trim().slice(0, 120);
  if (!q) return [];
  const cached = ytSearchCache.get(q.toLowerCase());
  if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
    return cached.items;
  }
  const data = await runYtDlpJson(['--flat-playlist', '--dump-single-json', `ytsearch8:${q}`], 20000);
  const entries = Array.isArray(data && data.entries) ? data.entries : [];
  const items = entries
    .filter((e) => e && e.id && /^[a-zA-Z0-9_-]{11}$/.test(e.id))
    .slice(0, 8)
    .map((e) => ({
      videoId: e.id,
      url: `https://www.youtube.com/watch?v=${e.id}`,
      title: String(e.title || e.id).slice(0, 180),
      artist: String(e.uploader || e.channel || 'YouTube').slice(0, 80),
      duration: Number.isFinite(e.duration) ? Math.round(e.duration) : null,
      thumbnail: `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`
    }));
  ytSearchCache.set(q.toLowerCase(), { ts: Date.now(), items });
  return items;
}

async function fetchYouTubePlaylist(playlistUrl) {
  const url = String(playlistUrl || '').trim();
  if (!/^https?:\/\/(www\.|music\.)?(youtube\.com|youtu\.be)\//i.test(url)) {
    throw new Error('유효한 유튜브 재생목록 링크가 아닙니다.');
  }
  const data = await runYtDlpJson(
    ['--flat-playlist', '--playlist-end', '35', '--dump-single-json', url],
    25000
  );
  const entries = Array.isArray(data && data.entries) ? data.entries : [];
  return entries
    .filter((e) => e && e.id && /^[a-zA-Z0-9_-]{11}$/.test(e.id))
    .map((e) => ({
      videoId: e.id,
      title: String(e.title || `YouTube (${e.id})`).slice(0, 180),
      artist: String(e.uploader || e.channel || 'YouTube Playlist').slice(0, 80),
      url: `https://www.youtube.com/watch?v=${e.id}`,
      thumbnail: `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`
    }));
}

function getDirStats(dirPath) {
  let bytes = 0;
  let files = 0;
  const entries = [];
  if (!fs.existsSync(dirPath)) return { bytes, files, entries };
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const full = path.join(d, name);
      try {
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full);
        else {
          bytes += st.size;
          files++;
          entries.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        }
      } catch {}
    }
  };
  walk(dirPath);
  return { bytes, files, entries };
}

function getCacheStats() {
  const yt = getDirStats(YT_CACHE_DIR);
  const stems = getDirStats(STEMS_DIR);
  return {
    ytBytes: yt.bytes,
    ytFiles: yt.files,
    stemsBytes: stems.bytes,
    stemsFiles: stems.files,
    totalBytes: yt.bytes + stems.bytes,
    limitBytes: MAX_CACHE_BYTES
  };
}

function cleanDiskCache({ target = 'all' } = {}) {
  let freedBytes = 0;
  let removed = 0;
  if (target === 'all' || target === 'yt') {
    for (const f of fs.readdirSync(YT_CACHE_DIR)) {
      const full = path.join(YT_CACHE_DIR, f);
      try {
        const st = fs.statSync(full);
        fs.unlinkSync(full);
        freedBytes += st.size;
        removed++;
      } catch {}
    }
  }
  if (target === 'all' || target === 'stems') {
    for (const d of fs.readdirSync(STEMS_DIR)) {
      const full = path.join(STEMS_DIR, d);
      try {
        const stats = getDirStats(full);
        fs.rmSync(full, { recursive: true, force: true });
        freedBytes += stats.bytes;
        removed += stats.files;
      } catch {}
    }
  }
  bpmResultCache.clear();
  return { freedBytes, removed, stats: getCacheStats() };
}

function enforceLruCacheLimit() {
  try {
    const yt = getDirStats(YT_CACHE_DIR);
    const stems = getDirStats(STEMS_DIR);
    let total = yt.bytes + stems.bytes;
    if (total <= MAX_CACHE_BYTES) return;
    const all = [...yt.entries, ...stems.entries].sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const e of all) {
      if (total <= MAX_CACHE_BYTES * 0.85) break;
      try {
        fs.unlinkSync(e.path);
        total -= e.size;
      } catch {}
    }
  } catch {}
}

function loadCrate() {
  let items = [];
  if (fs.existsSync(CRATE_FILE)) {
    try {
      items = JSON.parse(fs.readFileSync(CRATE_FILE, 'utf8'));
      if (!Array.isArray(items)) items = [];
    } catch {
      items = [];
    }
  }

  if (fs.existsSync(TRACKS_DIR)) {
    const filesOnDisk = fs.readdirSync(TRACKS_DIR).filter((f) =>
      AUDIO_EXTS.has(path.extname(f).toLowerCase())
    );
    const knownFiles = new Set(
      items.filter((i) => i.type === 'mp3' && i.fileName).map((i) => i.fileName)
    );

    let changed = false;
    items = items.filter((item) => {
      if (item.type === 'mp3' && item.fileName) {
        const exists = fs.existsSync(path.join(TRACKS_DIR, item.fileName));
        if (!exists) changed = true;
        return exists;
      }
      return true;
    });

    for (const fileName of filesOnDisk) {
      if (!knownFiles.has(fileName)) {
        const cleanTitle = path
          .basename(fileName, path.extname(fileName))
          .replace(/^\d{10,}-/, '')
          .replace(/[_-]+/g, ' ')
          .trim();
        items.unshift({
          id: 'mp3_' + crypto.randomBytes(6).toString('hex'),
          type: 'mp3',
          title: cleanTitle || fileName,
          artist: 'Local Vinyl File',
          fileName,
          url: `/tracks/${encodeURIComponent(fileName)}`,
          addedAt: Date.now()
        });
        changed = true;
      }
    }

    if (changed) saveCrate(items);
  }

  return items;
}

function saveCrate(items) {
  const tmpPath = `${CRATE_FILE}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(items, null, 2), 'utf8');
  fs.renameSync(tmpPath, CRATE_FILE);
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function serveFileWithRanges(req, res, filePath) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const baseHeaders = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    };

    if (ext === '.html' || ext === '.js' || ext === '.mjs' || ext === '.css') {
      baseHeaders['Cache-Control'] = 'no-cache';
    } else if (ext === '.woff2') {
      baseHeaders['Cache-Control'] = 'public, max-age=31536000, immutable';
    }

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
      if (start >= stat.size || end >= stat.size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }

      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, {
        ...baseHeaders,
        'Content-Length': stat.size
      });
      fs.createReadStream(filePath).pipe(res);
    }
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = decodeURIComponent(parsedUrl.pathname);

    // API: Extract YouTube audio
    if (req.method === 'GET' && pathname === '/api/yt-audio') {
      const videoId = parsedUrl.searchParams.get('v') || '';
      if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
        return sendJson(res, 400, { error: 'Invalid videoId' });
      }
      const result = await extractYouTubeAudio(videoId);
      if (result && result.ready && result.audioUrl) {
        const localPath = resolveLocalAudioPathFromUrl(result.audioUrl);
        if (localPath) {
          const cache = getStemCacheInfo(localPath);
          if (cache.exists) {
            result.stems = {
              has4Stems: cache.has4Stems,
              vocalsUrl: cache.vocalsUrl,
              instUrl: cache.instUrl,
              drumsUrl: cache.drumsUrl,
              bassUrl: cache.bassUrl,
              otherUrl: cache.otherUrl
            };
          }
        }
      }
      return sendJson(res, 200, result);
    }

    // API: In-App YouTube Search (yt-dlp ytsearch5, no API key needed)
    if (req.method === 'GET' && pathname === '/api/yt-search') {
      const q = parsedUrl.searchParams.get('q') || '';
      if (!q.trim()) return sendJson(res, 200, { items: [] });
      try {
        const items = await searchYouTubeTracks(q);
        return sendJson(res, 200, { items });
      } catch (err) {
        return sendJson(res, 500, { items: [], error: err.message });
      }
    }

    // API: YouTube Playlist Bulk Import (--flat-playlist)
    if (req.method === 'GET' && pathname === '/api/yt-playlist') {
      const url = parsedUrl.searchParams.get('url') || '';
      try {
        const items = await fetchYouTubePlaylist(url);
        return sendJson(res, 200, { items });
      } catch (err) {
        return sendJson(res, 400, { items: [], error: err.message });
      }
    }

    // API: Disk Cache Stats & One-Click Cleanup
    if (req.method === 'GET' && pathname === '/api/cache-stats') {
      return sendJson(res, 200, getCacheStats());
    }

    if (req.method === 'POST' && pathname === '/api/cache-clean') {
      const body = await readJsonBody(req);
      const target = (body && body.target) || 'all';
      return sendJson(res, 200, cleanDiskCache({ target }));
    }

    // API: Fast Server-Side Multi-Band Onset BPM, Camelot Key & LUFS Auto-Gain Analyzer
    if (req.method === 'GET' && pathname === '/api/analyze-bpm') {
      const audioUrl = parsedUrl.searchParams.get('audioUrl') || '';
      const localPath = resolveLocalAudioPathFromUrl(audioUrl);
      if (!localPath) {
        return sendJson(res, 200, { ready: false, bpm: null, beatOffset: 0, musicalKey: null, camelot: null, trimDb: 0 });
      }
      const bpmRes = await analyzeBpmForLocalFile(localPath, audioUrl);
      return sendJson(res, 200, bpmRes);
    }

    // API: Check if AI Stems are already cached on disk
    if (req.method === 'GET' && pathname === '/api/stems') {
      const audioUrl = parsedUrl.searchParams.get('audioUrl') || '';
      const localPath = resolveLocalAudioPathFromUrl(audioUrl);
      if (!localPath) {
        return sendJson(res, 200, { ready: false, cached: false });
      }
      const cache = getStemCacheInfo(localPath);
      return sendJson(
        res,
        200,
        cache.exists
          ? {
              ready: true,
              cached: true,
              has4Stems: cache.has4Stems,
              vocalsUrl: cache.vocalsUrl,
              instUrl: cache.instUrl,
              drumsUrl: cache.drumsUrl,
              bassUrl: cache.bassUrl,
              otherUrl: cache.otherUrl
            }
          : { ready: false, cached: false }
      );
    }

    // API: AI Stem Separation (4-Stem Vocals/Drums/Bass/Other via demucs-mlx on Apple Silicon)
    if (req.method === 'POST' && pathname === '/api/stems') {
      const body = await readJsonBody(req);
      const localPath = resolveLocalAudioPathFromUrl(body && body.audioUrl);
      if (!localPath) {
        return sendJson(res, 400, {
          ready: false,
          error: '유튜브 또는 MP3 파일을 먼저 로드해 주세요.'
        });
      }
      const stemRes = await separateTrackStems(localPath, { want4Stems: Boolean(body && body.want4Stems) });
      return sendJson(res, stemRes.ready ? 200 : 500, stemRes);
    }

    // API: Live DJ Mixset WebM/MP4 -> 320kbps MP3 Encoding via FFmpeg
    if (req.method === 'POST' && pathname === '/api/convert-mp3') {
      const ffmpegBin = resolveFfmpegBin();
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'no-store'
      });

      const ff = spawn(ffmpegBin, [
        '-loglevel',
        'error',
        '-i',
        'pipe:0',
        '-vn',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '320k',
        '-f',
        'mp3',
        'pipe:1'
      ]);

      req.pipe(ff.stdin);
      ff.stdout.pipe(res);
      ff.stdin.on('error', () => {});
      ff.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/crate') {
      return sendJson(res, 200, { items: loadCrate() });
    }

    if (req.method === 'POST' && pathname === '/api/crate') {
      const body = await readJsonBody(req);
      if (!body || !body.type || !body.title) {
        return sendJson(res, 400, { error: 'Missing track fields' });
      }
      const items = loadCrate();
      if (body.type === 'youtube' && body.videoId) {
        const existing = items.find((i) => i.type === 'youtube' && i.videoId === body.videoId);
        if (existing) {
          return sendJson(res, 200, { item: existing, items });
        }
      }
      const newItem = {
        id: body.id || `${body.type}_${crypto.randomBytes(6).toString('hex')}`,
        type: body.type,
        title: String(body.title).slice(0, 200),
        artist: String(body.artist || (body.type === 'youtube' ? 'YouTube Vinyl' : 'Local MP3')).slice(0, 120),
        videoId: body.videoId || null,
        url: body.url || null,
        thumbnail: body.thumbnail || null,
        bpm: body.bpm || null,
        addedAt: Date.now()
      };
      items.unshift(newItem);
      saveCrate(items);
      return sendJson(res, 201, { item: newItem, items });
    }

    if (req.method === 'POST' && pathname === '/api/crate/reorder') {
      const body = await readJsonBody(req);
      const order = Array.isArray(body && body.ids) ? body.ids : [];
      const items = loadCrate();
      const byId = new Map(items.map((it) => [it.id, it]));
      const reordered = [];
      for (const id of order) {
        if (byId.has(id)) {
          reordered.push(byId.get(id));
          byId.delete(id);
        }
      }
      for (const rest of byId.values()) reordered.push(rest);
      saveCrate(reordered);
      return sendJson(res, 200, { items: reordered });
    }

    if (req.method === 'PATCH' && pathname.startsWith('/api/crate/')) {
      const id = decodeURIComponent(pathname.slice('/api/crate/'.length));
      const body = await readJsonBody(req);
      const items = loadCrate();
      const target = items.find(
        (i) => i.id === id || (body && body.videoId && i.videoId === body.videoId) || (body && body.url && i.url === body.url)
      );
      if (!target) {
        return sendJson(res, 404, { error: 'Track not found' });
      }
      if (Array.isArray(body.hotCues) && body.hotCues.length === 3) {
        target.hotCues = body.hotCues.map((v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null));
      }
      if (typeof body.mainCue === 'number' && Number.isFinite(body.mainCue)) {
        target.mainCue = Math.round(body.mainCue * 100) / 100;
      }
      if (typeof body.bpm === 'number' && Number.isFinite(body.bpm)) {
        target.bpm = Math.round(body.bpm * 10) / 10;
      }
      if (typeof body.camelot === 'string') target.camelot = body.camelot;
      if (typeof body.musicalKey === 'string') target.musicalKey = body.musicalKey;
      if (typeof body.trimDb === 'number' && Number.isFinite(body.trimDb)) target.trimDb = body.trimDb;
      saveCrate(items);
      return sendJson(res, 200, { item: target, items });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/crate/')) {
      const id = pathname.slice('/api/crate/'.length);
      let items = loadCrate();
      const target = items.find((i) => i.id === id);
      if (target && target.type === 'mp3' && target.fileName) {
        const fp = path.join(TRACKS_DIR, path.basename(target.fileName));
        if (fs.existsSync(fp)) {
          try { fs.unlinkSync(fp); } catch {}
        }
      }
      items = items.filter((i) => i.id !== id);
      saveCrate(items);
      return sendJson(res, 200, { items });
    }

    if (req.method === 'POST' && pathname === '/api/upload') {
      const rawName = req.headers['x-file-name']
        ? decodeURIComponent(String(req.headers['x-file-name']))
        : 'track.mp3';
      const ext = path.extname(rawName).toLowerCase() || '.mp3';
      if (!AUDIO_EXTS.has(ext)) {
        return sendJson(res, 400, { error: 'Unsupported audio format' });
      }
      const safeBase =
        path
          .basename(rawName, ext)
          .replace(/[^\p{L}\p{N}_\- .()[\]]/gu, '_')
          .slice(0, 100) || 'track';
      const finalFileName = `${Date.now()}-${safeBase}${ext}`;
      const destPath = path.join(TRACKS_DIR, finalFileName);

      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(destPath);
        let bytes = 0;
        req.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 150 * 1024 * 1024) {
            out.destroy();
            fs.unlink(destPath, () => {});
            reject(new Error('File exceeds 150MB limit'));
            req.destroy();
          }
        });
        req.pipe(out);
        out.on('finish', resolve);
        out.on('error', reject);
        req.on('error', reject);
      });

      const meta = await parseAudioMetadata(destPath, safeBase);
      let items = loadCrate();
      items = items.filter((i) => i.fileName !== finalFileName);
      const created = {
        id: 'mp3_' + crypto.randomBytes(6).toString('hex'),
        type: 'mp3',
        title: meta.title,
        artist: meta.artist,
        bpm: meta.bpm,
        thumbnail: meta.thumbnail,
        fileName: finalFileName,
        url: `/tracks/${encodeURIComponent(finalFileName)}`,
        addedAt: Date.now()
      };
      items.unshift(created);
      saveCrate(items);
      return sendJson(res, 201, { item: created, items });
    }

    if (req.method === 'GET' && pathname.startsWith('/tracks/')) {
      const rel = path.basename(pathname.slice('/tracks/'.length));
      return serveFileWithRanges(req, res, path.join(TRACKS_DIR, rel));
    }

    if (req.method === 'GET' && pathname.startsWith('/yt-cache/')) {
      const rel = path.basename(pathname.slice('/yt-cache/'.length));
      return serveFileWithRanges(req, res, path.join(YT_CACHE_DIR, rel));
    }

    if (req.method === 'GET' && pathname.startsWith('/covers/')) {
      const rel = path.basename(pathname.slice('/covers/'.length));
      return serveFileWithRanges(req, res, path.join(COVERS_DIR, rel));
    }

    if (req.method === 'GET' && pathname.startsWith('/stems/')) {
      const parts = pathname.slice('/stems/'.length).split('/').filter(Boolean);
      if (parts.length === 2) {
        const stemDir = path.basename(parts[0]);
        const stemFile = path.basename(parts[1]);
        return serveFileWithRanges(req, res, path.join(STEMS_DIR, stemDir, stemFile));
      }
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const resolved = path.resolve(PUBLIC_DIR, cleanRel);
      if (!resolved.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      return serveFileWithRanges(req, res, resolved);
    }

    res.writeHead(405);
    res.end('Method Not Allowed');
  } catch (err) {
    console.error('Server error:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  }
});

enforceLruCacheLimit();

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n==================================================`);
  console.log(`  LP BAR DJ CONSOLE running at:`);
  console.log(`  http://localhost:${PORT}`);
  console.log(`  Local MP3 folder: ${TRACKS_DIR}`);
  console.log(`==================================================\n`);
});
