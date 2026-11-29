import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

process.env.VERCEL = '1';
const require = createRequire(import.meta.url);
const handler = require('../api/index.js');

function invoke(method, url, body) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = { host: 'mydeck.vercel.app' };
    if (body !== undefined) {
      req.body = body;
    } else {
      req.readableEnded = true;
    }

    const res = new EventEmitter();
    res.statusCode = 200;
    res.headers = {};
    res.headersSent = false;
    res.writableEnded = false;
    const chunks = [];
    res.writeHead = (status, headers = {}) => {
      res.statusCode = status;
      res.headers = { ...res.headers, ...headers };
      res.headersSent = true;
    };
    res.write = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    res.end = (chunk, cb) => {
      if (typeof chunk === 'function') {
        cb = chunk;
        chunk = undefined;
      }
      if (chunk !== undefined) res.write(chunk);
      res.writableEnded = true;
      res.emit('finish');
      if (typeof cb === 'function') cb();
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch {}
      resolve({ status: res.statusCode, headers: res.headers, text, json });
    };

    Promise.resolve(handler(req, res)).catch(reject);
  });
}

test('Vercel serverless routes respond cleanly via __route rewrite & pre-parsed req.body', async () => {
  const health = await invoke('GET', '/api/index.js?__route=/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.serverless, true);

  const ytAudio = await invoke('GET', '/api/index.js?__route=/api/yt-audio&v=dQw4w9WgXcQ');
  assert.equal(ytAudio.status, 200);
  assert.equal(ytAudio.json.ready, false);
  assert.equal(ytAudio.json.fallback, 'iframe');

  const cratePost = await invoke('POST', '/api/index.js?__route=/api/crate', {
    type: 'youtube',
    videoId: 'dQw4w9WgXcQ',
    title: 'Serverless Test Track',
    artist: 'Test Artist'
  });
  assert.ok(cratePost.status === 200 || cratePost.status === 201);
  assert.equal(cratePost.json.item.videoId, 'dQw4w9WgXcQ');

  const crateGet = await invoke('GET', '/api/index.js?__route=/api/crate');
  assert.equal(crateGet.status, 200);
  assert.equal(crateGet.json.serverless, true);
  assert.ok(crateGet.json.items.some((i) => i.videoId === 'dQw4w9WgXcQ'));

  const crateDel = await invoke('DELETE', `/api/index.js?__route=/api/crate/${encodeURIComponent(cratePost.json.item.id)}`);
  assert.equal(crateDel.status, 200);

  const stems = await invoke('POST', '/api/index.js?__route=/api/stems', { audioUrl: '/tracks/a.mp3' });
  assert.equal(stems.status, 501);

  const mp3Conv = await invoke('POST', '/api/index.js?__route=/api/convert-mp3');
  assert.equal(mp3Conv.status, 501);

  const upload = await invoke('POST', '/api/index.js?__route=/api/upload');
  assert.equal(upload.status, 501);

  const cacheStats = await invoke('GET', '/api/index.js?__route=/api/cache-stats');
  assert.equal(cacheStats.status, 200);
  assert.equal(typeof cacheStats.json.totalBytes, 'number');
});

test('Pure-Node YouTube HTML ytInitialData search & playlist parser works without yt-dlp', () => {
  const { extractYtInitialData, parseYtDurationSec, parseYouTubeSearchData, parseYouTubePlaylistData } =
    handler._internal;

  assert.equal(parseYtDurationSec('3:45'), 225);
  assert.equal(parseYtDurationSec('1:02:10'), 3730);

  const searchHtml = `<script>var ytInitialData = {"contents":{"twoColumnSearchResultsRenderer":{"primaryContents":{"sectionListRenderer":{"contents":[{"itemSectionRenderer":{"contents":[{"videoRenderer":{"videoId":"abcDEF12345","title":{"runs":[{"text":"HYUKOH - Wi Ing Wi Ing {Live}"}]},"ownerText":{"runs":[{"text":"HYUKOH"}]},"lengthText":{"simpleText":"3:15"}}}]}}]}}}}};</script>`;
  const parsedSearch = extractYtInitialData(searchHtml);
  const searchItems = parseYouTubeSearchData(parsedSearch);
  assert.equal(searchItems.length, 1);
  assert.equal(searchItems[0].videoId, 'abcDEF12345');
  assert.equal(searchItems[0].title, 'HYUKOH - Wi Ing Wi Ing {Live}');
  assert.equal(searchItems[0].artist, 'HYUKOH');
  assert.equal(searchItems[0].duration, 195);

  const plHtml = `<script>window["ytInitialData"] = {"contents":{"items":[{"playlistVideoRenderer":{"videoId":"xyz98765432","title":{"runs":[{"text":"Night Groove"}]},"shortBylineText":{"runs":[{"text":"City Pop"}]}}}]}};</script>`;
  const parsedPl = extractYtInitialData(plHtml);
  const plItems = parseYouTubePlaylistData(parsedPl);
  assert.equal(plItems.length, 1);
  assert.equal(plItems[0].videoId, 'xyz98765432');
  assert.equal(plItems[0].title, 'Night Groove');
  assert.equal(plItems[0].artist, 'City Pop');
});
