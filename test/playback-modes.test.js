'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  EDU_PARAM_URLS,
  normalizeEduParams,
  buildNocookieUrl,
  buildElixirUrl,
  fetchEduEmbedUrl,
  clearEduParamCache,
  selectBestPlayback,
} = require('../lib/playback-modes');

test('edu パラメータの &amp; を復号し、先頭の ? を保持する', () => {
  assert.equal(
    normalizeEduParams('?rel=0&amp;vl=1&amp;origin=https%3A%2F%2Fdocs.google.com'),
    '?rel=0&vl=1&origin=https%3A%2F%2Fdocs.google.com'
  );
});

test('旧形式の JSON params も受け付ける', () => {
  assert.equal(normalizeEduParams('{"params":"?autoplay=1&amp;mute=1"}'), '?autoplay=1&mute=1');
  assert.equal(normalizeEduParams('rel=0'), '?rel=0');
});

test('nocookie と Elixir の URL を組み立てる', () => {
  assert.equal(
    buildNocookieUrl('abc123'),
    'https://www.youtube-nocookie.com/embed/abc123?autoplay=1'
  );
  assert.equal(
    buildElixirUrl('abc123', 'https://app.test/'),
    'https://app.test/proxy/embed.html#https://www.youtube-nocookie.com/embed/abc123'
  );
});

test('Kahoot は 1.txt、Scratch は 2.txt を毎回 no-store で取得する', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      text: async () => '?rel=0&amp;vl=1',
    };
  };

  const kahoot = await fetchEduEmbedUrl('kahoot', 'vid00000001', { fetchImpl });
  const scratch = await fetchEduEmbedUrl('scratch', 'vid00000002', { fetchImpl });

  assert.deepEqual(calls.map((call) => call.url), [EDU_PARAM_URLS.kahoot, EDU_PARAM_URLS.scratch]);
  assert.match(calls[0].url, /\/edu\/1\.txt$/);
  assert.match(calls[1].url, /\/edu\/2\.txt$/);
  assert.equal(calls[0].options.cache, 'no-store');
  assert.equal(calls[0].options.headers['Cache-Control'], 'no-cache');
  assert.equal(kahoot, 'https://www.youtubeeducation.com/embed/vid00000001?rel=0&vl=1');
  assert.equal(scratch, 'https://www.youtubeeducation.com/embed/vid00000002?rel=0&vl=1');
});

test('Youtube-Pro は acethinker / freemake も候補に含める', async () => {
  const fetchImpl = async () => ({ ok: true, text: async () => '?rel=0' });
  const ace = await selectBestPlayback('vid00000012', {
    fetchImpl,
    resolveGooglevideo: async () => '',
    resolveDlPro: async () => '',
    resolveAceThinker: async () => ({
      url: 'https://rr1---sn.googlevideo.com/videoplayback?id=ace',
      audioUrl: 'https://rr1---sn.googlevideo.com/videoplayback?id=ace-audio',
      separateAudio: true,
    }),
    resolveFreemake: async () => '',
  });
  assert.equal(ace.mode, 'acethinker');
  assert.equal(ace.type, 'video');
  assert.equal(ace.separateAudio, true);

  const free = await selectBestPlayback('vid00000013', {
    fetchImpl,
    resolveGooglevideo: async () => '',
    resolveDlPro: async () => '',
    resolveAceThinker: async () => { throw new Error('unavailable'); },
    resolveFreemake: async () => 'https://rr1---sn.googlevideo.com/videoplayback?id=free',
  });
  assert.equal(free.mode, 'freemake');
  assert.equal(free.type, 'video');
});

test('edu パラメータ取得失敗時は直近の成功値にフォールバックする', async () => {
  clearEduParamCache();
  let fail = false;
  const fetchImpl = async () => (fail
    ? { ok: false, status: 503 }
    : { ok: true, text: async () => '?rel=0' });

  const first = await fetchEduEmbedUrl('kahoot', 'vid00000009', { fetchImpl });
  fail = true;
  const second = await fetchEduEmbedUrl('kahoot', 'vid00000010', { fetchImpl });

  assert.equal(first, 'https://www.youtubeeducation.com/embed/vid00000009?rel=0');
  assert.equal(second, 'https://www.youtubeeducation.com/embed/vid00000010?rel=0', '失敗時は前回のパラメータで再生を継続');

  // 一度も成功していない mode は失敗をそのまま返す
  await assert.rejects(() => fetchEduEmbedUrl('scratch', 'vid00000011', { fetchImpl }));
  clearEduParamCache();
});

test('Youtube-Pro は優先度順に最初の利用可能方式を選ぶ', async () => {
  const fetchImpl = async () => ({ ok: true, text: async () => '?rel=0' });
  const option = await selectBestPlayback('vid00000003', {
    baseUrl: 'https://app.test',
    fetchImpl,
    resolveGooglevideo: async () => '',
    resolveDlPro: async () => 'https://rr1---sn.googlevideo.com/videoplayback?id=dl',
  });

  assert.equal(option.mode, 'dl-pro');
  assert.equal(option.source, 'dl-pro');
  assert.equal(option.type, 'video');
});

test('Youtube-Pro は direct が無ければ教育用埋め込みへ落ちる', async () => {
  const fetchImpl = async () => ({ ok: true, text: async () => '?rel=0&amp;vl=1' });
  const option = await selectBestPlayback('vid00000004', {
    baseUrl: 'https://app.test',
    fetchImpl,
    resolveGooglevideo: async () => { throw new Error('no stream'); },
    resolveDlPro: async () => '',
  });

  assert.equal(option.mode, 'youtubeedu-kahoot');
  assert.match(option.url, /^https:\/\/www\.youtubeeducation\.com\/embed\/vid00000004\?rel=0&vl=1$/);
  assert.equal(option.type, 'iframe');
});

test('Youtube-Pro は音声別トラック情報も引き継ぐ', async () => {
  const fetchImpl = async () => ({ ok: true, text: async () => '?rel=0' });
  const option = await selectBestPlayback('vid00000005', {
    fetchImpl,
    resolveGooglevideo: async () => ({
      url: 'https://rr1---sn.googlevideo.com/videoplayback?id=video',
      audioUrl: 'https://rr1---sn.googlevideo.com/videoplayback?id=audio',
      separateAudio: true,
    }),
    resolveDlPro: async () => '',
  });

  assert.equal(option.type, 'video');
  assert.equal(option.separateAudio, true);
  assert.match(option.audioUrl, /id=audio/);
});
