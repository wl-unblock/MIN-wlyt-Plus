'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  StreamResolver,
  TIER,
  ACETHINKER_BASES,
  FREEMAKE_BASE,
  normalizeAceThinkerVideo,
  normalizeFreemakeVideo,
} = require('../lib/stream-resolver');
const { ProviderHealth } = require('../lib/provider-health');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('AceThinker は音声込みの muxed を優先して正規化する', () => {
  const normalized = normalizeAceThinkerVideo({
    res_data: {
      title: 'mock ace',
      thumbnail: 'https://i.ytimg.com/vi/mock/hq.jpg',
      formats: [
        { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=audio', quality: '128kbps', ext: 'mp4', acodec: 'mp4a.40.2', vcodec: 'none', filesize: 100 },
        { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=1080', quality: '1080p', ext: 'mp4', acodec: 'none', vcodec: 'avc1.640028', filesize: 900 },
        { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=muxed', quality: '360p', ext: 'mp4', acodec: 'mp4a.40.2', vcodec: 'avc1.42001E', filesize: 500 },
      ],
    },
  });

  assert.equal(normalized.stream_url, 'https://rr1---sn.googlevideo.com/videoplayback?id=muxed');
  assert.equal(normalized.audioUrl, '');
  assert.equal(normalized.separateAudio, false);
  assert.equal(normalized.highstreamUrl, 'https://rr1---sn.googlevideo.com/videoplayback?id=1080');
  assert.equal(normalized.videoTitle, 'mock ace');
  assert.equal(normalized.source, 'acethinker');
});

test('AceThinker は muxed が無ければ映像と音声を分離して返す', () => {
  const normalized = normalizeAceThinkerVideo({
    title: 'mock ace',
    formats: [
      { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=video', quality: '360p', ext: 'mp4', acodec: 'none', vcodec: 'avc1.42001E', filesize: 300 },
      { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=audio', quality: '128kbps', ext: 'm4a', acodec: 'mp4a.40.2', vcodec: 'none', filesize: 100 },
    ],
  });

  assert.equal(normalized.stream_url, 'https://rr1---sn.googlevideo.com/videoplayback?id=video');
  assert.equal(normalized.audioUrl, 'https://rr1---sn.googlevideo.com/videoplayback?id=audio');
  assert.equal(normalized.separateAudio, true);
});

test('Freemake は itag 18 の統合ストリームを優先する', () => {
  const normalized = normalizeFreemakeVideo({
    videoId: 'dQw4w9WgXcQ',
    metaInfo: { title: 'mock free', thumbnailUrls: { hq: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hq.jpg' } },
    qualities: [
      { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=1080', qualityInfo: { itag: 137, format: 'Mp4', qualityLabel: '1080p', audioBitrate: 0 } },
      { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=combined', qualityInfo: { itag: 18, format: 'Mp4', qualityLabel: '360p', audioBitrate: 96 } },
      { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=audio', qualityInfo: { itag: 140, format: 'M4a', qualityLabel: '', audioBitrate: 128 } },
    ],
  });

  assert.equal(normalized.stream_url, 'https://rr1---sn.googlevideo.com/videoplayback?id=combined');
  assert.equal(normalized.separateAudio, false);
  assert.equal(normalized.highstreamUrl, 'https://rr1---sn.googlevideo.com/videoplayback?id=1080');
  assert.equal(normalized.videoTitle, 'mock free');
  assert.equal(normalized.source, 'freemake');
});

test('Freemake は統合が無ければ映像+音声を分離し、m4a の高ビットレートを選ぶ', () => {
  const normalized = normalizeFreemakeVideo({
    videoId: 'dQw4w9WgXcQ',
    metaInfo: { title: 'mock free' },
    qualities: [
      { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=360', qualityInfo: { itag: 134, format: 'Mp4', qualityLabel: '360p', audioBitrate: 0 } },
      { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=720', qualityInfo: { itag: 136, format: 'Mp4', qualityLabel: '720p', audioBitrate: 0 } },
      { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=audio64', qualityInfo: { itag: 139, format: 'M4a', qualityLabel: '', audioBitrate: 64 } },
      { url: 'https://rr1---sn.googlevideo.com/videoplayback?id=audio128', qualityInfo: { itag: 140, format: 'M4a', qualityLabel: '', audioBitrate: 128 } },
    ],
  });

  assert.equal(normalized.stream_url, 'https://rr1---sn.googlevideo.com/videoplayback?id=360');
  assert.equal(normalized.audioUrl, 'https://rr1---sn.googlevideo.com/videoplayback?id=audio128');
  assert.equal(normalized.separateAudio, true);
  assert.equal(normalized.highstreamUrl, 'https://rr1---sn.googlevideo.com/videoplayback?id=720');
});

test('AceThinker と Freemake は direct URL 取得元としてレースに登録される', () => {
  const resolver = new StreamResolver({ fetchImpl: async () => { throw new Error('unused'); } });
  const providers = resolver.providers('dQw4w9WgXcQ', { baseUrl: 'http://app.test' });
  const ace = providers.find((provider) => provider.name === 'acethinker');
  const free = providers.find((provider) => provider.name === 'freemake');

  assert.ok(ace, 'acethinker がレースに含まれる');
  assert.ok(free, 'freemake がレースに含まれる');
  assert.equal(ace.tier, TIER.INVIDIOUS);
  assert.equal(free.tier, TIER.INVIDIOUS);
  assert.equal(ace.delay, 350);
  assert.equal(free.delay, 400);
  assert.ok(ACETHINKER_BASES[0].startsWith('https://'));
  assert.ok(FREEMAKE_BASE.startsWith('https://'));
  assert.match(ace.url, /dlapinewv2\.php\?url=https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ/);
  assert.match(free.url, /\/api\/videoinfo\/dQw4w9WgXcQ\?atn=1$/);
});

test('index.js は AceThinker / Freemake の取得元と再生モードを配線している', () => {
  const index = read('index.js');
  const modes = read('lib/playback-modes.js');

  assert.match(index, /'acethinker': fetchAceThinkerData/, 'AceThinker がローカル取得元として登録される');
  assert.match(index, /'freemake': fetchFreemakeData/, 'Freemake がローカル取得元として登録される');
  assert.match(index, /dlapinewv2\.php/, 'AceThinker の内部 API を呼ぶ');
  assert.match(index, /ACETHINKER_LIST_URL/, 'AceThinker の API 一覧を GitHub から取得する');
  assert.match(index, /downloader\.freemake\.com|FREEMAKE_BASE/, 'Freemake の内部 API を呼ぶ');
  assert.match(index, /'acethinker',\s*\n\s*'freemake',/, '再生モードに acethinker / freemake を追加する');
  assert.match(index, /resolveDirectProviderPlayback\(videoId, fetchAceThinkerData\)/);
  assert.match(index, /resolveDirectProviderPlayback\(videoId, fetchFreemakeData\)/);
  assert.match(index, /app\.get\('\/acethinker\/:videoId'/);
  assert.match(index, /app\.get\('\/freemake\/:videoId'/);
  assert.match(index, /app\.get\('\/api\/stream-status'/);
  assert.match(index, /app\.get\('\/download\/:videoId'/);
  assert.match(index, /withGooglevideoRedirector/, 'IP バインドで 403 のとき redirector で再検証する');
  assert.match(modes, /resolveAceThinker/);
  assert.match(modes, /resolveFreemake/);
});

test('ProviderHealth は 10分以内に5回失敗でブロックし、期間経過後に復帰する', () => {
  let now = 1_000_000;
  const health = new ProviderHealth({ now: () => now });

  for (let i = 0; i < 4; i += 1) health.recordFailure('p', 'timeout');
  assert.equal(health.isBlocked('p'), false, '4回まではブロックしない');
  health.recordFailure('p', 'timeout');
  assert.equal(health.isBlocked('p'), true, '5回目でブロック');
  assert.equal(health.remainingBlockMs('p'), 30 * 60 * 1000);

  now += 30 * 60 * 1000 + 1;
  assert.equal(health.isBlocked('p'), false, '30分経過で復帰');
  assert.equal(health.status().p.blocked, false);
});

test('ProviderHealth は成功で失敗カウントを減らし、時間窓を外れた失敗は数え直す', () => {
  let now = 1_000_000;
  const health = new ProviderHealth({ now: () => now });

  for (let i = 0; i < 4; i += 1) health.recordFailure('q', 'timeout');
  health.recordSuccess('q');
  assert.equal(health.status().q.fails, 3, '成功で1つ減る');

  now += 11 * 60 * 1000; // failWindow を超える
  health.recordFailure('q', 'timeout');
  assert.equal(health.status().q.fails, 1, '時間窓を外れたらカウントし直す');
  assert.equal(health.isBlocked('q'), false);
});

test('StreamResolver はブロック中の取得元を発火しない', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    throw new Error('should not be called');
  };
  const health = new ProviderHealth();
  for (let i = 0; i < 5; i += 1) health.recordFailure('min-tube:api.test', 'timeout');
  const resolver = new StreamResolver({ fetchImpl, health, deadline: 2000 });

  const result = await resolver.resolve('blocked0001', {
    apiList: ['http://api.test/fast'],
    baseUrl: 'http://app.test',
    localHandlers: {
      'sia-dl': async () => ({ stream_url: 'https://googlevideo.example/sia' }),
    },
  });

  assert.equal(result.provider, 'sia-dl');
  assert.equal(fetchCalls, 0, 'ブロック中の Min-Tube へはアクセスしない');
});
