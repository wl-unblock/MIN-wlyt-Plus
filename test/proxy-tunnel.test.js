'use strict';

/**
 * プロキシ経路のテスト
 *
 * 本物の YouTube には到達できないので、手元に
 *   偽YouTube(https) + CONNECTプロキシ + SOCKS5プロキシ + ブロックするプロキシ
 * を立てて「IP ブロック環境」を再現し、プロキシ経由で youtubei を叩けることと、
 * ブロック時に外向き通信を止められることを検証する。
 */
const test = require('node:test');
const assert = require('node:assert');
const nodeFetch = require('node-fetch');
const {
  parseProxyUrl,
  parseProxyList,
  maskProxy,
  connectThroughProxy,
  ProxyPool,
  createProxiedFetch,
  createDirectFallbackFetch,
  proxiesFromEnv,
} = require('../lib/proxy-tunnel');
const { YtMetadata } = require('../lib/yt-innertube');
const { startMockStack } = require('../test-utils/mock-proxy');

const REJECT_UNAUTHORIZED = false; // 手元の自己署名証明書用

/** テストごとにスタックを立てる */
async function withStack(fn, options) {
  const stack = await startMockStack(options);
  try {
    return await fn(stack);
  } finally {
    await stack.close();
  }
}

const metaFetch = (proxies) =>
  createProxiedFetch({ proxies, fetchImpl: nodeFetch, rejectUnauthorized: REJECT_UNAUTHORIZED, tunnelTimeout: 4000 });

test('プロキシURLのパースと認証情報の隠蔽', () => {
  const withAuth = parseProxyUrl('http://user:secret@1.2.3.4:8080');
  assert.strictEqual(withAuth.type, 'http');
  assert.strictEqual(withAuth.host, '1.2.3.4');
  assert.strictEqual(withAuth.port, 8080);
  assert.strictEqual(withAuth.username, 'user');
  assert.strictEqual(withAuth.password, 'secret');
  assert.strictEqual(maskProxy(withAuth), 'http://1.2.3.4:8080', '認証情報は表示に出さない');
  assert.ok(!String(maskProxy(withAuth)).includes('secret'));

  assert.strictEqual(parseProxyUrl('socks5://h:1080').type, 'socks5');
  assert.strictEqual(parseProxyUrl('1.2.3.4:3128').port, 3128, 'スキーム省略も受け付ける');
  assert.strictEqual(parseProxyUrl('socks5://h').port, 1080, 'socks5 の既定ポート');
  assert.strictEqual(parseProxyUrl(''), null);
  assert.strictEqual(parseProxyUrl('ftp://h:21'), null, '未対応スキームは null');
  assert.strictEqual(parseProxyList('http://a:1, socks5://b:2').length, 2, 'カンマ区切り');
});

test('パース済みのプロキシ配列を渡しても消えない（二重パース事故の回帰）', () => {
  const list = parseProxyList('http://a:1,socks5://b:2');
  assert.strictEqual(list.length, 2);
  // proxiesFromEnv() → createProxiedFetch() の経路で実際に起きた事故
  assert.deepStrictEqual(parseProxyList(list).map((p) => p.label), ['http://a:1', 'socks5://b:2']);
  assert.strictEqual(parseProxyList(['http://a:1', null, 'socks5://b:2']).length, 2);
  assert.deepStrictEqual(parseProxyList([]).length, 0);
});

test('環境変数からプロキシ一覧を読む（YT_META_PROXY 優先）', () => {
  assert.deepStrictEqual(proxiesFromEnv({ YT_META_PROXY: 'http://a:1', HTTPS_PROXY: 'http://b:2' }).map(maskProxy), ['http://a:1']);
  assert.deepStrictEqual(proxiesFromEnv({ HTTPS_PROXY: 'http://b:2' }).map(maskProxy), ['http://b:2']);
  assert.deepStrictEqual(proxiesFromEnv({}).length, 0, '未設定なら直接接続');
});

test('CONNECT プロキシ経由で https が喋れる（プロキシは CONNECT を記録する）', async () => {
  await withStack(async (stack) => {
    const fetchImpl = metaFetch(stack.goodProxyUrl);
    const res = await fetchImpl(`${stack.originUrl}/youtubei/v1/search?key=K`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'x' }),
    });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.ok(json.contents, 'youtubei の応答が取れる');
    assert.deepStrictEqual(stack.goodProxy.connects, [`127.0.0.1:${stack.originPort}`], 'CONNECT でトンネルを掘っている');
    assert.strictEqual(fetchImpl.status().proxies[0].ok, 1, '成功回数が記録される');
  });
});

test('SOCKS5 プロキシ経由でも通る（認証あり・なし両方）', async () => {
  await withStack(async (stack) => {
    const res = await metaFetch(stack.socksUrl)(`${stack.originUrl}/youtubei/v1/next?key=K`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(stack.socks.connects, [`127.0.0.1:${stack.originPort}`]);
  });

  await withStack(async (stack) => {
    const res = await metaFetch(stack.socksUrl)(`${stack.originUrl}/youtubei/v1/next?key=K`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.strictEqual(res.status, 200, 'ユーザー名/パスワード認証つき SOCKS5 も通る');
  }, { socksAuth: { username: 'u', password: 'p' } });
});

test('ブロックされたプロキシは即エラーになり、プールが冷却する', async () => {
  await withStack(async (stack) => {
    const fetchImpl = metaFetch(stack.blockedProxyUrl);
    let attempts = 0;
    for (let i = 0; i < 2; i++) {
      try {
        await fetchImpl(`${stack.originUrl}/youtubei/v1/search`, { method: 'POST', body: '{}' });
        assert.fail('ブロックされているので成功しない');
      } catch (err) {
        attempts++;
        assert.match(err.message, /proxy refused CONNECT: HTTP 403/, err.message);
      }
    }
    assert.strictEqual(attempts, 2);
    const status = fetchImpl.status();
    assert.strictEqual(status.proxies[0].failures, 2);
    assert.ok(status.proxies[0].coolingFor > 0, '規定回数失敗したら冷却に入る');
    assert.ok(!JSON.stringify(status).includes('secret'), 'status に認証情報を含めない');
  });
});

test('死んだプロキシは避けて生きている方へ回る', async () => {
  await withStack(async (stack) => {
    const fetchImpl = metaFetch(`${stack.blockedProxyUrl},${stack.goodProxyUrl}`);
    const pool = fetchImpl.pool;
    assert.strictEqual(pool.size, 2);

    const blockedLabel = maskProxy(parseProxyUrl(stack.blockedProxyUrl));
    const goodLabel = maskProxy(parseProxyUrl(stack.goodProxyUrl));

    // 交互に振られるので、ブロック側が規定回数（2回）失敗するまで回す
    for (let i = 0; i < 6; i++) {
      await fetchImpl(`${stack.originUrl}/youtubei/v1/search`, { method: 'POST', body: '{}' }).catch(() => {});
    }
    const status = pool.status();
    const blockedEntry = status.proxies.find((p) => p.proxy === blockedLabel);
    const goodEntry = status.proxies.find((p) => p.proxy === goodLabel);
    assert.ok(blockedEntry.failures >= 1, `ブロック側が失敗している: ${JSON.stringify(status)}`);
    assert.ok(blockedEntry.coolingFor > 0, '1回失敗したら即冷却に入る');
    assert.ok(goodEntry.ok >= 4, `生きている側に寄る: ${JSON.stringify(status)}`);
    assert.ok(goodEntry.ok > blockedEntry.ok, '生きている方が多く使われる');

    // 以降は健全な方だけが選ばれる
    const used = new Set();
    for (let i = 0; i < 4; i++) {
      const entry = pool.pick({});
      used.add(entry.proxy.label);
    }
    assert.deepStrictEqual([...used], [maskProxy(parseProxyUrl(stack.goodProxyUrl))], '冷却中のプロキシは選ばれない');
  });
});

test('YtMetadata はプロキシ経由でメタデータを取れる', async () => {
  await withStack(async (stack) => {
    const yt = new YtMetadata({
      fetchImpl: metaFetch(stack.goodProxyUrl),
      host: stack.originUrl,
      timeout: 4000,
    });
    const res = await yt.search('テスト');
    assert.strictEqual(res.items.length, 1);
    assert.strictEqual(res.items[0].id, 'aaaaaaaaaaa');
    assert.strictEqual(res.items[0].title, 'プロキシ経由の動画');

    const trending = await yt.trending();
    assert.strictEqual(trending.items[0].title, 'トレンド経由の動画');

    // リクエストはプロキシを通っている
    assert.ok(stack.goodProxy.connects.length >= 2, JSON.stringify(stack.goodProxy.connects));
  });
});

test('ブロックされた環境では外向き通信を止める（サーキットブレーカー）', async () => {
  await withStack(async (stack) => {
    let outbound = 0;
    const countingFetch = (url, init) => {
      outbound++;
      return nodeFetch(url, init);
    };
    const blockedFetch = createProxiedFetch({
      proxies: stack.blockedProxyUrl,
      fetchImpl: countingFetch,
      rejectUnauthorized: REJECT_UNAUTHORIZED,
      tunnelTimeout: 2000,
    });

    const yt = new YtMetadata({
      fetchImpl: blockedFetch,
      host: stack.originUrl,
      timeout: 2000,
      hedgeMs: 0,
      transportThreshold: 2,   // プロキシ不通が続いたら止める
      circuitThreshold: 99,
      circuitCooldown: 60000,
      negativeTtl: 30000,
    });

    // 規定回数までは実際に叩く
    await assert.rejects(() => yt.search('a'));
    await assert.rejects(() => yt.search('b'));
    const usedBefore = outbound;
    assert.ok(usedBefore > 0);
    assert.ok(yt.state().circuitOpen, '規定回数後は回路が開く');

    // ここからは外向き通信ゼロ
    for (const q of ['c', 'd', 'e']) {
      await assert.rejects(() => yt.search(q), /circuit-open|negative-cached/);
    }
    assert.strictEqual(outbound, usedBefore, '回路が開いている間は外向き通信を増やさない');
    assert.ok(yt.stats.shortCircuited >= 3);
    assert.strictEqual(yt.state().hedging, false, '失敗中は予備クライアントを並走させない');

    // 冷却が明けたら再開する
    const realNow = yt.now;
    yt.now = () => realNow() + 120000;
    assert.strictEqual(yt.state().circuitOpen, false, '冷却時間経過で閉じる');
    await assert.rejects(() => yt.search('f'), /failed/); // 今度は本当に叩きにいく
    assert.ok(outbound > usedBefore, '冷却後に再開する');
  });
});

test('YouTube本体に拒否されたリクエストはしばらく再挑戦しない', async () => {
  // 429/403 は「IPが弾かれている」＝すぐ再挑戦しても無駄なので、30秒覚える。
  // ただしプロキシ不通は別（次々プロキシを替えれば当たるかもしれないので覚えない）。
  let rejected = 0;
  const fetchImpl = async () => {
    rejected++;
    return { ok: false, status: 429, json: async () => ({}) };
  };
  const yt = new YtMetadata({
    fetchImpl,
    hedgeMs: 0,
    circuitThreshold: 99, // 回路は開かせず、ネガティブキャッシュだけを見る
    negativeTtl: 30000,
  });

  await assert.rejects(() => yt.search('same query'), /failed/);
  await assert.rejects(() => yt.search('same query'), /negative-cached/);
  assert.strictEqual(rejected, 1, '同じリクエストは往復せずに即失敗する');

  // 別のクエリは普通に叩く
  await assert.rejects(() => yt.search('other query'), /failed/);
  assert.strictEqual(rejected, 2);
});

test('成功が1回あれば回路は閉じて予備クライアント並走も戻る', async () => {
  await withStack(async (stack) => {
    const yt = new YtMetadata({
      fetchImpl: metaFetch(stack.goodProxyUrl),
      host: stack.originUrl,
      timeout: 4000,
      hedgeMs: 0,
      circuitThreshold: 2,
    });
    await assert.rejects(() => yt.search('nope')).catch(() => {});
    await yt.search('テスト');
    const state = yt.state();
    assert.strictEqual(state.consecutiveFailures, 0);
    assert.strictEqual(state.circuitOpen, false);
    assert.strictEqual(state.hedging, true);
  });
});

test('プロキシの CONNECT 拒否(403)は「YouTubeに拒否された」と誤判定しない', async () => {
  await withStack(async (stack) => {
    const yt = new YtMetadata({
      fetchImpl: metaFetch(stack.blockedProxyUrl),
      host: stack.originUrl,
      timeout: 2000,
      hedgeMs: 0,
      circuitThreshold: 2,
    });
    for (let i = 0; i < 3; i++) await yt.search(`q${i}`).catch(() => {});
    const st = yt.state();
    // 「proxy refused CONNECT: HTTP 403」は origin からの 403 ではない
    assert.strictEqual(st.consecutiveFailures, 0, '拒否として数えない');
    assert.ok(st.transportFailures >= 3, `プロキシ不通として数える: ${JSON.stringify(st)}`);
    assert.strictEqual(st.circuitOpen, false, 'プロキシ不通で回路は開かない');
  });
});

test('YouTube 本体の 429/403 は拒否として数えて即座に回路を開く', async () => {
  await withStack(async (stack) => {
    let calls = 0;
    const fetchImpl = createProxiedFetch({
      proxies: stack.goodProxyUrl,
      fetchImpl: (url, init) => {
        calls++;
        return Promise.resolve({ ok: false, status: 429, json: async () => ({}) });
      },
      rejectUnauthorized: REJECT_UNAUTHORIZED,
      tunnelTimeout: 3000,
    });
    const yt = new YtMetadata({ fetchImpl, host: stack.originUrl, timeout: 2000, hedgeMs: 0, circuitThreshold: 2 });
    await yt.search('a').catch(() => {});
    await yt.search('b').catch(() => {});
    const st = yt.state();
    assert.strictEqual(st.consecutiveFailures, 2);
    assert.ok(st.circuitOpen, '本体の 429 は即座に回路を開く');
    assert.ok(calls > 0);
  });
});

test('意図的な中断はプロキシの失敗として数えない', async () => {
  const fetchImpl = createProxiedFetch({
    proxies: 'http://127.0.0.1:1',
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    }),
  });
  const controller = new AbortController();
  const pending = fetchImpl('https://example.invalid/', { signal: controller.signal });
  controller.signal.streamRaceCancel = true; // StreamResolver の勝者決定による中断を再現
  controller.abort();
  await assert.rejects(pending, /aborted/);
  const status = fetchImpl.status();
  assert.strictEqual(status.proxies[0].failures, 0, 'レースで負けただけなら冷却しない');
  assert.strictEqual(status.proxies[0].coolingFor, 0);
});

test('http の取得元には http エージェントを使う（https エージェント誤用の回帰）', async () => {
  const http = require('http');
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/video/x`;
    const fetchImpl = createProxiedFetch({ proxies: [], fetchImpl: nodeFetch });
    const res = await fetchImpl(url, { method: 'GET', headers: { Accept: 'application/json' } });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(await res.json(), { ok: true });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('プロキシ失敗時は direct fetch にフォールバックする', async () => {
  const directCalls = [];
  const primary = async () => { throw new Error('proxy dead'); };
  primary.pool = { direct: false };
  const fallback = createDirectFallbackFetch(primary, {
    directFetchImpl: async (url, init) => {
      directCalls.push({ url, init });
      return { ok: true, status: 200, text: async () => 'direct' };
    },
  });

  const res = await fallback('https://stream.example/video', { headers: { Accept: '*/*' } });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(await res.text(), 'direct');
  assert.strictEqual(directCalls.length, 1);
  assert.strictEqual(directCalls[0].url, 'https://stream.example/video');
  assert.strictEqual(directCalls[0].init.agent, undefined, 'direct 再試行にはプロキシ agent を渡さない');
});

test('タイムアウトで abort 済みの signal でも direct 再試行は新しい signal を使う', async () => {
  const seen = [];
  const primary = async () => { throw new Error('proxy timeout'); };
  primary.pool = { direct: false };
  const fallback = createDirectFallbackFetch(primary, {
    retryTimeout: 100,
    directFetchImpl: async (_url, init) => {
      seen.push(init.signal);
      return { ok: true, status: 200, text: async () => 'fresh' };
    },
  });

  const controller = new AbortController();
  controller.abort(); // fetchWithAbort() がタイムアウトで abort した状態を再現
  const res = await fallback('https://stream.example/video', { signal: controller.signal });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(await res.text(), 'fresh');
  assert.strictEqual(seen.length, 1);
  assert.notStrictEqual(seen[0], controller.signal, 'abort 済みの signal を再利用しない');
  assert.strictEqual(seen[0].aborted, false, 'direct 再試行用の signal は生きている');
});

test('レース中断と direct pool では再試行しない', async () => {
  let directCalls = 0;
  const directFetchImpl = async () => { directCalls += 1; return { ok: true, status: 200 }; };

  const intentionalPrimary = async () => { throw new Error('aborted'); };
  intentionalPrimary.pool = { direct: false };
  const intentional = createDirectFallbackFetch(intentionalPrimary, { directFetchImpl });
  const signal = new AbortController().signal;
  signal.streamRaceCancel = true;
  await assert.rejects(intentional('https://stream.example/a', { signal }), /aborted/);
  assert.strictEqual(directCalls, 0, '意図的なレース中断では direct 再試行しない');

  const directPrimary = async () => { throw new Error('direct failed'); };
  directPrimary.pool = { direct: true };
  const alreadyDirect = createDirectFallbackFetch(directPrimary, { directFetchImpl });
  await assert.rejects(alreadyDirect('https://stream.example/b'), /direct failed/);
  assert.strictEqual(directCalls, 0, 'すでに direct 接続なら再試行しない');
});
