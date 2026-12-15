'use strict';

/**
 * 動画ページ（/video/:id）の「遷移が壊れないこと」を守る結合テスト。
 *
 * 過去に起きていた不具合:
 *   1. /video/* が人間確認(robots)ページでガードされ、遷移できないことがあった
 *   2. Service Worker が cache-first で動画ページ/認証ページを保存し、
 *      リロードループや失効URLの再生につながった（→ no-store を返すことを検証）
 *   3. タイトルに引用符や </script> が入るとページの JS が壊れた
 *   4. プレイヤーが window.onload 待ちで、再生開始まで余計な往復が発生していた
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MOCK_PORT = 4310;
const APP_PORT = 4311;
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

// healthz は上流に依存せず即答するため、モックのAPI一覧が入る前に動画を開くと
// 実サービスのフォールバックが勝ってしまう。テストでは初期一覧の完了も待つ。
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

test('遅いコメント取得を待たずに動画ページを返し、コメントは後から取得できる', async () => {
  const startedAt = Date.now();
  const pageRes = await get(`/video/${VIDEO_ID}`);
  const elapsed = Date.now() - startedAt;
  const html = await pageRes.text();

  assert.equal(pageRes.status, 200);
  assert.ok(elapsed < 800, `コメントAPI(モックでは900ms)を待たずに返るべき: ${elapsed}ms`);
  assert.match(html, /コメントを読み込み中/);
  assert.match(html, /fetch\(commentsEndpoint/);

  const commentsRes = await get(`/api/comments/${VIDEO_ID}`);
  assert.equal(commentsRes.status, 200);
  const comments = await commentsRes.json();
  assert.equal(comments.commentCount, 2);
  assert.equal(comments.comments[0].content, 'b');

  const cachedStartedAt = Date.now();
  const cachedRes = await get(`/api/comments/${VIDEO_ID}`);
  await cachedRes.json();
  assert.ok(Date.now() - cachedStartedAt < 250, '再訪時はコメントキャッシュから返る');
});

test('人間確認の cookie が無くても動画ページが開く', async () => {
  const res = await get(`/video/${VIDEO_ID}`);
  assert.equal(res.status, 200);

  const html = await res.text();
  assert.ok(!html.includes('Verification Required'), '認証ページに差し替えられていない');
  assert.match(html, /<h1 class="video-title">/, '動画ページ本体が描画されている');
});

test('動画ページは no-store で返り、Service Worker にキャッシュされない', async () => {
  const res = await get(`/video/${VIDEO_ID}`);
  const cacheControl = (res.headers.get('cache-control') || '').toLowerCase();
  assert.match(cacheControl, /no-store/, '動画ページは no-store であるべき');
});

test('プレイヤーはサーバー側で描画済み（追加fetch・window.onload待ちがない）', async () => {
  const html = await (await get(`/video/${VIDEO_ID}`)).text();
  assert.match(html, /<video id="mainPlayer"[^>]*><source src="http:\/\/127\.0\.0\.1:4310\/mock-stream\//, 'video 要素に src が直接入っている');
  assert.doesNotMatch(html, /class="spinner"><\/div><\/div>\s*\n\s*<\/div>\s*\n\s*<div id="videoLoadingOverlay"/, 'プレースホルダのままになっていない');
});

test('保存済み playbackMode があっても初期再生は direct stream URL 固定', async () => {
  // ブラウザの localStorage はテストから触れないため、従来の保存経路だった cookie を送る。
  const html = await (await get(`/video/${VIDEO_ID}`, {
    cookie: 'playbackMode=youtube-nocookie',
  })).text();

  // 手動切り替え用の changeServer() 内にも iframe 生成文字列は残るため、
  // 初期マークアップ（playerWrapper の直下）を直接確認する。
  assert.match(html, /<div id="playerWrapper"[^>]*>\s*<video id="mainPlayer"[^>]*><source src="http:\/\/127\.0\.0\.1:4310\/mock-stream\//, '初期描画は direct URL の video 要素');
  assert.doesNotMatch(html, /localStorage\.getItem\('playbackMode'\)/, '読み込み時に保存モードを復元しない');
  assert.doesNotMatch(html, /changeServer\(savedMode/, '保存モードによる自動 changeServer を残さない');
});

test('動画サーバーメニューは共通の再生 API を呼ぶ', async () => {
  const html = await (await get(`/video/${VIDEO_ID}`)).text();
  const modes = [
    'youtube-nocookie',
    'dl-pro',
    'youtubeedu-kahoot',
    'youtubeedu-scratch',
    'youtube-pro',
    'elixir-network',
  ];
  for (const mode of modes) {
    assert.ok(
      html.includes(`/api/playback/${mode}/${VIDEO_ID}`),
      `${mode} は共通再生 API を使う`
    );
  }
  assert.doesNotMatch(html, /\/api\/playback\/[a-z-]+\/[^'"`]*edu\/3\.txt/, '旧 Kahoot パラメータ参照は残らない');
  assert.match(html, /option\.type === 'video'/, '戻り値の type で video / iframe を選ぶ');
});

test('共通再生 API は埋め込み方式を type=iframe で返す', async () => {
  const nocookieRes = await get(`/api/playback/youtube-nocookie/${VIDEO_ID}`);
  assert.equal(nocookieRes.status, 200);
  const nocookie = await nocookieRes.json();
  assert.equal(nocookie.mode, 'youtube-nocookie');
  assert.equal(nocookie.type, 'iframe');
  assert.match(nocookie.url, /youtube-nocookie\.com\/embed\//);

  const elixirRes = await get(`/api/playback/elixir-network/${VIDEO_ID}`);
  assert.equal(elixirRes.status, 200);
  const elixir = await elixirRes.json();
  assert.equal(elixir.mode, 'elixir-network');
  assert.equal(elixir.type, 'iframe');
  assert.match(elixir.url, /\/proxy\/embed\.html#https:\/\/www\.youtube-nocookie\.com\/embed\//);

  const forwardedRes = await get(`/api/playback/elixir-network/${VIDEO_ID}`, {
    'x-forwarded-proto': 'https,http',
  });
  const forwarded = await forwardedRes.json();
  assert.match(forwarded.url, /^https:\/\//, 'x-forwarded-proto のカンマ区切りでも https を採用する');
});

test('タイトルに引用符や </script> が入ってもページの JS が壊れない', async () => {
  const html = await (await get(`/video/${VIDEO_ID}`)).text();
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

  // script ブロックは1つだけ（上流データで </script> を注入されても増えない）
  assert.equal(scripts.length, 1, 'script ブロックが途中で閉じられていない');
  assert.ok(!scripts[0].includes('</script>'), 'script 内に生の </script> が入り込まない');
  assert.ok(html.includes('&lt;/script&gt;') || html.includes('\\u003c/script'), 'HTML 上は無害化されている');

  // 抽出したインライン JS が構文として成立していること
  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const tmp = path.join(require('node:os').tmpdir(), `inline-${process.pid}-${Date.now()}.js`);
  fs.writeFileSync(tmp, scripts.join('\n;\n'));
  try {
    execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
  } finally {
    fs.unlinkSync(tmp);
  }
});

test('2回目の動画ページはキャッシュから即返る（戻る・関連動画の行き来が速い）', async () => {
  await get(`/video/${VIDEO_ID}`); // 1回目でキャッシュを作る

  const started = Date.now();
  const res = await get(`/video/${VIDEO_ID}`);
  const elapsed = Date.now() - started;
  await res.text();

  assert.equal(res.status, 200);
  assert.ok(elapsed < 400, `キャッシュ済みなら十分に速いべき: ${elapsed}ms`);
});

test('cookie が無くても /api が JSON を返す（動画ページの関連動画が読める）', async () => {
  const res = await get('/api/recommendations?title=a&channel=b&id=c');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /application\/json/);
  const body = await res.json();
  assert.ok(Array.isArray(body.items));
});
