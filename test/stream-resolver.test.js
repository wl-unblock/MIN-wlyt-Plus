'use strict';

const test = require('node:test');
const { afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { StreamResolver, TIER, INVIDIOUS_BASES, PIPED_BASES, normalizeInvidiousVideo, normalizePipedVideo } = require('../lib/stream-resolver');

/**
 * 取得元ごとの応答時間モデル（index.js の履歴から実際のホップ数を数えて想定した値）。
 *   min-tube API : 1ホップ
 *   sia-dl       : siawaseok → /360 → getlate.dev の3ホップ
 *   ai-fetch     : aijimy → noembed → /360 → getlate.dev の4ホップ（旧実装はさらに+2秒の待機）
 *   rapid        : 1ホップ（旧実装は他が全滅した後でしか試さない）
 */
const LATENCY = {
  'min-tube:fast': 250,
  'min-tube:slow': 1800,
  'sia-dl': 1200,
  'ai-fetch': 2200,
  rapid: 700,
  comments: 900,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 「応答しない」取得元の再現。放置するとテスト全体が 100 秒ぶん余計に待たされるので、
// タイマーを記録しておいて各テストの終わりで必ず消す。
// （unref() は使わない。イベントループが空になってテストが打ち切られるため）
const hangTimers = new Set();
const hang = () => new Promise((r) => {
  const t = setTimeout(r, 99999);
  hangTimers.add(t);
});
afterEach(() => {
  for (const t of hangTimers) clearTimeout(t);
  hangTimers.clear();
});
const jsonResponse = (body, ms, signal, onAbort) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Error('aborted'));
  const cleanup = () => signal?.removeEventListener('abort', abort);
  const timer = setTimeout(() => {
    cleanup();
    resolve({ ok: true, status: 200, json: async () => body });
  }, ms);
  const abort = () => {
    clearTimeout(timer);
    cleanup();
    onAbort?.();
    reject(new Error('aborted'));
  };
  signal?.addEventListener('abort', abort, { once: true });
});

function makeFetch({ fail = new Set(), latency = {} } = {}) {
  const fetchImpl = async (url, options = {}) => {
    if (typeof url !== 'string') throw new Error('unexpected url');
    // 呼び出し回数とキャンセルを記録（重複・不要な上流アクセスの回帰検証用）
    const count = (name) => fetchImpl.calls.set(name, (fetchImpl.calls.get(name) || 0) + 1);
    const response = (name, body, defaultLatency) => jsonResponse(
      body,
      latency[name] ?? defaultLatency,
      options.signal,
      () => fetchImpl.aborts.set(name, (fetchImpl.aborts.get(name) || 0) + 1)
    );
    if (url.includes('/sia-dl/')) count('sia-dl');
    if (url.includes('/ai-fetch/')) count('ai-fetch');
    if (url.includes('/rapid/')) count('rapid');
    if (url.includes('/api/video/')) count('video');
    if (url.includes('/api/comments/')) count('comments');

    if (url.includes('/api/video/')) {
      const name = url.includes('/fast') ? 'min-tube:fast' : 'min-tube:slow';
      if (fail.has(name)) throw new Error(`${name} failed`);
      return response(name, { stream_url: `https://googlevideo.example/${name}`, videoTitle: 'mock' }, LATENCY[name]);
    }
    if (url.includes('/api/comments/')) {
      if (fail.has('comments')) return hang().then(() => { throw new Error('hang'); });
      return response('comments', { commentCount: 2, comments: [{ author: 'a', content: 'b' }] }, LATENCY.comments);
    }
    if (url.includes('/sia-dl/')) {
      if (fail.has('sia-dl')) throw new Error('sia-dl failed');
      return response('sia-dl', { stream_url: 'https://googlevideo.example/sia' }, LATENCY['sia-dl']);
    }
    if (url.includes('/ai-fetch/')) {
      if (fail.has('ai-fetch')) throw new Error('ai-fetch failed');
      // 旧実装の既定値どおり、失敗時は埋め込みURLを返す
      return response('ai-fetch', { stream_url: 'https://www.youtube-nocookie.com/embed/mock' }, LATENCY['ai-fetch']);
    }
    if (url.includes('/rapid/')) {
      if (fail.has('rapid')) throw new Error('rapid failed');
      return response('rapid', { stream_url: 'https://googlevideo.example/rapid' }, LATENCY.rapid);
    }
    throw new Error(`unknown url: ${url}`);
  };
  fetchImpl.calls = new Map();
  fetchImpl.aborts = new Map();
  return fetchImpl;
}

const API_LIST = ['http://api.test/fast', 'http://api.test/slow'];
const BASE = 'http://app.test';

/** 旧実装（2026-05-09 〜 /video/:id のロジック）を同じモックで再現したもの */
async function oldResolve(videoId, fetchImpl) {
  const started = Date.now();
  const host = 'app.test';
  const protocol = 'http';
  let videoData = null;
  let commentsData = { commentCount: 0, comments: [] };

  for (const apiBase of API_LIST) {
    try {
      videoData = await Promise.any([
        fetchImpl(`${apiBase}/api/video/${videoId}`, {})
          .then((res) => (res.ok ? res.json() : Promise.reject()))
          .then((data) => (data.stream_url ? data : Promise.reject())),
        fetchImpl(`${protocol}://${host}/sia-dl/${videoId}`, {})
          .then((res) => (res.ok ? res.json() : Promise.reject()))
          .then((data) => (data.stream_url ? data : Promise.reject())),
        new Promise((resolve, reject) => {
          setTimeout(() => {
            fetchImpl(`${protocol}://${host}/ai-fetch/${videoId}`, {})
              .then((res) => (res.ok ? res.json() : Promise.reject()))
              .then((data) => (data.stream_url ? resolve(data) : reject()))
              .catch(reject);
          }, 2000); // ← 旧実装の2秒の待機
        }),
      ]);
      try {
        const cRes = await fetchImpl(`${apiBase}/api/comments/${videoId}`, {});
        if (cRes.ok) commentsData = await cRes.json();
      } catch (e) {}
      break;
    } catch (e) {
      try {
        const rapidRes = await fetchImpl(`${protocol}://${host}/rapid/${videoId}`, {});
        if (rapidRes.ok) {
          const rapidData = await rapidRes.json();
          if (rapidData.stream_url) {
            videoData = rapidData;
            try {
              const cRes = await fetchImpl(`${apiBase}/api/comments/${videoId}`, {});
              if (cRes.ok) commentsData = await cRes.json();
            } catch (e) {}
            break;
          }
        }
      } catch (rapidErr) {}
    }
  }
  return { videoData, commentsData, ms: Date.now() - started };
}

test('最速の取得元が勝ち、遅い取得元を待たない', async () => {
  const fetchImpl = makeFetch();
  const resolver = new StreamResolver({ fetchImpl, deadline: 6000 });
  const started = Date.now();
  const result = await resolver.resolve('aaaaaaaaaaa', { apiList: API_LIST, baseUrl: BASE });
  const elapsed = Date.now() - started;

  assert.equal(result.provider, 'min-tube:api.test');
  assert.equal(result.cached, false);
  assert.ok(elapsed < 800, `最速取得元(250ms)で解決すべき: ${elapsed}ms`);

  // 上位ティアが早く答えたので、回数制限のある rapid / 外部依存の ai-fetch は呼ばない
  await new Promise((r) => setTimeout(r, 1200)); // ヘッジが発動しないことを確認する
  assert.equal(fetchImpl.calls.get('rapid'), undefined, 'RapidAPI は無駄に呼ばない');
  assert.equal(fetchImpl.calls.get('ai-fetch'), undefined, 'ai-fetch は無駄に呼ばない');
  assert.equal(fetchImpl.aborts.get('min-tube:slow'), 1, '負けた遅い Min-Tube API を中断する');
  assert.equal(fetchImpl.aborts.get('sia-dl'), 1, '負けた sia-dl を中断する');
});

test('起動済み RapidAPI が遅い主系より先に成功したら、その結果で即返す', async () => {
  const fetchImpl = makeFetch({
    fail: new Set(['sia-dl']),
    latency: { 'min-tube:fast': 2400, 'min-tube:slow': 2400 },
  });
  const resolver = new StreamResolver({ fetchImpl, deadline: 6000 });
  const started = Date.now();
  const result = await resolver.resolve('rapidwins000', { apiList: API_LIST, baseUrl: BASE });
  const elapsed = Date.now() - started;

  assert.equal(result.provider, 'rapid');
  assert.ok(elapsed < 1900, `Rapid の成功後は遅い主系を待たない: ${elapsed}ms`);
  assert.equal(fetchImpl.aborts.get('min-tube:fast'), 1);
  assert.equal(fetchImpl.aborts.get('min-tube:slow'), 1);
});

test('同じ動画への同時アクセスは一つのプロバイダーレースに集約される', async () => {
  const fetchImpl = makeFetch();
  const resolver = new StreamResolver({ fetchImpl, deadline: 6000 });
  const [first, second] = await Promise.all([
    resolver.resolve('singleflight1', { apiList: API_LIST, baseUrl: BASE }),
    resolver.resolve('singleflight1', { apiList: API_LIST, baseUrl: BASE }),
  ]);

  assert.equal(first.provider, second.provider);
  assert.equal(fetchImpl.calls.get('video'), 2, 'Min-Tube API 2台分のみ開始');
  assert.equal(fetchImpl.calls.get('sia-dl'), 1, 'sia-dl は重複起動しない');
  assert.equal(resolver.stats.inflightHits, 1);
});

test('Min-Tube API 一覧の重複・末尾スラッシュを正規化する', () => {
  const resolver = new StreamResolver({ fetchImpl: makeFetch() });
  const providers = resolver.providers('abcdefghijk', {
    apiList: ['http://api.test/fast/', 'http://api.test/fast', 'http://api.test/slow', null],
    baseUrl: 'http://app.test/',
  });
  const apiProviders = providers.filter((provider) => provider.name.startsWith('min-tube:'));

  assert.deepEqual(apiProviders.map((provider) => provider.url), [
    'http://api.test/fast/api/video/abcdefghijk',
    'http://api.test/slow/api/video/abcdefghijk',
  ]);
  assert.equal(providers.find((provider) => provider.name === 'sia-dl').url, 'http://app.test/sia-dl/abcdefghijk');
});

test('上位ティアが遅い/失敗したときだけ予備(rapid, ai-fetch)を走らせる', async () => {
  const fetchImpl = makeFetch({ fail: new Set(['min-tube:fast', 'min-tube:slow', 'sia-dl']) });
  const resolver = new StreamResolver({ fetchImpl, deadline: 6000 });
  const result = await resolver.resolve('ggggggggggg', { apiList: API_LIST, baseUrl: BASE });

  assert.equal(result.provider, 'rapid', '予備の取得元で解決する');
  assert.ok(fetchImpl.calls.get('rapid') >= 1);
});

test('2回目はキャッシュから即座に返る（ページの行き来が速い）', async () => {
  const resolver = new StreamResolver({ fetchImpl: makeFetch(), deadline: 6000 });
  await resolver.resolve('bbbbbbbbbbb', { apiList: API_LIST, baseUrl: BASE });

  const started = Date.now();
  const second = await resolver.resolve('bbbbbbbbbbb', { apiList: API_LIST, baseUrl: BASE });
  const elapsed = Date.now() - started;

  assert.equal(second.cached, true);
  assert.ok(elapsed < 50, `キャッシュなら一瞬で返るべき: ${elapsed}ms`);
  assert.equal(resolver.stats.hits, 1);
});

test('getlate URL は同時要求をまとめ、短期キャッシュから返す', async () => {
  let calls = 0;
  let bodyDestroyed = 0;
  const fetchImpl = async (url, options = {}) => {
    calls += 1;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 30);
      options.signal?.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(new Error('aborted'));
      }, { once: true });
    });
    return {
      ok: true,
      status: 200,
      url: 'https://googlevideo.example/cached',
      body: { destroy: () => { bodyDestroyed += 1; } },
    };
  };
  const resolver = new StreamResolver({ fetchImpl });
  const [first, second] = await Promise.all([
    resolver.getLateUrl('latecache001'),
    resolver.getLateUrl('latecache001'),
  ]);
  const cached = await resolver.getLateUrl('latecache001');

  assert.equal(first, 'https://googlevideo.example/cached');
  assert.equal(second, first);
  assert.equal(cached, first);
  assert.equal(calls, 1, '同時要求と再要求を一つの getlate 呼び出しに集約');
  assert.equal(bodyDestroyed, 1, 'URL取得後に不要な動画レスポンス本文を閉じる');
});

test('getlate が応答しない場合は自身のタイムアウトで中断する', async () => {
  let aborted = false;
  const resolver = new StreamResolver({
    fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      }, { once: true });
    }),
    lateTimeout: 20,
  });

  await assert.rejects(resolver.getLateUrl('latehang000'), /aborted/);
  assert.equal(aborted, true);
});

test('上位ティアが全滅しても最終手段(ai-fetch)でページは成立する', async () => {
  const resolver = new StreamResolver({
    fetchImpl: makeFetch({ fail: new Set(['min-tube:fast', 'min-tube:slow', 'sia-dl', 'rapid']) }),
    deadline: 6000,
  });
  const result = await resolver.resolve('ccccccccccc', { apiList: API_LIST, baseUrl: BASE });

  assert.equal(result.provider, 'ai-fetch');
  assert.equal(result.tier, TIER.EMBED);
  assert.match(result.data.stream_url, /youtube-nocookie\.com\/embed/);
});

test('コメントは打ち切り時間を超えてページをブロックしない', async () => {
  const resolver = new StreamResolver({
    fetchImpl: makeFetch({ fail: new Set(['comments']) }),
    deadline: 6000,
  });
  const started = Date.now();
  const comments = await resolver.resolveComments('ddddddddddd', { apiList: API_LIST });
  const elapsed = Date.now() - started;

  assert.deepEqual(comments, { commentCount: 0, comments: [] });
  assert.ok(elapsed < 3000, `コメント待ちは打ち切られるべき: ${elapsed}ms`);
});

test('旧実装より速い（最速取得元が失敗するケース）', async () => {
  const fail = new Set(['min-tube:fast', 'min-tube:slow']);
  const fetchImpl = makeFetch({ fail });

  const oldResult = await oldResolve('eeeeeeeeeee', fetchImpl);

  const resolver = new StreamResolver({ fetchImpl, deadline: 6000 });
  const started = Date.now();
  const [resolved, comments] = await Promise.all([
    resolver.resolve('eeeeeeeeeee', { apiList: API_LIST, baseUrl: BASE }),
    resolver.resolveComments('eeeeeeeeeee', { apiList: API_LIST }),
  ]);
  const newMs = Date.now() - started;

  assert.ok(oldResult.videoData, '旧実装も動画データは取れる');
  assert.ok(resolved, '新実装も動画データは取れる');
  assert.equal(comments.commentCount, 2, '新実装はコメントも並列で取れる');

  console.log(`  old: ${oldResult.ms}ms (stream→comments 直列)`);
  console.log(`  new: ${newMs}ms (全取得元レース + コメント並列) provider=${resolved.provider}`);
  assert.ok(newMs < oldResult.ms, `新実装(${newMs}ms)は旧実装(${oldResult.ms}ms)より速いべき`);
});

test('検証で弾かれた stale な URL は採用せず、次の取得元へ進む', async () => {
  const fetchImpl = makeFetch();
  const seen = [];
  const resolver = new StreamResolver({
    fetchImpl,
    deadline: 6000,
    validateStream: async (data) => {
      seen.push(data.stream_url);
      return data.stream_url.includes(':slow');
    },
  });
  const result = await resolver.resolve('stale000001', { apiList: API_LIST, baseUrl: BASE });

  assert.ok(result, '有効な取得元が見つかる');
  assert.match(result.data.stream_url, /:slow$/, '403 になる fast / sia を飛ばして slow を採用');
  assert.ok(seen.length >= 2, '複数候補が検証される');
});

test('全部失敗したときは null を返し、呼び出し側のフォールバックに任せる', async () => {
  const resolver = new StreamResolver({
    fetchImpl: makeFetch({ fail: new Set(['min-tube:fast', 'min-tube:slow', 'sia-dl', 'rapid', 'ai-fetch']) }),
    deadline: 6000,
  });
  const result = await resolver.resolve('fffffffffff', { apiList: API_LIST, baseUrl: BASE });
  assert.equal(result, null);
});

test('ローカル取得元は自身へのHTTPを使わずに解決される', async () => {
  const fetchImpl = makeFetch({ fail: new Set(['min-tube:fast', 'min-tube:slow']) });
  const resolver = new StreamResolver({ fetchImpl, deadline: 3000 });
  const started = Date.now();
  let receivedSignal = null;
  const result = await resolver.resolve('localhandler1', {
    apiList: [],
    baseUrl: BASE,
    localHandlers: {
      'sia-dl': async (_id, signal) => {
        receivedSignal = signal;
        return { stream_url: 'https://googlevideo.example/local' };
      },
    },
  });

  assert.equal(result.provider, 'sia-dl');
  assert.ok(receivedSignal, '中断シグナルがローカル取得元へ渡る');
  assert.ok(Date.now() - started < 1000, 'HTTP往復なしで即座に解決する');
  assert.equal(fetchImpl.calls.get('sia-dl'), undefined, '自分自身の /sia-dl を HTTP で叩かない');
});

test('親シグナルでレース全体を中断できる', async () => {
  const fetchImpl = makeFetch({
    fail: new Set(['min-tube:fast', 'min-tube:slow']),
    latency: { 'sia-dl': 5000 },
  });
  const resolver = new StreamResolver({ fetchImpl, deadline: 6000 });
  const controller = new AbortController();
  const pending = resolver.resolve('abortparent1', {
    apiList: [],
    baseUrl: BASE,
    localHandlers: {
      'sia-dl': () => new Promise((resolve) => setTimeout(() => resolve({ stream_url: 'x' }), 5000)),
    },
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 50);
  const result = await pending;
  assert.equal(result, null, '中断時は勝者なしで返る');
});

test('Invidious は formatStreams が空でも adaptiveFormats から直接URLを取り出す', () => {
  const normalized = normalizeInvidiousVideo({
    videoId: 'dQw4w9WgXcQ',
    title: 'mock',
    author: 'Mock Channel',
    viewCount: 123,
    likeCount: 4,
    formatStreams: [],
    adaptiveFormats: [
      { itag: '140', type: 'audio/mp4; codecs="mp4a.40.2"', url: 'https://googlevideo.example/audio', bitrate: '130000' },
      { itag: '160', type: 'video/mp4; codecs="avc1.4D400C"', qualityLabel: '144p', url: 'https://googlevideo.example/144p' },
      { itag: '134', type: 'video/mp4; codecs="avc1.4D401E"', qualityLabel: '360p', url: 'https://googlevideo.example/360p' },
      { itag: '398', type: 'video/mp4; codecs="av01.0.04M.08"', qualityLabel: '720p', url: 'https://googlevideo.example/av1' },
    ],
  });

  assert.equal(normalized.stream_url, 'https://googlevideo.example/360p', '互換性の高い mp4/h264 を優先');
  assert.equal(normalized.audioUrl, 'https://googlevideo.example/audio');
  assert.equal(normalized.separateAudio, true);
  assert.equal(normalized.videoTitle, 'mock');
});

test('Invidious の muxed format があれば音声の別トラックを使わない', () => {
  const normalized = normalizeInvidiousVideo({
    videoId: 'dQw4w9WgXcQ',
    formatStreams: [
      { itag: '18', type: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', qualityLabel: '360p', url: 'https://googlevideo.example/muxed' },
    ],
    adaptiveFormats: [
      { itag: '140', type: 'audio/mp4', url: 'https://googlevideo.example/audio' },
    ],
  });

  assert.equal(normalized.stream_url, 'https://googlevideo.example/muxed');
  assert.equal(normalized.audioUrl, '');
  assert.equal(normalized.separateAudio, false);
});

test('Invidious は多数のインスタンスを段差付きでレースに登録する', () => {
  const resolver = new StreamResolver({ fetchImpl: async () => { throw new Error('unused'); } });
  const providers = resolver.providers('dQw4w9WgXcQ', { baseUrl: BASE });
  const invidious = providers.filter((provider) => provider.tier === TIER.INVIDIOUS && provider.name.startsWith('invidious'));

  assert.ok(INVIDIOUS_BASES.length >= 30, '多数のインスタンスを固定で持つ');
  assert.equal(invidious.length, INVIDIOUS_BASES.length, '全インスタンスが取得元として登録される');
  assert.equal(invidious[0].name, 'invidious', '最優先インスタンスは名前も固定');
  assert.equal(invidious[0].url, 'https://yt.chocolatemoo53.com/api/v1/videos/dQw4w9WgXcQ');
  assert.equal(invidious[0].delay, 300);
  assert.equal(invidious[1].delay, 350, '次のインスタンスは 50ms 後に発射');
  assert.ok(
    invidious.every((provider) => provider.url.startsWith('https://')),
    'https のインスタンスだけを登録する'
  );
});

test('Piped は muxed を優先し、無ければ映像と音声を分離して返す', () => {
  const muxed = normalizePipedVideo({
    title: 'mock',
    uploader: 'Mock',
    videoStreams: [
      { quality: '1080p', mimeType: 'video/mp4', videoOnly: true, url: 'https://pipedproxy.example/1080' },
      { quality: '360p', mimeType: 'video/mp4', videoOnly: false, url: 'https://pipedproxy.example/muxed' },
    ],
    audioStreams: [
      { mimeType: 'audio/mp4', bitrate: 128000, url: 'https://pipedproxy.example/audio' },
    ],
  });
  assert.equal(muxed.stream_url, 'https://pipedproxy.example/muxed');
  assert.equal(muxed.separateAudio, false);

  const separate = normalizePipedVideo({
    title: 'mock',
    videoStreams: [
      { quality: '1080p', mimeType: 'video/webm', videoOnly: true, url: 'https://pipedproxy.example/1080.webm' },
      { quality: '360p', mimeType: 'video/mp4', videoOnly: true, url: 'https://pipedproxy.example/360.mp4' },
    ],
    audioStreams: [
      { mimeType: 'audio/webm', bitrate: 160000, url: 'https://pipedproxy.example/opus' },
      { mimeType: 'audio/mp4', bitrate: 128000, url: 'https://pipedproxy.example/aac' },
    ],
  });
  assert.equal(separate.stream_url, 'https://pipedproxy.example/360.mp4');
  assert.equal(separate.audioUrl, 'https://pipedproxy.example/aac');
  assert.equal(separate.separateAudio, true);
});

test('Piped は多数のインスタンスを段差付きでレースに登録する', () => {
  const resolver = new StreamResolver({ fetchImpl: async () => { throw new Error('unused'); } });
  const providers = resolver.providers('dQw4w9WgXcQ', { baseUrl: BASE });
  const piped = providers.filter((provider) => provider.name.startsWith('piped'));

  assert.ok(PIPED_BASES.length >= 15, '多数の Piped インスタンスを固定で持つ');
  assert.equal(piped.length, PIPED_BASES.length, '全 Piped インスタンスが登録される');
  assert.equal(piped[0].name, 'piped');
  assert.equal(piped[0].url, 'https://pipedapi.ducks.party/streams/dQw4w9WgXcQ');
  assert.equal(piped[0].delay, 450);
  assert.equal(piped[1].delay, 500);
});

test('Piped ローカル取得元には各インスタンスの base URL が渡る', async () => {
  const seen = [];
  const resolver = new StreamResolver({ fetchImpl: async () => { throw new Error('unused'); } });
  const providers = resolver.providers('dQw4w9WgXcQ', {
    localHandlers: {
      piped: (videoId, signal, base) => {
        seen.push({ videoId, base });
        return { stream_url: `https://${new URL(base).host}/videoplayback` };
      },
    },
  });
  const piped = providers.find((provider) => provider.name === 'piped');
  const out = await piped.run(new AbortController().signal);

  assert.equal(out.stream_url, 'https://pipedapi.ducks.party/videoplayback');
  assert.deepEqual(seen[0], { videoId: 'dQw4w9WgXcQ', base: PIPED_BASES[0] });
});
