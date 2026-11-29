const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');

const IS_VERCEL = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const PORT = parseInt(process.env.PORT || '3030', 10);
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const RUNTIME_DIR = IS_VERCEL ? path.join(os.tmpdir(), 'at-night-deck') : ROOT_DIR;
const TRACKS_DIR = path.join(RUNTIME_DIR, 'tracks');
const DATA_DIR = path.join(RUNTIME_DIR, 'data');
const YT_CACHE_DIR = path.join(DATA_DIR, 'yt-cache');
const COVERS_DIR = path.join(DATA_DIR, 'covers');
const STEMS_DIR = path.join(DATA_DIR, 'stems');
const VENDOR_DIR = path.join(ROOT_DIR, '.vendor');
const CRATE_FILE = path.join(DATA_DIR, 'crate.json');

function ensureRuntimeDirs() {
  for (const dir of [TRACKS_DIR, DATA_DIR, YT_CACHE_DIR, COVERS_DIR, STEMS_DIR]) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    } catch (err) {
      console.warn('[init mkdir skipped]', dir, err.message);
    }
  }
}
ensureRuntimeDirs();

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
    audioAnalysisModulePromise = import(pathToFileURL(modPath).href);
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

function parseYtDurationSec(text) {
  if (typeof text === 'number' && Number.isFinite(text)) return Math.round(text);
  if (typeof text !== 'string') return null;
  const parts = text.trim().split(':').map((p) => parseInt(p, 10));
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function readYtText(field) {
  if (!field) return '';
  if (typeof field === 'string') return field;
  if (typeof field.simpleText === 'string') return field.simpleText;
  if (Array.isArray(field.runs)) {
    return field.runs.map((r) => (r && typeof r.text === 'string' ? r.text : '')).join('');
  }
  return '';
}

function extractYtInitialData(html) {
  if (typeof html !== 'string' || !html) return null;
  const markers = ['var ytInitialData = ', 'window["ytInitialData"] = ', 'ytInitialData = '];
  let startIdx = -1;
  for (const m of markers) {
    const pos = html.indexOf(m);
    if (pos !== -1) {
      startIdx = html.indexOf('{', pos + m.length);
      if (startIdx !== -1) break;
    }
  }
  if (startIdx === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(startIdx, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function collectByKey(node, targetKey, out = [], limit = 50) {
  if (!node || typeof node !== 'object' || out.length >= limit) return out;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectByKey(item, targetKey, out, limit);
      if (out.length >= limit) break;
    }
    return out;
  }
  if (Object.prototype.hasOwnProperty.call(node, targetKey) && node[targetKey]) {
    out.push(node[targetKey]);
    if (out.length >= limit) return out;
  }
  for (const key of Object.keys(node)) {
    if (key === targetKey) continue;
    collectByKey(node[key], targetKey, out, limit);
    if (out.length >= limit) break;
  }
  return out;
}

function parseYouTubeSearchData(data) {
  const renderers = collectByKey(data, 'videoRenderer', [], 24);
  const seen = new Set();
  const items = [];
  for (const r of renderers) {
    const id = r && typeof r.videoId === 'string' ? r.videoId : '';
    if (!/^[a-zA-Z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const title = readYtText(r.title).trim() || id;
    const artist = (readYtText(r.ownerText) || readYtText(r.longBylineText) || 'YouTube').trim();
    const duration = parseYtDurationSec(readYtText(r.lengthText));
    items.push({
      videoId: id,
      url: `https://www.youtube.com/watch?v=${id}`,
      title: title.slice(0, 180),
      artist: artist.slice(0, 80),
      duration,
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
    });
    if (items.length >= 8) break;
  }
  return items;
}

function parseYouTubePlaylistData(data) {
  const renderers = collectByKey(data, 'playlistVideoRenderer', [], 45);
  const seen = new Set();
  const items = [];
  for (const r of renderers) {
    const id = r && typeof r.videoId === 'string' ? r.videoId : '';
    if (!/^[a-zA-Z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const title = readYtText(r.title).trim() || `YouTube (${id})`;
    const artist = (readYtText(r.shortBylineText) || 'YouTube Playlist').trim();
    items.push({
      videoId: id,
      title: title.slice(0, 180),
      artist: artist.slice(0, 80),
      url: `https://www.youtube.com/watch?v=${id}`,
      thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
    });
    if (items.length >= 35) break;
  }
  return items;
}

async function fetchYouTubeHtml(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'Accept-Language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
      Cookie: 'CONSENT=YES+cb'
    },
    signal: AbortSignal.timeout(12000)
  });
  if (!res.ok) {
    throw new Error(`YouTube HTTP ${res.status}`);
  }
  return res.text();
}

async function searchYouTubeWeb(query) {
  const html = await fetchYouTubeHtml(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=ko&gl=KR`
  );
  const data = extractYtInitialData(html);
  if (!data) throw new Error('YouTube 검색 데이터를 파싱하지 못했습니다.');
  return parseYouTubeSearchData(data);
}

async function fetchYouTubePlaylistWeb(playlistUrl) {
  let listId = '';
  try {
    const parsed = new URL(playlistUrl);
    listId = parsed.searchParams.get('list') || '';
  } catch {}
  if (!listId || !/^[a-zA-Z0-9_-]+$/.test(listId)) {
    throw new Error('재생목록 ID(list=)를 찾을 수 없습니다.');
  }
  const html = await fetchYouTubeHtml(
    `https://www.youtube.com/playlist?list=${encodeURIComponent(listId)}&hl=ko&gl=KR`
  );
  const data = extractYtInitialData(html);
  if (!data) throw new Error('YouTube 재생목록 데이터를 파싱하지 못했습니다.');
  return parseYouTubePlaylistData(data);
}

async function searchYouTubeTracks(query) {
  const q = String(query || '').trim().slice(0, 120);
  if (!q) return [];
  const cached = ytSearchCache.get(q.toLowerCase());
  if (cached && Date.now() - cached.ts < 10 * 60 * 1000) {
    return cached.items;
  }

  let items = [];
  if (IS_VERCEL) {
    items = await searchYouTubeWeb(q);
  } else {
    try {
      const data = await runYtDlpJson(['--flat-playlist', '--dump-single-json', `ytsearch8:${q}`], 20000);
      const entries = Array.isArray(data && data.entries) ? data.entries : [];
      items = entries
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
    } catch {
      items = await searchYouTubeWeb(q);
    }
  }
  ytSearchCache.set(q.toLowerCase(), { ts: Date.now(), items });
  return items;
}

async function fetchYouTubePlaylist(playlistUrl) {
  const url = String(playlistUrl || '').trim();
  if (!/^https?:\/\/(www\.|music\.)?(youtube\.com|youtu\.be)\//i.test(url)) {
    throw new Error('유효한 유튜브 재생목록 링크가 아닙니다.');
  }
  if (IS_VERCEL) {
    return fetchYouTubePlaylistWeb(url);
  }
  try {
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
  } catch {
    return fetchYouTubePlaylistWeb(url);
  }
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
  if ((target === 'all' || target === 'yt') && fs.existsSync(YT_CACHE_DIR)) {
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
  if ((target === 'all' || target === 'stems') && fs.existsSync(STEMS_DIR)) {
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
  try {
    ensureRuntimeDirs();
    const tmpPath = `${CRATE_FILE}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(items, null, 2), 'utf8');
    fs.renameSync(tmpPath, CRATE_FILE);
  } catch (err) {
    console.warn('[saveCrate skipped]', err.message);
  }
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
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      return Promise.resolve(req.body);
    }
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
      return Promise.resolve(raw ? JSON.parse(raw) : {});
    } catch (err) {
      return Promise.reject(err);
    }
  }
  if (req.readableEnded) {
    return Promise.resolve({});
  }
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
  return new Promise((resolve) => {
    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found', resolve);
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

      let stream;
      const range = req.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          res.end(resolve);
          return;
        }
        const start = match[1] ? parseInt(match[1], 10) : 0;
        const end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
        if (start >= stat.size || end >= stat.size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
          res.end(resolve);
          return;
        }

        res.writeHead(206, {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Content-Length': end - start + 1
        });
        stream = fs.createReadStream(filePath, { start, end });
      } else {
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Length': stat.size
        });
        stream = fs.createReadStream(filePath);
      }

      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        if (!res.writableEnded) res.end();
        resolve();
      });
      res.on('finish', resolve);
      res.on('close', resolve);
      stream.pipe(res);
    });
  });
}

async function handleRequest(req, res) {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const rewriteRoute = parsedUrl.searchParams.get('__route');
    const pathname = decodeURIComponent(
      rewriteRoute && rewriteRoute.startsWith('/') ? rewriteRoute : parsedUrl.pathname
    );

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, serverless: IS_VERCEL });
    }

    // API: Extract YouTube audio
    if (req.method === 'GET' && pathname === '/api/yt-audio') {
      const videoId = parsedUrl.searchParams.get('v') || '';
      if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
        return sendJson(res, 400, { error: 'Invalid videoId' });
      }
      if (IS_VERCEL) {
        return sendJson(res, 200, { ready: false, fallback: 'iframe', reason: 'serverless_env' });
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
      if (IS_VERCEL) {
        return sendJson(res, 200, { ready: false, bpm: null, beatOffset: 0, musicalKey: null, camelot: null, trimDb: 0 });
      }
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
      if (IS_VERCEL) {
        return sendJson(res, 501, {
          ready: false,
          error: 'AI 4-Stem 분리는 로컬 Mac(Apple Silicon) 서버 실행 시 지원됩니다.'
        });
      }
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
      if (IS_VERCEL) {
        return sendJson(res, 501, {
          error: '320kbps MP3 변환은 로컬 FFmpeg 환경에서 지원됩니다. WebM 형식으로 저장됩니다.'
        });
      }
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
      return sendJson(res, 200, { items: loadCrate(), serverless: IS_VERCEL });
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
      if (IS_VERCEL) {
        return sendJson(res, 501, {
          serverless: true,
          error: '웹 배포 환경에서는 브라우저 로컬 재생 모드를 사용합니다.'
        });
      }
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
}

handleRequest._internal = {
  extractYtInitialData,
  parseYtDurationSec,
  parseYouTubeSearchData,
  parseYouTubePlaylistData
};

module.exports = handleRequest;

if (!IS_VERCEL && require.main === module) {
  enforceLruCacheLimit();
  const server = http.createServer(handleRequest);
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\n==================================================`);
    console.log(`  LP BAR DJ CONSOLE running at:`);
    console.log(`  http://localhost:${PORT}`);
    console.log(`  Local MP3 folder: ${TRACKS_DIR}`);
    console.log(`==================================================\n`);
  });
}
