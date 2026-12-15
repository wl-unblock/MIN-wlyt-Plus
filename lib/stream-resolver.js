'use strict';

/**
 * ストリーム取得の共通ロジック。
 *
 * 方針（過去バージョンの比較から採用したもの）:
 *   1. Min-Tube API / sia-dl は即時並列、Invidious は300msから段差付き、Rapid / ai-fetch は600msヘッジで起動
 *   2. 直接URLの主系を優先しつつ、起動済みの Rapid が先に成功したら遅い主系を待たず返す
 *   3. 結果をメモリキャッシュし、同じ動画の再訪（戻る・関連動画の行き来）を即表示する
 *   4. コメント取得はストリーム取得と並列に走らせ、ページ描画をブロックしない
 *   5. Invidious と Piped の多数インスタンスを保険として並列参加させる
 *
 * ティア:
 *   0 = 直接再生できる googlevideo URL を返す取得元（Min-Tube API / sia-dl）
 *   1 = 直接 URL を返すが音声が別トラックになりうる取得元（Invidious）
 *   2 = 直接再生できるが遅めの取得元（RapidAPI）
 *   3 = 最終手段（ai-fetch。埋め込み URL になることがある）
 */

const { ProviderHealth } = require('./provider-health');

const LATE_ENDPOINT = 'https://getlate.dev/api/tools/youtube-live-downloader';
const LATE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36',
};

/** AceThinker の API ベース。実際の一覧は index.js が GitHub raw から 1 時間キャッシュで更新する。 */
const ACETHINKER_BASES = ['https://api.acethinker.ai/downloader'];
/** Freemake の動画情報 API。 */
const FREEMAKE_BASE = 'https://downloader.freemake.com';
/** AceThinker の API 一覧（index.js の取得元）。 */
const ACETHINKER_LIST_URL =
  'https://raw.githubusercontent.com/toka-kun/Education/refs/heads/main/apis/AceThinker/yes.json';

const DEFAULTS = {
  timeout: 4000, // 取得元ごとのタイムアウト
  deadline: 6000, // 全体の打ち切り時間
  hedgeDelay: 600, // 上位ティアがこの時間以内に答えたら、下位ティア(RapidAPI等)は呼ばない
  invidiousDelay: 300, // 主系に先に回答する機会を与えてから Invidious を発射
  invidiousStagger: 50, // 多数のインスタンスを一段ずつずらして発射
  pipedDelay: 450, // Invidious の次に Piped を発射
  pipedStagger: 50,
  acethinkerDelay: 350, // 直接 URL を返す内部 API。Invidious と並走させる
  freemakeDelay: 400, // 映像と音声が別トラックになりうるが直接 URL を返す
  ttl: 10 * 60 * 1000, // 成功結果のキャッシュ保持時間
  commentTtl: 5 * 60 * 1000, // コメントのキャッシュ保持時間
  lateTtl: 60 * 1000, // /360 (getlate.dev) の URL キャッシュ
  lateTimeout: 2500, // getlate.dev の応答待ちを上流の全体期限より短くする
  commentTimeout: 2500, // コメント取得の打ち切り時間
};

const TIER = { PRIMARY: 0, INVIDIOUS: 1, SECONDARY: 2, EMBED: 3 };

/**
 * 直接URL取得の保険として使う Invidious インスタンス一覧（コード内固定・環境変数なし）。
 * 先頭2件は 2026-12-15 に /api/v1/videos から googlevideo URL を取得できた実績あり。
 * 以降は既存の all_instance.txt 由来の候補。死んでいてもレースが無視するだけ。
 */
const INVIDIOUS_BASES = [
  'https://yt.chocolatemoo53.com',
  'https://invidious.ducks.party',
  'https://yewtu.be',
  'https://vid.puffyan.us',
  'https://iv.melmac.space',
  'https://iv.ggtyler.dev',
  'https://iv.duti.dev',
  'https://iv.nboeck.de',
  'https://iv.ok0.org',
  'https://iv.catgirl.cloud',
  'https://inv.nadeko.net',
  'https://inv1.nadeko.net',
  'https://inv2.nadeko.net',
  'https://inv3.nadeko.net',
  'https://inv4.nadeko.net',
  'https://inv5.nadeko.net',
  'https://inv6.nadeko.net',
  'https://inv7.nadeko.net',
  'https://inv8.nadeko.net',
  'https://inv9.nadeko.net',
  'https://inv.vern.cc',
  'https://inv.odyssey346.dev',
  'https://inv.tux.pizza',
  'https://inv.trolling.dev',
  'https://inv.pistasjis.net',
  'https://inv.riverside.rocks',
  'https://inv.zzls.xyz',
  'https://inv.in.projectsegfau.lt',
  'https://inv.us.projectsegfau.lt',
  'https://inv.eu.projectsegfau.lt',
  'https://inv.sg.projectsegfau.lt',
  'https://inv.bp.projectsegfau.lt',
  'https://invidious.projectsegfau.lt',
  'https://invidious.adminforge.de',
  'https://invidious.tiekoetter.com',
  'https://invidious.private.coffee',
  'https://invidious.perennialte.ch',
  'https://invidious.kavin.rocks',
  'https://invidious.lunar.icu',
  'https://invidious.site',
  'https://invidious.xyz',
  'https://invidious.weblibre.org',
  'https://invidious.not.futbol',
  'https://invidious.poast.org',
  'https://invidious.nerdvpn.de',
];

/**
 * Piped API のインスタンス一覧（コード内固定・環境変数なし）。
 * 先頭2件は 2026-12-15 に /streams/:id から直接再生 URL を取得できた実績あり。
 * 以降は既知の候補。死んでいてもレースが無視するだけ。
 */
const PIPED_BASES = [
  'https://pipedapi.ducks.party',
  'https://pipedapi.treffler.cloud',
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.adminforge.de',
  'https://pipedapi.leptons.xyz',
  'https://pipedapi.r4fo.com',
  'https://pipedapi.reallyaweso.me',
  'https://pipedapi.drgns.space',
  'https://pipedapi.astartes.nl',
  'https://pipedapi.orangenet.cc',
  'https://pipedapi.phoenixthrush.com',
  'https://pipedapi.vyper.me',
  'https://pipedapi.private.coffee',
  'https://pipedapi.winscloud.net',
  'https://pipedapi.nosebs.ru',
  'https://pipedapi.ggtyler.dev',
  'https://pipedapi.darkness.services',
  'https://pipedapi.void.solar',
  'https://pipedapi.smnz.de',
];

/** getlate.dev を経由して 360p 相当の URL を引く（旧 /360/:videoId と同じ挙動） */
function lateTargetUrl(videoId) {
  return `${LATE_ENDPOINT}?url=${encodeURIComponent(
    `https://www.youtube.com/watch?v=${videoId}`
  )}&formatId=2`;
}

function normalizeComments(data) {
  return data && typeof data === 'object' && Array.isArray(data.comments)
    ? data
    : { commentCount: 0, comments: [] };
}

/** URL を JSON として取得する。失敗したら reject する。 */
async function fetchJson(fetchImpl, url, timeout, parentSignal) {
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parentSignal && parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) abortFromParent();
    else parentSignal.addEventListener('abort', abortFromParent, { once: true });
  }

  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 'no response'}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', abortFromParent);
  }
}

const hasStream = (data) => !!(data && typeof data.stream_url === 'string' && data.stream_url.trim());

/** 中断シグナルで確実に reject する（ローカル取得元は fetch とは違い自前で中断されない） */
function abortable(promise, signal) {
  if (!signal) return Promise.resolve(promise);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('aborted'));
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err); }
    );
  });
}

/** ログ用に API のホスト名だけを取り出す */
function hostOf(base) {
  try {
    return new URL(base).host || base;
  } catch (e) {
    return String(base);
  }
}

const INVIDIOUS_QUALITY_ORDER = {
  '360p': 0, '480p': 1, '720p': 2, '240p': 3,
  '1080p': 4, '144p': 5, '1440p': 6, '2160p': 7,
};

function formatScore(format) {
  const type = String(format.type || format.mimeType || '');
  const quality = INVIDIOUS_QUALITY_ORDER[String(format.qualityLabel || format.quality || '')] ?? 99;
  return [
    quality,
    /video\/mp4/i.test(type) ? 0 : 1,
    /avc1/i.test(type) ? 0 : 1,
  ];
}

function compareScore(a, b) {
  const left = formatScore(a);
  const right = formatScore(b);
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

const hasUsableUrl = (format) =>
  !!(format && typeof format.url === 'string' && /^https?:\/\//i.test(format.url.trim()));

/**
 * Invidious /api/v1/videos のレスポンスをアプリ共通の動画データへ正規化する。
 * formatStreams（音声込み）が空でも、adaptiveFormats の video/audio を組み合わせて
 * 直接再生可能な URL を必ず取り出す。
 */
function normalizeInvidiousVideo(data) {
  if (!data || typeof data !== 'object') return null;

  const muxedFormats = (Array.isArray(data.formatStreams) ? data.formatStreams : [])
    .filter(hasUsableUrl);
  const adaptive = Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : [];
  const adaptiveMuxed = adaptive.filter((format) => {
    if (!hasUsableUrl(format)) return false;
    const type = String(format.type || '');
    return /video/i.test(type) && /audio/i.test(type);
  });
  const muxed = muxedFormats.sort(compareScore)[0] || adaptiveMuxed.sort(compareScore)[0];

  const videoFormats = adaptive
    .filter((format) => {
      if (!hasUsableUrl(format)) return false;
      const type = String(format.type || '');
      return /video/i.test(type) && !/audio/i.test(type);
    })
    .sort(compareScore);
  const video = muxed || videoFormats[0];
  if (!video) return null;

  const audioFormats = adaptive
    .filter((format) => {
      if (!hasUsableUrl(format)) return false;
      const type = String(format.type || '');
      return /audio/i.test(type) && !/video/i.test(type);
    })
    .sort((a, b) => {
      const aMp4 = /audio\/mp4/i.test(String(a.type || '')) ? 0 : 1;
      const bMp4 = /audio\/mp4/i.test(String(b.type || '')) ? 0 : 1;
      if (aMp4 !== bMp4) return aMp4 - bMp4;
      return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
    });
  const audio = muxed ? null : audioFormats[0] || null;

  return {
    stream_url: video.url.trim(),
    audioUrl: audio ? audio.url.trim() : '',
    separateAudio: !muxed && !!audio,
    highstreamUrl: video.url.trim(),
    videoId: String(data.videoId || ''),
    channelId: String(data.authorId || ''),
    channelName: String(data.author || ''),
    channelImage: String(data.authorThumbnails?.[0]?.url || ''),
    videoTitle: String(data.title || data.videoId || ''),
    videoDes: String(data.description || ''),
    videoViews: Number(data.viewCount) || 0,
    likeCount: Number(data.likeCount) || 0,
  };
}

/**
 * Piped /streams/:id のレスポンスをアプリ共通の動画データへ正規化する。
 * videoStreams の muxed (videoOnly=false) を優先し、無ければ videoOnly と audioStreams を
 * 組み合わせて直接再生可能な URL を返す。
 */
function normalizePipedVideo(data) {
  if (!data || typeof data !== 'object') return null;
  const isPlayable = (format) => {
    if (!hasUsableUrl(format)) return false;
    const mime = String(format.mimeType || format.type || '');
    return !/mpegurl|m3u8|dash/i.test(mime) && String(format.format || '').toUpperCase() !== 'HLS';
  };
  const streams = Array.isArray(data.videoStreams) ? data.videoStreams.filter(isPlayable) : [];
  const muxedList = streams
    .filter((format) => format.videoOnly === false)
    .sort(compareScore);
  const videoOnlyList = streams
    .filter((format) => format.videoOnly !== false)
    .sort(compareScore);
  const video = muxedList[0] || videoOnlyList[0];
  if (!video) return null;

  const audios = (Array.isArray(data.audioStreams) ? data.audioStreams : [])
    .filter(isPlayable)
    .sort((a, b) => {
      const aMp4 = /audio\/mp4|m4a/i.test(String(a.mimeType || a.format || '')) ? 0 : 1;
      const bMp4 = /audio\/mp4|m4a/i.test(String(b.mimeType || b.format || '')) ? 0 : 1;
      if (aMp4 !== bMp4) return aMp4 - bMp4;
      return (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0);
    });
  const audio = video.videoOnly === false ? null : audios[0] || null;

  return {
    stream_url: video.url.trim(),
    audioUrl: audio ? audio.url.trim() : '',
    separateAudio: !!(video.videoOnly !== false && audio),
    highstreamUrl: video.url.trim(),
    videoId: String(data.videoId || ''),
    channelId: String(data.uploaderUrl || ''),
    channelName: String(data.uploader || ''),
    channelImage: String(data.uploaderAvatar || ''),
    videoTitle: String(data.title || ''),
    videoDes: String(data.description || ''),
    videoViews: Number(data.views) || 0,
    likeCount: Number(data.likes) || 0,
  };
}

/**
 * AceThinker /api/dlapinewv2.php の res_data をアプリ共通の動画データへ正規化する。
 * formats は { url, quality, ext, acodec, vcodec, filesize } の配列。
 *   - acodec / vcodec が両方 'none' でないもの = 音声込み（muxed）
 *   - acodec === 'none' = 映像のみ
 *   - vcodec === 'none' = 音声のみ
 * muxed があればそれを優先し、無ければ映像のみ + 音声のみを分離して返す。
 */
function normalizeAceThinkerVideo(data) {
  if (!data || typeof data !== 'object') return null;
  const res = data.res_data && typeof data.res_data === 'object' ? data.res_data : data;
  const formats = (Array.isArray(res.formats) ? res.formats : []).filter(hasUsableUrl);
  if (!formats.length) return null;

  const codecNone = (value) => !value || String(value).toLowerCase() === 'none';
  const isMuxed = (f) => !codecNone(f.acodec) && !codecNone(f.vcodec);
  const isVideoOnly = (f) => codecNone(f.acodec) && !codecNone(f.vcodec);
  const isAudioOnly = (f) => !codecNone(f.acodec) && codecNone(f.vcodec);

  const score = (format, { preferHigh = false } = {}) => {
    const ext = String(format.ext || format.container || '').toLowerCase();
    const vcodec = String(format.vcodec || '').toLowerCase();
    const rank = INVIDIOUS_QUALITY_ORDER[String(format.quality || format.qualityLabel || '').toLowerCase()] ?? 99;
    return [
      /mp4/.test(ext) ? 0 : 1,
      /avc1|h264/.test(vcodec) ? 0 : 1,
      preferHigh ? -rank : rank,
    ];
  };
  const sortFormats = (list, options) => list.slice().sort((a, b) => {
    const left = score(a, options);
    const right = score(b, options);
    for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return left[i] - right[i];
    return 0;
  });

  const muxed = sortFormats(formats.filter(isMuxed))[0] || null;
  const videoOnly = sortFormats(formats.filter(isVideoOnly));
  const video = muxed || videoOnly[0] || null;
  if (!video) return null;

  const audioList = formats
    .filter(isAudioOnly)
    .sort((a, b) => {
      const aMp4 = /mp4|m4a/i.test(String(a.ext || '')) ? 0 : 1;
      const bMp4 = /mp4|m4a/i.test(String(b.ext || '')) ? 0 : 1;
      if (aMp4 !== bMp4) return aMp4 - bMp4;
      return (Number(b.filesize) || 0) - (Number(a.filesize) || 0);
    });
  const audio = muxed ? null : audioList[0] || null;
  const high = videoOnly.length ? sortFormats(videoOnly, { preferHigh: true })[0] : video;

  return {
    stream_url: video.url.trim(),
    audioUrl: audio ? audio.url.trim() : '',
    separateAudio: !muxed && !!audio,
    highstreamUrl: (high || video).url.trim(),
    videoId: String(res.id || data.videoId || ''),
    channelId: '',
    channelName: '',
    channelImage: String(res.thumbnail || ''),
    videoTitle: String(res.title || ''),
    videoDes: String(res.description || ''),
    videoViews: 0,
    likeCount: 0,
    source: 'acethinker',
  };
}

/**
 * Freemake /api/videoinfo/:id のレスポンスをアプリ共通の動画データへ正規化する。
 * qualities[] = { url, qualityInfo: { itag, format, qualityLabel, type, audioBitrate } }。
 *   - itag 18 = 音声込み
 *   - audioBitrate === 0 = 映像のみ
 *   - それ以外（itag 18 を除く）= 音声のみ
 */
function normalizeFreemakeVideo(data) {
  if (!data || typeof data !== 'object') return null;
  const qualities = (Array.isArray(data.qualities) ? data.qualities : [])
    .filter((q) => q && hasUsableUrl(q) && q.qualityInfo && typeof q.qualityInfo === 'object');
  if (!qualities.length) return null;

  const infoOf = (q) => q.qualityInfo || {};
  const itagOf = (q) => String(infoOf(q).itag ?? '');
  const bitrateOf = (q) => Number(infoOf(q).audioBitrate) || 0;
  const score = (format, { preferHigh = false } = {}) => {
    const info = infoOf(format);
    const container = String(info.format || '').toLowerCase();
    const rank = INVIDIOUS_QUALITY_ORDER[String(info.qualityLabel || '').toLowerCase()] ?? 99;
    return [
      /mp4/.test(container) ? 0 : 1,
      preferHigh ? -rank : rank,
    ];
  };
  const sortFormats = (list, options) => list.slice().sort((a, b) => {
    const left = score(a, options);
    const right = score(b, options);
    for (let i = 0; i < left.length; i += 1) if (left[i] !== right[i]) return left[i] - right[i];
    return 0;
  });

  const combined = qualities.find((q) => itagOf(q) === '18') || null;
  const videoOnly = sortFormats(
    qualities.filter((q) => itagOf(q) !== '18' && bitrateOf(q) === 0)
  );
  const video = combined || videoOnly[0] || null;
  if (!video) return null;

  const audioList = qualities
    .filter((q) => itagOf(q) !== '18' && bitrateOf(q) !== 0)
    .sort((a, b) => {
      const aMp4 = /mp4|m4a/i.test(String(infoOf(a).format || '')) ? 0 : 1;
      const bMp4 = /mp4|m4a/i.test(String(infoOf(b).format || '')) ? 0 : 1;
      if (aMp4 !== bMp4) return aMp4 - bMp4;
      return bitrateOf(b) - bitrateOf(a);
    });
  const audio = combined ? null : audioList[0] || null;
  const high = videoOnly.length ? sortFormats(videoOnly, { preferHigh: true })[0] : video;
  const meta = data.metaInfo && typeof data.metaInfo === 'object' ? data.metaInfo : {};

  return {
    stream_url: video.url.trim(),
    audioUrl: audio ? audio.url.trim() : '',
    separateAudio: !combined && !!audio,
    highstreamUrl: (high || video).url.trim(),
    videoId: String(data.videoId || ''),
    channelId: '',
    channelName: '',
    channelImage: String(meta.thumbnailUrls?.hq || meta.thumbnailUrls?.mq || ''),
    videoTitle: String(meta.title || ''),
    videoDes: '',
    videoViews: 0,
    likeCount: 0,
    source: 'freemake',
  };
}

/**
 * 複数取得元を走らせ、最も優先度の高い成功結果を返す。
 *
 * ・最上位ティア(PRIMARY)の取得元は即座に全部スタートする（ここが最速化の要点）
 * ・Invidious は invidiousDelay 後に起動する。主系が成功すればそのまま採用され、
 *   主系が全滅した場合だけ直接 googlevideo URL を取り出して採用する。
 * ・RapidAPI は hedgeDelay 後にだけ起動し、起動後に先に成功した場合は遅い主系を待たず返す。
 *   すでに回数制限のあるリクエストを消費しているので、結果も待ち時間短縮に使う。
 * ・ai-fetch は直接再生 URL より下位のため、上位の成否が決まってから採用する。
 */
function raceTiered(providers, { fetchJson: get, timeout, deadline, now, runProvider, parentSignal, validateStream, health }) {
  return new Promise((resolve) => {
    let best = null;
    let finished = false;
    const timers = [];
    const active = new Map();

    // 未決着の取得元（未発動のヘッジを含む）をティア付きで持つ
    const outstanding = new Map();
    providers.forEach((provider, index) => outstanding.set(index, provider.tier));

    const finish = () => {
      if (finished) return;
      finished = true;
      for (const timer of timers) clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
      // 勝者が決まった後に遅い上流を残さない。キャンセル可能な HTTP を直ちに閉じる。
      // プロキシ側が「故障」と誤計上しないよう、意図的な中断であることを印付けする。
      for (const controller of active.values()) {
        if (controller.signal) controller.signal.streamRaceCancel = true;
        controller.abort();
      }
      active.clear();
      resolve(best);
    };

    const onParentAbort = () => finish();
    if (parentSignal) {
      if (parentSignal.aborted) onParentAbort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }

    // 自ティアより優先度の高い取得元が残っていなければ、今の最良結果で打ち切る
    const maybeFinish = () => {
      if (finished || !best) return;
      for (const tier of outstanding.values()) {
        if (tier < best.tier) return;
      }
      finish();
    };

    const start = (provider, key) => {
      if (finished || active.has(key)) return;
      // サーキットブレーカーで一時的に止めている取得元は発射しない。
      // 全取得元が止まっている場合は、その場で「勝者なし」として返す。
      if (health && health.isBlocked(provider.name)) {
        outstanding.delete(key);
        if (outstanding.size === 0) return finish();
        return maybeFinish();
      }
      const controller = new AbortController();
      active.set(key, controller);

      // runProvider: 同一プロセス内の取得元を HTTP 往復なしで呼ぶ（serverless 向け）。
      // URL 取得元は従来どおり fetchJson を使う。ローカル取得元にも同じ締切を適用する。
      const local = typeof provider.run === 'function' && typeof runProvider === 'function';
      const localTimer = local ? setTimeout(() => controller.abort(), timeout) : null;
      const job = local
        ? abortable(runProvider(provider, controller.signal), controller.signal)
        : get(provider.url, timeout, controller.signal);

      Promise.resolve(job)
        .then(async (data) => {
          if (!hasStream(data)) return;
          if (typeof validateStream === 'function') {
            let valid = false;
            try {
              valid = await validateStream(data, controller.signal);
            } catch (e) {
              valid = false;
            }
            if (!valid) {
              if (!finished && health) health.recordFailure(provider.name, 'invalid-stream');
              return;
            }
          }
          if (finished) return;
          if (health) health.recordSuccess(provider.name);
          if (!best || provider.tier < best.tier) {
            best = { data, provider: provider.name, tier: provider.tier, ms: now() };
          }
          if (provider.fastFallback) finish();
        })
        .catch((error) => {
          // 勝者決定後に abort された敗者は「故障」ではないので記録しない。
          if (!finished && health) {
            health.recordFailure(provider.name, error && error.message ? error.message : 'failed');
          }
        })
        .then(() => {
          if (localTimer) clearTimeout(localTimer);
          active.delete(key);
          outstanding.delete(key);
          if (outstanding.size === 0) return finish();
          maybeFinish();
        });
    };

    const deadlineTimer = setTimeout(finish, deadline);
    if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();
    timers.push(deadlineTimer);

    // 下位ティアは hedgeDelay 後に発動する（それまでに上位が決着したら呼ばれない）
    for (const delay of [...new Set(providers.map((p) => p.delay || 0))].filter((d) => d > 0)) {
      const timer = setTimeout(() => {
        providers.forEach((provider, index) => {
          if ((provider.delay || 0) === delay) start(provider, index);
        });
      }, delay);
      timers.push(timer);
    }

    if (!providers.length) return finish();
    providers.forEach((provider, index) => {
      if (!provider.delay) start(provider, index);
    });
  });
}

class StreamResolver {
  constructor({
    fetchImpl,
    ttl = DEFAULTS.ttl,
    commentTtl = DEFAULTS.commentTtl,
    timeout = DEFAULTS.timeout,
    deadline = DEFAULTS.deadline,
    hedgeDelay = DEFAULTS.hedgeDelay,
    invidiousDelay = DEFAULTS.invidiousDelay,
    invidiousStagger = DEFAULTS.invidiousStagger,
    pipedDelay = DEFAULTS.pipedDelay,
    pipedStagger = DEFAULTS.pipedStagger,
    acethinkerDelay = DEFAULTS.acethinkerDelay,
    freemakeDelay = DEFAULTS.freemakeDelay,
    lateTtl = DEFAULTS.lateTtl,
    lateTimeout = DEFAULTS.lateTimeout,
    validateStream = null,
    ttlByProvider = {},
    health = null,
    now = () => Date.now(),
  } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new TypeError('StreamResolver requires a fetch implementation');
    }
    this.fetchImpl = fetchImpl;
    this.ttl = ttl;
    this.commentTtl = commentTtl;
    this.timeout = timeout;
    this.deadline = deadline;
    this.hedgeDelay = hedgeDelay;
    this.invidiousDelay = invidiousDelay;
    this.invidiousStagger = invidiousStagger;
    this.pipedDelay = pipedDelay;
    this.pipedStagger = pipedStagger;
    this.acethinkerDelay = acethinkerDelay;
    this.freemakeDelay = freemakeDelay;
    this.lateTtl = lateTtl;
    this.lateTimeout = lateTimeout;
    this.validateStream = validateStream;
    this.ttlByProvider = ttlByProvider || {};
    this.health = health || new ProviderHealth({ now });
    this.now = now;
    this.cache = new Map();
    this.commentCache = new Map();
    this.lateCache = new Map();
    this.inflight = new Map();
    this.lateInflight = new Map();
    this.stats = { hits: 0, misses: 0, inflightHits: 0, commentHits: 0, byProvider: {} };
  }

  /** /360/:videoId 相当。getlate.dev のリダイレクト先 URL を返す（キャッシュ・同時取得の集約付き） */
  async getLateUrl(videoId) {
    const cached = this.lateCache.get(videoId);
    if (cached && cached.expiry > this.now()) return cached.url;

    const pending = this.lateInflight.get(videoId);
    if (pending) return pending;

    const request = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.lateTimeout);
      try {
        const res = await this.fetchImpl(lateTargetUrl(videoId), {
          method: 'GET',
          headers: LATE_HEADERS,
          redirect: 'follow',
          signal: controller.signal,
        });
        if (!res || !res.ok) throw new Error(`getlate.dev HTTP ${res ? res.status : 'no response'}`);
        const url = res.url || '';
        if (!url) throw new Error('getlate.dev returned no url');
        // URLだけ必要なので、リダイレクト後の動画本体を誤って読み込まない。
        if (res.body && typeof res.body.destroy === 'function') res.body.destroy();
        this.lateCache.set(videoId, { url, expiry: this.now() + this.lateTtl });
        return url;
      } finally {
        clearTimeout(timer);
      }
    })();

    this.lateInflight.set(videoId, request);
    try {
      return await request;
    } finally {
      if (this.lateInflight.get(videoId) === request) this.lateInflight.delete(videoId);
    }
  }

  /**
   * 取得元の一覧を作る。
   *
   * localHandlers に同名の関数が渡された場合は、自サーバーへの HTTP 往復ではなく
   * 同一プロセス内の関数を run として登録する（Vercel 等の serverless では
   * 自分自身の URL を叩くと余分なコールドスタートとタイムアウトを生むため）。
   * URL はログ・後方互換のため残す。
   */
  providers(videoId, { apiList = [], baseUrl = '', localHandlers = {} } = {}) {
    // ヘルスチェッカーの重複・末尾スラッシュを除き、同じ API に二重で飛ばさない。
    const uniqueApiList = [...new Set(
      (Array.isArray(apiList) ? apiList : [])
        .filter((base) => typeof base === 'string')
        .map((base) => base.trim().replace(/\/+$/, ''))
        .filter(Boolean)
    )];
    const appBase = String(baseUrl || '').replace(/\/+$/, '');
    const local = (name, arg) => {
      const fn = localHandlers[name];
      return typeof fn === 'function' ? { run: (signal) => fn(videoId, signal, arg) } : {};
    };

    return [
      ...uniqueApiList.map((base) => ({
        name: `min-tube:${hostOf(base)}`,
        tier: TIER.PRIMARY,
        url: `${base}/api/video/${videoId}`,
      })),
      { name: 'sia-dl', tier: TIER.PRIMARY, url: `${appBase}/sia-dl/${videoId}`, ...local('sia-dl') },
      // 多数の Invidious を段差付きで発射。先に成功したものだけが採用され、
      // 主系が 300ms 以内に答えればそもそも発射されない。
      ...INVIDIOUS_BASES.map((base, index) => ({
        name: index === 0 ? 'invidious' : `invidious:${hostOf(base)}`,
        tier: TIER.INVIDIOUS,
        url: `${base}/api/v1/videos/${encodeURIComponent(videoId)}`,
        delay: this.invidiousDelay + index * this.invidiousStagger,
        ...local('invidious', base),
      })),
      // Piped も同じ direct 取得ティアに参加。Invidious の次に段差付きで発射する。
      ...PIPED_BASES.map((base, index) => ({
        name: index === 0 ? 'piped' : `piped:${hostOf(base)}`,
        tier: TIER.INVIDIOUS,
        url: `${base}/streams/${encodeURIComponent(videoId)}`,
        delay: this.pipedDelay + index * this.pipedStagger,
        ...local('piped', base),
      })),
      // AceThinker の内部 API。直接 URL を返すので Invidious と同じティアに置く。
      {
        name: 'acethinker',
        tier: TIER.INVIDIOUS,
        url: `${ACETHINKER_BASES[0]}/api/dlapinewv2.php?url=https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
        delay: this.acethinkerDelay,
        ...local('acethinker'),
      },
      // Freemake の動画情報 API。映像と音声が別トラックになりうるため同じティア。
      {
        name: 'freemake',
        tier: TIER.INVIDIOUS,
        url: `${FREEMAKE_BASE}/api/videoinfo/${encodeURIComponent(videoId)}?atn=1`,
        delay: this.freemakeDelay,
        ...local('freemake'),
      },
      // 下位ティアは回数制限や外部依存があるため、上位が早々に答えた場合は走らせない
      { name: 'rapid', tier: TIER.SECONDARY, url: `${appBase}/rapid/${videoId}`, delay: this.hedgeDelay, fastFallback: true, ...local('rapid') },
      { name: 'ai-fetch', tier: TIER.EMBED, url: `${appBase}/ai-fetch/${videoId}`, delay: this.hedgeDelay, ...local('ai-fetch') },
    ];
  }

  /**
   * 動画データを解決する。失敗したときは null を返す（呼び出し側でフォールバックする）。
   * @returns {Promise<{data: object, provider: string, ms: number, cached: boolean}|null>}
   */
  async resolve(videoId, { apiList = [], baseUrl = '', localHandlers = {}, signal = null } = {}) {
    const cached = this.cache.get(videoId);
    if (cached && cached.expiry > this.now()) {
      this.stats.hits += 1;
      return { ...cached.value, cached: true };
    }

    // 同じ動画を同時に開いたときは、全プロバイダーへの重複アクセスを1レースにまとめる。
    const pending = this.inflight.get(videoId);
    if (pending) {
      this.stats.inflightHits += 1;
      return pending;
    }
    this.stats.misses += 1;

    const request = (async () => {
      const startedAt = this.now();
      const get = (url, timeout, signal) => fetchJson(this.fetchImpl, url, timeout, signal);
      const result = await raceTiered(this.providers(videoId, { apiList, baseUrl, localHandlers }), {
        fetchJson: get,
        timeout: this.timeout,
        deadline: this.deadline,
        now: () => this.now() - startedAt,
        runProvider: (provider, providerSignal) => provider.run(providerSignal),
        parentSignal: signal,
        validateStream: this.validateStream,
        health: this.health,
      });

      if (!result) return null;

      const value = {
        data: result.data,
        provider: result.provider,
        tier: result.tier,
        ms: result.ms,
        cached: false,
      };
      this.stats.byProvider[result.provider] = (this.stats.byProvider[result.provider] || 0) + 1;
      const ttl = Number(this.ttlByProvider[result.provider]) > 0
        ? Number(this.ttlByProvider[result.provider])
        : this.ttl;
      this.cache.set(videoId, { value, expiry: this.now() + ttl });
      return value;
    })();

    this.inflight.set(videoId, request);
    try {
      return await request;
    } finally {
      if (this.inflight.get(videoId) === request) this.inflight.delete(videoId);
    }
  }

  /** コメントは「無くてもページは出す」。打ち切り時間を超えたら空で返す。 */
  async resolveComments(videoId, { apiList = [], commentTimeout = DEFAULTS.commentTimeout } = {}) {
    const empty = { commentCount: 0, comments: [] };

    // コメントは変化が遅いので短時間キャッシュする（動画ページの行き来を速くする）
    const cached = this.commentCache.get(videoId);
    if (cached && cached.expiry > this.now()) {
      this.stats.commentHits += 1;
      return cached.value;
    }
    if (!apiList.length) return empty;
    const attempt = (async () => {
      for (const base of apiList) {
        try {
          const data = await fetchJson(this.fetchImpl, `${base}/api/comments/${videoId}`, commentTimeout);
          const normalized = normalizeComments(data);
          if (normalized.comments.length || normalized.commentCount) return normalized;
        } catch (e) {
          /* 次の API へ */
        }
      }
      return empty;
    })();

    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(empty), commentTimeout);
      if (typeof timer.unref === 'function') timer.unref();
    });

    let result;
    try {
      result = await Promise.race([attempt, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    // 0件のときはキャッシュしない（直後に取り直せるように）
    if (result && (result.comments.length || result.commentCount)) {
      this.commentCache.set(videoId, { value: result, expiry: this.now() + this.commentTtl });
    }
    return result || empty;
  }

  /** 取得元の稼働状況（統計 + サーキットブレーカー）を返す。認証情報は含まない。 */
  status() {
    return {
      stats: { ...this.stats, byProvider: { ...this.stats.byProvider } },
      health: this.health.status(),
      cacheSize: this.cache.size,
      inflight: this.inflight.size,
      now: this.now(),
    };
  }

  /** 期限切れキャッシュの掃除（index.js の定期処理から呼ばれる） */
  sweep() {
    const now = this.now();
    for (const store of [this.cache, this.commentCache, this.lateCache]) {
      for (const [key, entry] of store) {
        if (entry.expiry <= now) store.delete(key);
      }
    }
  }
}

module.exports = {
  StreamResolver,
  TIER,
  DEFAULTS,
  INVIDIOUS_BASES,
  PIPED_BASES,
  ACETHINKER_BASES,
  ACETHINKER_LIST_URL,
  FREEMAKE_BASE,
  normalizeComments,
  normalizeInvidiousVideo,
  normalizePipedVideo,
  normalizeAceThinkerVideo,
  normalizeFreemakeVideo,
  lateTargetUrl,
  hasStream,
};
