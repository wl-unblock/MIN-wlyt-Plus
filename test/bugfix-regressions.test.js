'use strict';

/**
 * 全体バグ調査で見つけた不具合の回帰テスト。
 *
 * 対象は index.js のルート（実行して落ちていたもの）と、
 * 誤った定数・未処理の例外パスなど「静かに壊れていた」箇所。
 * サーバを起動するテストは test/video-page.test.js と同じ構成で、
 * モック上流（test-utils/mock-upstream.js）を使う。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const index = read('index.js');

const MOCK_PORT = 4330;
const APP_PORT = 4331;
const VIDEO_ID = 'dQw4w9WgXcQ';

const waitForServer = async (url, timeoutMs = 15000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch (e) {
      /* 起動待ち */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not start: ${url}`);
};

const waitForApiList = (child) => new Promise((resolve, reject) => {
  let output = '';
  const cleanup = () => {
    clearTimeout(timer);
    child.stdout.removeListener('data', onData);
    child.removeListener('exit', onExit);
  };
  const onData = (chunk) => {
    output += chunk.toString();
    if (output.includes('API List updated.')) { cleanup(); resolve(); }
  };
  const onExit = () => { cleanup(); reject(new Error('app exited before API list initialization')); };
  const timer = setTimeout(() => { cleanup(); reject(new Error('API list initialization timeout')); }, 15000);
  child.stdout.on('data', onData);
  child.once('exit', onExit);
});

const get = (pathname, headers = {}) =>
  fetch(`http://127.0.0.1:${APP_PORT}${pathname}`, { headers, redirect: 'manual' });

let mock;
let app;

test.before(async () => {
  mock = spawn(process.execPath, [path.join(ROOT, 'test-utils', 'mock-upstream.js'), String(MOCK_PORT)], {
    cwd: ROOT,
    stdio: 'ignore',
  });
  await waitForServer(`http://127.0.0.1:${MOCK_PORT}/min-tube-api.json`);

  app = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      MIN_TUBE_API_LIST: `http://127.0.0.1:${MOCK_PORT}/min-tube-api.json`,
      YT_META: '0',
      YT_LEGACY_TIMEOUT: '300',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  await Promise.all([
    waitForServer(`http://127.0.0.1:${APP_PORT}/healthz`),
    waitForApiList(app),
  ]);
});

test.after(() => {
  if (app) app.kill();
  if (mock) mock.kill();
});

/* ------------------------------------------------------------------ 修正の確認 */

test('/get-other/:videoId は未定義参照で落ちず、取得結果を返す（streamUrls / audioUrl の整形もそのまま）', async () => {
  const res = await get(`/get-other/${VIDEO_ID}`);
  const body = await res.json();
  assert.equal(res.status, 200, 'ReferenceError で 500 にならない');
  assert.equal(body.success, true);
  assert.ok(body.data && typeof body.data.stream_url === 'string' && body.data.stream_url.length > 0);
  assert.ok('provider' in body.data, 'どの取得元で取れたかを返す');
  assert.ok(Array.isArray(body.data.streamUrls), 'streamUrls の整形結果を返す');
});

test('/check-version は version キーの無い version.json でも 500 にならない', async () => {
  const res = await get('/check-version');
  // 上流 GitHub raw に到達できる環境なら 200、できない環境なら 500 だが
  // どちらでも「version が無いことによる TypeError」で落ちないことを確認する。
  const body = await res.json();
  if (res.status === 200) {
    assert.equal(body.status, 'success');
    assert.ok(body.current_version, 'ローカルのバージョンを返す');
    assert.ok(body.latest_version, '最新バージョンを返す');
  } else {
    assert.notEqual(body.message, "Cannot read properties of undefined (reading 'split')");
  }
});

test('channel 名に % を含んでも /channel/:name が 500 にならない（二重デコードの URIError 修正）', async () => {
  const res = await get(`/channel/${encodeURIComponent('100% Real')}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes('100% Real'), 'チャンネル名がそのまま描画される');
});

test('/channel/:name はチャンネル名を HTML / JS へ埋め込む前にエスケープする', async () => {
  const name = '<img src=x onerror=alert(1)>';
  const res = await get(`/channel/${encodeURIComponent(name)}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'), '生のタグとして入り込まない');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'HTML エスケープされている');
  // JS 文字列にも生のタグが入らない（エスケープ済み）
  assert.ok(!/const CHANNEL_NAME = ".*<img/.test(html), 'JS 文字列は安全な形');
});

test('/games.json は実在する games.json を返す（game.json は存在しなかった）', async () => {
  const res = await get('/games.json');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body && typeof body === 'object');
});

test('存在しない ac.html を指す重複 /ai ルートは除去され、/ai は aibot.html を返す', async () => {
  const res = await get('/ai');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.length > 0);
  assert.match(html, /<!DOCTYPE html/i);
  assert.equal((index.match(/app\.get\("\/ai"/g) || []).length, 1, '/ai の重複ルートが残っていない');
  assert.doesNotMatch(index, /public", "app\/ac\.html"/, '存在しない ac.html への参照が消えている');
});

test('/img/:videoId は不正な videoId を拒否する', async () => {
  const res = await get('/img/not-an-id');
  assert.equal(res.status, 400);
});

test('/video/:id は x-forwarded-proto を先頭値だけ使って baseUrl を組み立てる', () => {
  // 実際の baseUrl はストリーム解決にしか渡らず HTML に出ない（モック環境では
  // ストリームがモックの URL で解決されるため）。ソース上で正規化されていることを確認する。
  const from = index.indexOf('app.get("/video/:id"');
  const to = index.indexOf('app.get("/nothing/*"');
  const body = index.slice(from, to);
  assert.match(body, /String\(req\.headers\['x-forwarded-proto'\] \|\| 'http'\)\.split\(','\)\[0\]\.trim\(\)/);
  // 実際のリクエストでも 200 を返す（カンマ区切りで例外にならない）
  return get(`/video/${VIDEO_ID}`, { 'x-forwarded-proto': 'https,http' }).then(async (res) => {
    assert.equal(res.status, 200);
    await res.text();
  });
});

/* ------------------------------------------------------- 定数・タイマーの静的確認 */

test('CACHE_TTL は 10分（以前は 10*60*100 で 60 秒だった）', () => {
  const m = index.match(/const CACHE_TTL = ([^;]+);/);
  assert.ok(m, 'CACHE_TTL の定義がある');
  // 値を評価して確認する
  const value = new Function(`return ${m[1]};`)();
  assert.equal(value, 10 * 60 * 1000);
});

test('cache sweep のタイマーは unref されている（プロセス終了を引きずらない）', () => {
  assert.match(index, /const cacheSweepTimer = setInterval\(/);
  assert.match(index, /cacheSweepTimer\.unref\(\)/);
});

test('fetchWithTimeout はタイマーを片付け、AbortController で実際に中断する', () => {
  const from = index.indexOf('function fetchWithTimeout');
  const to = index.indexOf('// ストリーム提供元の上流リクエスト');
  const body = index.slice(from, to);
  assert.match(body, /new AbortController\(\)/);
  assert.match(body, /clearTimeout\(timer\)/);
  assert.match(body, /controller\.abort\(\)/);
  // 実装本体に Promise.race が残っていない（コメント中の言及は除く）
  const code = body.replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(code, /Promise\.race/);
});

test('human verification の上流取得はタイムアウト付きで、応答ステータスも見る', () => {
  const from = index.indexOf('// ミドルウェア: 人間確認');
  const to = index.indexOf('// --- API ENDPOINTS ---');
  const body = index.slice(from, to);
  assert.match(body, /fetchWithTimeout\(randomPage, \{\}, 5000\)/);
  assert.match(body, /if \(!response\.ok\) throw/);
});

test('fetchRapidData はキー未設定時に即失敗し、mimeType の無い要素で落ちない', () => {
  const from = index.indexOf('async function fetchRapidData');
  const to = index.indexOf('async function fetchSiaDlData');
  const body = index.slice(from, to);
  assert.match(body, /usableKeys/);
  assert.match(body, /RapidAPI key is not configured/);
  assert.match(body, /typeof f\?\.mimeType === 'string'/);
});

test('AI Fetch の audioUrl は空（stream_url を分離音声として二重に使わない）', () => {
  const from = index.indexOf('async function fetchAiFetchData');
  const to = index.indexOf('// Invidious /api/v1/videos');
  const body = index.slice(from, to);
  assert.match(body, /audioUrl: ""/);
  assert.doesNotMatch(body, /audioUrl: finalStreamUrl/);
});

test('動画ページの catch は upstream の生成有無に関わらず安全に cleanup できる', () => {
  const from = index.indexOf('app.get("/video/:id"');
  const to = index.indexOf('app.get("/nothing/*"');
  const body = index.slice(from, to);
  assert.match(body, /let upstream = null;/);
  assert.match(body, /if \(upstream\) upstream\.cleanup\(\);/);
  assert.doesNotMatch(body, /\} catch \(err\) \{\n\s*upstream\.cleanup\(\);/);
});

test('/api/inv/channel の Invidious 保険はタイムアウト付きで呼ぶ', () => {
  const from = index.indexOf("app.get('/api/inv/channel/:name'");
  const to = index.indexOf('app.get("/channel/:channelName"');
  const body = index.slice(from, to);
  assert.match(body, /fetchWithTimeout\(url, \{\}, 4000, streamFetch\)/);
  assert.doesNotMatch(body, /const response = await fetch\(url\)/);
});

test('バージョン表記は 1.1.0 に揃っている', () => {
  const root = path.join(__dirname, '..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
  const ver = JSON.parse(fs.readFileSync(path.join(root, 'public/raw/version.json'), 'utf8'));
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.strictEqual(pkg.version, '1.1.0');
  assert.strictEqual(lock.version, '1.1.0');
  assert.strictEqual(lock.packages[''].version, '1.1.0');
  assert.strictEqual(ver['min-wlyt-plus'], '1.1.0');
  assert.match(readme, /### ver1\.1\.0/);
});

test('ホームのバージョンバッジは min-wlyt-plus キーを読む', () => {
  const root = path.join(__dirname, '..');
  const home = fs.readFileSync(path.join(root, 'public/home.html'), 'utf8');
  const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
  assert.match(home, /data\.version \|\| data\["min-wlyt-plus"\]/);
  assert.match(sw, /min-wlyt-plus-v4/);
});
