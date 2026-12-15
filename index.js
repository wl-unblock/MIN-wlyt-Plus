const express = require("express");
const http = require("http");
const path = require("path");
const yts = require("youtube-search-api");
const fetch = require("node-fetch");
const cookieParser = require("cookie-parser");
const https = require("https");
const fs = require('fs');
const crypto = require('crypto');
const {
  StreamResolver,
  normalizeInvidiousVideo,
  normalizePipedVideo,
  normalizeAceThinkerVideo,
  normalizeFreemakeVideo,
  INVIDIOUS_BASES,
  PIPED_BASES,
  ACETHINKER_BASES,
  ACETHINKER_LIST_URL,
  FREEMAKE_BASE,
} = require("./lib/stream-resolver");
const {
  buildNocookieUrl,
  buildElixirUrl,
  playbackTypeOf,
  fetchEduEmbedUrl,
  selectBestPlayback,
} = require("./lib/playback-modes");
const { YtMetadata, textOf } = require("./lib/yt-innertube");
const { buildSearchParams, filtersFromQuery } = require("./lib/search-filters");
const { createProxiedFetch, createDirectFallbackFetch, proxiesFromEnv, parseProxyList } = require("./lib/proxy-tunnel");
const { ProxyHarvester } = require("./lib/proxy-sources");

let wispServer = null;
try {
  wispServer = require('@mercuryworkshop/wisp-js/server');
} catch (e) {
  console.warn('[@mercuryworkshop/wisp-js] not loaded:', e.message);
}

const app = express();
const server = http.createServer();
const port = process.env.PORT || 3000;

app.set("views", path.join(__dirname, "views"));
app.set("view engine", "ejs");

// 上流（Min-Tube API）の一覧URL。セルフホスト時やテスト時は MIN_TUBE_API_LIST で差し替えられる。
const API_HEALTH_CHECKER = process.env.MIN_TUBE_API_LIST
  || "https://raw.githubusercontent.com/Minotaur-ZAOU/test/refs/heads/main/min-tube-api.json";
const TEMP_API_LIST = API_HEALTH_CHECKER;
const RAPID_API_HOST = 'ytstream-download-youtube-videos.p.rapidapi.com';
const videoCache = new Map();
const userAgents = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0"
];

const keys = [
  process.env.RAPIDAPI_KEY_1 || '69e2995a79mshcb657184ba6731cp16f684jsn32054a070ba5',
  process.env.RAPIDAPI_KEY_2 || 'ece95806fdmshe322f47bce30060p1c3411jsn41a3d4820039',
  process.env.RAPIDAPI_KEY_3 || '41c9265bc6msha0fa7dfc1a63eabp18bf7cjsne6ef10b79b38'
];

const PROXY_DIR = path.join(__dirname, 'proxy');


app.use(express.static(path.join(__dirname, "public")));
app.use(cookieParser());

// Lightweight endpoint for hosting-platform health checks; it does not depend on upstream APIs.
// commit を返すことで、push 後の自動デプロイがどのコードかを確認できる。
app.get("/healthz", (_req, res) => {
  res.status(200).json({
    status: "ok",
    commit: process.env.VERCEL_GIT_COMMIT_SHA || process.env.GITHUB_SHA || "",
    now: Date.now(),
  });
});

/**
 * アイコンが無いチャンネル用のプレースホルダ（頭文字＋安定した色）。
 *
 * 以前は ui-avatars.com を直に叩いていたが、IPブロック環境やそのサービス側の障害で
 * 画像が落ちると onerror で消え、「チャンネルアイコンが表示されない」状態になっていた。
 * 自前で返せば外部に依存しない。
 */
const AVATAR_COLORS = ['#ff0000', '#ff6d00', '#ffd600', '#00c853', '#00b0ff', '#651fff', '#d500f9', '#f50057'];

function avatarInitial(name) {
  const ch = String(name || '').trim();
  if (!ch) return '?';
  // 絵文字などを壊さないよう codePointAt で1文字取る
  return String.fromCodePoint(ch.codePointAt(0)).toUpperCase();
}

function avatarColor(name) {
  const str = String(name || '');
  let sum = 0;
  for (const ch of str) sum = (sum + ch.codePointAt(0)) % 2147483647;
  return AVATAR_COLORS[sum % AVATAR_COLORS.length];
}

app.get("/api/avatar", (req, res) => {
  const name = String(req.query.name || '').trim().slice(0, 64);
  const known = knownAvatar(name);
  if (known && /^https?:\/\//i.test(known)) {
    // 実アイコンを覚えている場合はそこへ飛ばす（CORS/Referer 対策の referrerPolicy はフロント側）
    return res.redirect(302, known);
  }
  const initial = avatarInitial(name || '?');
  const bg = avatarColor(name || '?');
  // 頭文字は利用者入力由来なので XML として必ず逃がす（SVG はスクリプトを実行できる）
  const safeInitial = initial.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64" role="img" aria-label="${safeInitial}">`
    + `<rect width="64" height="64" rx="32" fill="${bg}"/>`
    + `<text x="32" y="41" text-anchor="middle" font-family="Roboto,Arial,sans-serif" font-size="30" font-weight="500" fill="#ffffff">${safeInitial}</text>`
    + `</svg>`;
  res.set({
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'Cache-Control': 'public, max-age=86400',
  });
  res.end(svg);
});

/* --------------------------------------------------- 従来経路の扱い */
/**
 * 従来経路（youtube-search-api）は www.youtube.com に直に取りに行く。
 * IPブロック環境では毎回数秒ハングして終わるので、
 *   1. 一度失敗したらしばらく使わない（無駄な外向き通信を止める）
 *   2. YouTube 本体に拒否されている最中はそもそも試さない
 *   3. いつまでも待たせない（時間で切る）
 * この3つで「0件になるまでの時間」を短くする。
 */
const LEGACY_COOLDOWN = 5 * 60 * 1000;
// 待たせすぎない（ホームが0件のまま固まるので）。短くしたいときは環境変数で。
const LEGACY_TIMEOUT = Math.max(300, parseInt(process.env.YT_LEGACY_TIMEOUT, 10) || 4000);
let legacyDeadUntil = 0;

function legacyIsDead() {
  return Date.now() < legacyDeadUntil;
}

function legacyDisabled() {
  return legacyIsDead() || !!(YT_META_ENABLED && ytMeta && ytMeta.isBlocked);
}

/** 従来経路で検索する。使えない/失敗なら空配列（落ちない）。 */
async function legacySearch(q, limit = 20, page = 0) {
  if (legacyDisabled()) return [];
  let timer;
  try {
    const results = await Promise.race([
      yts.GetListByKeyword(q, false, limit, page),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('legacy timeout')), LEGACY_TIMEOUT);
      }),
    ]);
    return normalizeYtsItems(results && results.items);
  } catch (err) {
    legacyDeadUntil = Date.now() + LEGACY_COOLDOWN;
    if (process.env.YT_META_DEBUG) console.warn('[legacy] dead for a while:', err && err.message);
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** id が被らないように足す */
function mergeItems(base, extra, limit = 60) {
  const seen = new Set();
  const out = [];
  for (const item of [...(base || []), ...(extra || [])]) {
    if (!item || !item.id) continue;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/* ------------------------------------------------------------ 検索候補 */
/**
 * 検索候補（サジェスト）
 *
 * 以前はブラウザが suggestqueries.google.com へ JSONP で直に取りに行っていたが、
 * IPブロック環境ではそれも落ちて候補が一切出なかった。
 * サーバ側に移して:
 *   1. プロキシが使えればプロキシ経由で取りに行く
 *   2. 結果はしばらくキャッシュする（同じ入力で毎回外に出ない）
 *   3. 取れなくても 500 にせず空を返す（フロントは履歴で代替する）
 */
const SUGGEST_ENDPOINTS = (process.env.YT_SUGGEST_URLS || 'https://suggestqueries.google.com/complete/search,https://suggestqueries-clients6.youtube.com/complete/search')
  .split(',').map((u) => u.trim()).filter(Boolean);
const SUGGEST_TTL = 10 * 60 * 1000;
const SUGGEST_MAX = 200;
const suggestCache = new Map();

function suggestCached(q) {
  const hit = suggestCache.get(q);
  if (!hit) return null;
  if (Date.now() - hit.at > SUGGEST_TTL) {
    suggestCache.delete(q);
    return null;
  }
  return hit.items;
}

/** 候補のJSONP/JSONをほどく（"window.google..." 形式にも一応対応） */
function parseSuggestBody(text) {
  let str = String(text || '').trim();
  if (!str) return [];
  const open = str.indexOf('(');
  if (open > 0 && str.endsWith(')')) {
    // google.suggest({...}) のようなラップを外す
    const head = str.slice(0, open).trim();
    if (head && !head.startsWith('[') && !head.startsWith('{')) {
      str = str.slice(open + 1, -1).trim();
    }
  }
  const data = JSON.parse(str);
  const raw = Array.isArray(data) && Array.isArray(data[1]) ? data[1] : [];
  const out = [];
  for (const entry of raw) {
    // [ "曲名", 0 ] または [ "曲名", 0, [ [タイプ, 0], ... ] ]
    const term = Array.isArray(entry) ? entry[0] : entry;
    if (typeof term === 'string' && term.trim()) out.push(term.trim().slice(0, 120));
  }
  return out.slice(0, 12);
}

async function fetchSuggest(q) {
  const cached = suggestCached(q);
  if (cached) return { items: cached, source: 'cache' };

  // メタデータ経路の fetch は（設定されていれば）プロキシを通るので使い回す
  const fetchImpl = (YT_META_ENABLED && ytMeta && typeof ytMeta.fetchImpl === 'function')
    ? ytMeta.fetchImpl
    : fetch;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 2500) : null;

  try {
    for (const base of SUGGEST_ENDPOINTS) {
      const url = `${base}?client=youtube&ds=yt&hl=ja&q=${encodeURIComponent(q)}`;
      try {
        const res = await fetchImpl(url, {
          headers: { 'User-Agent': 'Mozilla/5.0', Accept: '*/*' },
          signal: controller ? controller.signal : undefined,
        });
        if (!res || !res.ok) continue;
        const items = parseSuggestBody(await res.text());
        if (items.length) {
          if (suggestCache.size >= SUGGEST_MAX) {
            suggestCache.delete(suggestCache.keys().next().value); // 古いものから捨てる
          }
          suggestCache.set(q, { items, at: Date.now() });
          return { items, source: 'remote' };
        }
      } catch (e) {
        if (process.env.YT_META_DEBUG) console.warn('[suggest]', base, e && e.message);
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
  return { items: [], source: 'none' };
}

app.get("/api/suggest", async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (!q) return res.json({ query: '', items: [], source: 'none' });
  try {
    const out = await fetchSuggest(q);
    res.json({ query: q, ...out });
  } catch (err) {
    // 候補が取れなくても検索自体はできるので、空で返す
    res.json({ query: q, items: [], source: 'none' });
  }
});

// メタデータ高速経路の診断用。実機検証のときだけ YT_META_DEBUG=1 で有効にする。
// 既定では 404（外部にキャッシュの中身や visitorId を見せない）。
app.get("/api/meta-stats", (_req, res) => {
  if (process.env.YT_META_DEBUG !== "1") return res.status(404).json({ error: "not found" });
  res.json({
    enabled: YT_META_ENABLED,
    hasVisitorId: !!ytMeta.visitorId,
    cacheSize: ytMeta.cache.size,
    stats: ytMeta.stats,
    meta: ytMeta.state(),     // サーキットブレーカー / ネガティブキャッシュの状態
    proxy: ytFetch.status(),  // プロキシの利用状況（認証情報は含めない）
    proxySources: proxyHarvester ? proxyHarvester.status() : { enabled: false, reason: 'YT_META_PROXY が手動設定されている' },
    now: Date.now(),
  });
});

let apiListCache = [];

async function updateApiListCache() {
  try {
    const response = await fetchWithTimeout(API_HEALTH_CHECKER, {}, 5000);
    if (response.ok) {
      const mainApiList = await response.json();
      if (Array.isArray(mainApiList) && mainApiList.length > 0) {
        apiListCache = mainApiList;
        console.log("API List updated.");
      }
    }
  } catch (err) {
    console.error("API update failed.");
  }
}

// 起動時に裏で更新するが、serverless のコールドスタートでは最初のリクエストが
// 完了前に入ることがある。resolveApiList() で「最大1秒だけ」待つようにする。
let apiListPromise = updateApiListCache();
const apiListInterval = setInterval(updateApiListCache, 1000 * 60 * 10);
if (typeof apiListInterval.unref === 'function') apiListInterval.unref();

async function resolveApiList(timeout = 1000) {
  if (apiListCache.length) return apiListCache;
  if (!apiListPromise) apiListPromise = updateApiListCache();
  await Promise.race([
    apiListPromise,
    new Promise((resolve) => setTimeout(resolve, timeout)),
  ]).catch(() => {});
  return apiListCache;
}

function fetchWithTimeout(url, options = {}, timeout = 5000, fetchImpl = fetch) {
  // Promise.race だけだと、成功時にタイマーが残ってイベントループを遅らせ、
  // 失敗時にタイマー側の reject が未処理になることがある。
  // AbortController で実際に中断し、タイマーは必ず片付ける。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const opts = { ...options, signal: options.signal || controller.signal };
  return fetchImpl(url, opts)
    .then((res) => {
      clearTimeout(timer);
      return res;
    }, (err) => {
      clearTimeout(timer);
      if (controller.signal.aborted) {
        throw new Error(`Timeout after ${timeout}ms`);
      }
      throw err;
    });
}

// ストリーム提供元の上流リクエストを、タイムアウト時に実際に中断する。
// Promise.race だけで待ち切るとソケットが残り、次の動画取得を遅らせるため。
async function fetchWithAbort(url, options = {}, timeout = 3500, read = async (response) => response, fetchImpl = fetch) {
  const controller = new AbortController();
  const parentSignal = options.signal;
  const abortFromParent = () => controller.abort(parentSignal && parentSignal.reason);
  if (parentSignal) {
    if (parentSignal.aborted) abortFromParent();
    else parentSignal.addEventListener('abort', abortFromParent, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetchImpl(url, { ...options, signal: controller.signal });
    return await read(response);
  } finally {
    clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener('abort', abortFromParent);
  }
}

function abortOnResponseClose(res) {
  const controller = new AbortController();
  const abortIfDisconnected = () => {
    controller.signal.clientDisconnect = true;
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', abortIfDisconnected);
  return {
    signal: controller.signal,
    cleanup: () => res.removeListener('close', abortIfDisconnected),
  };
}

// --- メタデータ解決（InnerTube 直結の高速経路。失敗時は従来の yts 経路へフォールバック） ---
// YT_META=0 で無効化できる。ストリームはここを通らない（player エンドポイントは叩かない）。
//
// IP ブロックされうる環境では、プロキシ経由で叩ける。優先順位:
//   1. YT_META_PROXY=http://user:pass@host:port  … 手動指定（カンマ区切りで複数、socks5:// も可）
//   2. 無料プロキシリストの自動取得            … 既定で有効（YT_META_PROXY_AUTO=0 で止める）
//   3. HTTPS_PROXY / HTTP_PROXY                 … 自動取得を止めたときのフォールバック
// どれも無ければ直接接続。
//
// 自動取得は「裏でリストを取りに行き、取れた分から使う」ので起動をブロックしない。
// 1回も取れなければ直接接続のまま（＝今までどおり）なので、壊れても従来経路で動く。
const YT_META_ENABLED = process.env.YT_META !== "0";
const manualProxies = process.env.YT_META_PROXY ? parseProxyList(process.env.YT_META_PROXY) : [];
const autoProxy = !manualProxies.length && process.env.YT_META_PROXY_AUTO !== "0";
const ytProxies = manualProxies.length ? manualProxies : (autoProxy ? [] : proxiesFromEnv(process.env));
const ytFetch = createProxiedFetch({
  proxies: ytProxies,
  fetchImpl: fetch,
  tunnelTimeout: 10000,
  // ローカル検証用。本番では触らないこと（証明書検証を無効にする）。
  rejectUnauthorized: process.env.YT_META_TLS_REJECT !== "0",
});

// --- ストリーム解決（全取得元を並列レース + メモリキャッシュ） ---
// IP BAN 環境ではYouTubeや外部APIへの直接接続が届かないため、ストリームも
// メタデータと同じプロキシプールを通す。検索(Wista)だけは ban されても使えるため
// 直接 fetch のまま（index.js の wistaSearch を変更しない）。
// プールを共有することで、メタデータ側で集めたプロキシをそのまま再利用する。
const streamFetchPool = createProxiedFetch({
  proxies: ytProxies,
  pool: ytFetch.pool,
  fetchImpl: fetch,
  tunnelTimeout: 10000,
  rejectUnauthorized: process.env.YT_META_TLS_REJECT !== "0",
});
// プロキシが死んでいても direct が通る環境では、同じリクエストを直接接続で再試行する。
// 遅いプロキシで呼び出し側の signal が abort 済みでも、新しい signal で再試行する。
const streamFetch = createDirectFallbackFetch(streamFetchPool, {
  directFetchImpl: fetch,
  retryTimeout: 6000,
});

// 取得した direct URL が本当に再生可能か（403 の stale URL でないか）を Range で検証する。
// Min-Tube API が返す googlevideo URL は生成元の IP に紐づき、こちらから 403 になることがある。
async function probeStreamUrl(url, signal) {
  if (!isDirectStreamUrl(url)) return false;
  if (signal && signal.aborted) return false;
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal && signal.reason);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await streamFetch(url, {
      method: 'GET',
      headers: {
        Range: 'bytes=0-1023',
        'User-Agent': userAgents[0],
      },
      signal: controller.signal,
    });
    if (!res || !res.ok) return false;
    const type = String(res.headers.get('content-type') || '').toLowerCase();
    if (type && !/^(video|audio)\//.test(type) && !type.includes('octet-stream')) return false;
    try {
      if (res.body && typeof res.body.destroy === 'function') res.body.destroy();
    } catch (e) { /* 検証用の先頭だけ読めれば十分 */ }
    return true;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// googlevideo の直リンクが発行元 IP に紐づいて 403 になる場合、
// redirector.googlevideo.com 経由なら別エッジに振り分けられて再生できることがある。
function withGooglevideoRedirector(url) {
  if (typeof url !== 'string' || !url) return '';
  try {
    const parsed = new URL(url);
    if (!/\.googlevideo\.com$/i.test(parsed.hostname) || parsed.hostname === 'redirector.googlevideo.com') {
      return '';
    }
    parsed.hostname = 'redirector.googlevideo.com';
    return parsed.toString();
  } catch (e) {
    return '';
  }
}

async function ensurePlayableUrl(url, signal) {
  if (await probeStreamUrl(url, signal)) return url;
  const alt = withGooglevideoRedirector(url);
  if (alt && (await probeStreamUrl(alt, signal))) return alt;
  return '';
}

async function validateStreamData(data, signal) {
  if (!data || !isDirectStreamUrl(data.stream_url)) return false;
  const checks = [ensurePlayableUrl(data.stream_url, signal)];
  if (data.separateAudio && data.audioUrl) {
    checks.push(ensurePlayableUrl(data.audioUrl, signal));
  }
  const playable = await Promise.all(checks);
  if (!playable.every(Boolean)) return false;
  // redirector 経由で再生できた場合は、その URL を採用する（呼び出し元の data を更新）。
  data.stream_url = playable[0];
  if (data.separateAudio && data.audioUrl) data.audioUrl = playable[1];
  if (data.highstreamUrl) data.highstreamUrl = playable[0];
  return true;
}

const streamResolver = new StreamResolver({
  fetchImpl: streamFetch,
  timeout: 5000,
  deadline: 12000,
  validateStream: validateStreamData,
});

// 取得元ごとの本体。HTTPルートと StreamResolver のローカル取得元の両方から使う。
// signal は呼び出し側（レースの勝者決定 or クライアント切断）から渡す。
async function fetchRapidData(videoId, signal) {
  // 環境変数が未設定だと keys の要素が空文字になり、そのまま送ると必ず 401 になる。
  // 実キーが無ければ通信せず即座に失敗させる（レースの他取得元を待たせるだけ）。
  const usableKeys = keys.filter((k) => typeof k === 'string' && k.trim() && !k.startsWith('process.env'));
  if (!usableKeys.length) throw new Error('RapidAPI key is not configured');
  const selectedKey = usableKeys[Math.floor(Math.random() * usableKeys.length)];
  const url = `https://${RAPID_API_HOST}/dl?id=${videoId}`;
  const data = await fetchWithAbort(url, {
    method: 'GET',
    headers: {
      'x-rapidapi-key': selectedKey,
      'x-rapidapi-host': RAPID_API_HOST,
      'Content-Type': 'application/json',
      ...(signal ? { signal } : {}),
    },
  }, 3500, async (response) => {
    if (!response.ok) throw new Error(`RapidAPI HTTP ${response.status}`);
    return response.json();
  }, streamFetch);

  if (data.status !== "OK") throw new Error('RapidAPI returned non-OK status');
  const formats = Array.isArray(data.adaptiveFormats) ? data.adaptiveFormats : [];
  const highResStream = formats.find((f) => f.qualityLabel === '1080p') || formats[0];
  // mimeType が無い要素で .includes が落ちないようにする（以前はここで TypeError になり
  // 取得元全体が失敗扱いになっていた）。
  const audioStream = formats.find((f) => typeof f?.mimeType === 'string' && f.mimeType.includes('audio'))
    || formats[formats.length - 1];
  const channelImageUrl = data.channelThumbnail?.[0]?.url || data.author?.thumbnails?.[0]?.url
    || `/api/avatar?name=${encodeURIComponent(data.channelTitle || 'Youtube Channel')}`;

  return {
    stream_url: data.formats?.[0]?.url || "",
    highstreamUrl: highResStream?.url || "",
    audioUrl: audioStream?.url || "",
    videoId: data.id,
    channelId: data.channelId,
    channelName: data.channelTitle,
    channelImage: channelImageUrl,
    videoTitle: data.title,
    videoDes: data.description,
    videoViews: parseInt(data.viewCount) || 0,
    likeCount: data.likeCount || 0,
  };
}

async function fetchSiaDlData(videoId, signal) {
  const metadataUrl = `https://siawaseok.duckdns.org/api/video2/${videoId}?depth=1`;
  const [data, rawStreamUrl] = await Promise.all([
    fetchWithAbort(metadataUrl, { ...(signal ? { signal } : {}) }, 3000, async (response) => {
      if (!response.ok) throw new Error('Metadata API response was not ok');
      return response.json();
    }, streamFetch),
    streamResolver.getLateUrl(videoId).catch(() => ""),
  ]);
  const streamUrl = String(rawStreamUrl || '').trim();
  if (streamUrl) videoCache.set(videoId, { url: streamUrl, expiry: Date.now() + 60000 });
  const parseCount = (str) => str ? (parseInt(String(str).replace(/[^0-9]/g, '')) || 0) : 0;
  return {
    stream_url: streamUrl,
    highstreamUrl: streamUrl,
    audioUrl: "",
    videoId: data.id,
    channelId: data.author?.id || "",
    channelName: data.author?.name || "",
    channelImage: data.author?.thumbnail || "",
    videoTitle: data.title,
    videoDes: data.description?.text || "",
    videoViews: parseCount(data.views || data.extended_stats?.views_original),
    likeCount: parseCount(data.likes),
  };
}

async function fetchAiFetchData(videoId, signal) {
  const apiUrl = `https://api.aijimy.com/get?code=get-youtube-videodata&text=${encodeURIComponent(videoId)}`;
  const noEmbedUrl = `https://noembed.com/embed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}`;
  const opts = signal ? { signal } : {};

  const metadataPromise = fetchWithAbort(apiUrl, opts, 2500, (response) => response.text(), streamFetch).catch(() => '');
  const titlePromise = (async () => {
    try {
      const data = await fetchWithAbort(noEmbedUrl, opts, 1800, async (response) => {
        if (!response.ok) return null;
        return response.json();
      }, streamFetch);
      if (data && !data.error) {
        return { videoTitle: data.title || videoId, channelName: data.author_name || videoId };
      }
    } catch (e) { /* 下の検索フォールバックへ */ }
    if (signal && signal.aborted) return { videoTitle: videoId, channelName: videoId };

    // 検索だけは IP BAN 下でも直接リクエストが使えるため yts をそのまま利用。
    let searchTimer;
    try {
      const searchResults = await Promise.race([
        yts.GetListByKeyword(videoId, false, 20, 0),
        new Promise((resolve) => { searchTimer = setTimeout(() => resolve(null), 900); }),
      ]);
      const matchedVideo = searchResults?.items?.find((item) => item.id === videoId);
      if (matchedVideo) {
        return { videoTitle: matchedVideo.title || videoId, channelName: matchedVideo.author?.name || videoId };
      }
    } catch (e) { /* タイトルなしで続行 */ } finally {
      if (searchTimer) clearTimeout(searchTimer);
    }
    return { videoTitle: videoId, channelName: videoId };
  })();
  const streamPromise = streamResolver.getLateUrl(videoId).catch(() => "");

  const [textData, titleInfo, rawStreamUrl] = await Promise.all([metadataPromise, titlePromise, streamPromise]);
  const descriptionMatch = String(textData || '').match(/概要欄:\s*([\s\S]*?)\s*公開日:/);
  const viewsMatch = String(textData || '').match(/再生回数:\s*(\d+)/);
  const likesMatch = String(textData || '').match(/高評価数:\s*(\d+)/);
  const finalStreamUrl = String(rawStreamUrl || '').trim()
    || `https://www.youtube-nocookie.com/embed/${videoId}`;
  if (rawStreamUrl) videoCache.set(videoId, { url: finalStreamUrl, expiry: Date.now() + 60000 });

  return {
    stream_url: finalStreamUrl,
    highstreamUrl: finalStreamUrl,
    // AI Fetch は映像と音声を分けて返さないので audioUrl は空のままにする。
    // （以前は stream_url をそのまま入れていたため、分離音声として扱われ
    //   同じ URL を音声としても読み込む二重再生になり得た）
    audioUrl: "",
    videoId,
    channelId: "",
    channelName: titleInfo.channelName,
    channelImage: `/api/avatar?name=${encodeURIComponent(titleInfo.channelName)}`,
    videoTitle: titleInfo.videoTitle,
    videoDes: descriptionMatch ? descriptionMatch[1].trim() : "",
    videoViews: viewsMatch ? parseInt(viewsMatch[1], 10) : 0,
    likeCount: likesMatch ? parseInt(likesMatch[1], 10) : 0,
  };
}

// Invidious /api/v1/videos から直接 googlevideo URL を引く保険経路。
// formatStreams が空のインスタンスでも adaptiveFormats から URL を取り出せるように正規化する。
async function fetchInvidiousData(videoId, signal, base = INVIDIOUS_BASES[0]) {
  const url = `${base}/api/v1/videos/${encodeURIComponent(videoId)}`;
  const data = await fetchWithAbort(url, { ...(signal ? { signal } : {}) }, 3000, async (response) => {
    if (!response.ok) throw new Error(`Invidious HTTP ${response.status}`);
    return response.json();
  }, streamFetch);
  const normalized = normalizeInvidiousVideo(data);
  if (normalized && !normalized.videoId) normalized.videoId = videoId;
  if (!normalized || !isDirectStreamUrl(normalized.stream_url)) {
    throw new Error('Invidious returned no direct stream URL');
  }
  return normalized;
}

// Piped /streams/:id から直接再生 URL を引く保険経路。
// muxed が無い場合は videoOnly と audioStreams を分離して返す。
async function fetchPipedData(videoId, signal, base = PIPED_BASES[0]) {
  const url = `${base}/streams/${encodeURIComponent(videoId)}`;
  const data = await fetchWithAbort(url, { ...(signal ? { signal } : {}) }, 3000, async (response) => {
    if (!response.ok) throw new Error(`Piped HTTP ${response.status}`);
    return response.json();
  }, streamFetch);
  const normalized = normalizePipedVideo(data);
  if (normalized && !normalized.videoId) normalized.videoId = videoId;
  if (!normalized || !isDirectStreamUrl(normalized.stream_url)) {
    throw new Error('Piped returned no direct stream URL');
  }
  return normalized;
}

// --- AceThinker 内部 API ---
// API 一覧は GitHub raw の yes.json を 1 時間キャッシュで使う（wkt-Plus と同じ）。
// 取得失敗時は期限切れキャッシュ、なければ既定の API ベースにフォールバックする。
let aceThinkerBases = [];
let aceThinkerBasesExpiry = 0;
let aceThinkerListInflight = null;

async function getAceThinkerBases() {
  const now = Date.now();
  if (aceThinkerBases.length && aceThinkerBasesExpiry > now) return aceThinkerBases;
  if (aceThinkerListInflight) return aceThinkerListInflight;
  aceThinkerListInflight = (async () => {
    try {
      const res = await fetchWithTimeout(ACETHINKER_LIST_URL, {
        headers: { Accept: 'application/json' },
      }, 5000, streamFetch);
      if (res.ok) {
        const list = await res.json();
        const bases = (Array.isArray(list) ? list : [])
          .filter((base) => typeof base === 'string' && /^https:\/\//i.test(base))
          .map((base) => base.trim().replace(/\/+$/, ''));
        if (bases.length) {
          aceThinkerBases = bases;
          aceThinkerBasesExpiry = now + 60 * 60 * 1000;
          return aceThinkerBases;
        }
      }
    } catch (e) {
      // 下のフォールバックへ
    }
    if (!aceThinkerBases.length) aceThinkerBases = ACETHINKER_BASES.slice();
    aceThinkerBasesExpiry = now + 60 * 1000; // 失敗時は1分後に再取得
    return aceThinkerBases;
  })().finally(() => {
    aceThinkerListInflight = null;
  });
  return aceThinkerListInflight;
}

const ACETHINKER_HEADERS = {
  'accept-language': 'ja,en;q=0.9,en-US;q=0.8',
  'cache-control': 'no-cache',
  'pragma': 'no-cache',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
  'sec-ch-ua': '"Not:A-Brand";v="8", "Chromium";v="156", "Google Chrome";v="156"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-mode': 'cors',
  'sec-fetch-site': 'same-origin',
};

async function fetchAceThinkerData(videoId, signal, baseHint) {
  const bases = await getAceThinkerBases();
  const candidates = shuffle([...new Set([...bases, baseHint].filter(Boolean))]);
  let lastError = null;
  for (const rawBase of candidates) {
    if (signal && signal.aborted) break;
    const base = `${String(rawBase).replace(/\/+$/, '').replace(/\/downloader$/, '')}/downloader`;
    try {
      // ブラウザの事前通信を模倣する getip.php。結果は使わないので待たずに投げる。
      fetchWithAbort(`${base}/api/getip.php`, {
        headers: {
          Accept: 'application/json, text/javascript, */*; q=0.01',
          'X-Requested-With': 'XMLHttpRequest',
          Referer: `${base}/`,
          ...ACETHINKER_HEADERS,
        },
        ...(signal ? { signal } : {}),
      }, 1500, (response) => response.text(), streamFetch).catch(() => {});

      const apiUrl = `${base}/api/dlapinewv2.php?url=https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
      const data = await fetchWithAbort(apiUrl, {
        headers: {
          Accept: 'application/json, text/plain, */*',
          Referer: `${base}/`,
          ...ACETHINKER_HEADERS,
        },
        ...(signal ? { signal } : {}),
      }, 4000, async (response) => {
        if (!response.ok) throw new Error(`AceThinker HTTP ${response.status}`);
        return response.json();
      }, streamFetch);

      const normalized = normalizeAceThinkerVideo(data);
      if (!normalized || !isDirectStreamUrl(normalized.stream_url)) {
        throw new Error('AceThinker returned no direct stream URL');
      }
      if (!normalized.videoId) normalized.videoId = videoId;
      return normalized;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('AceThinker API failed');
}

// --- Freemake 内部 API ---
// ブラウザからの実通信と同じヘッダー一式を付けて /api/videoinfo/:id を叩く。
// metrics / OPTIONS は付けなくても GET が成功することを実測で確認済みのため、
// レイテンシを増やさないよう GET のみ行う。
const freemakeHeaders = () => ({
  Accept: 'application/json, text/javascript, */*; q=0.01',
  Origin: 'https://www.freemake.com',
  Referer: 'https://www.freemake.com/jp/free_video_downloader/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36',
  'X-Analytics-Header': 'UA-18256617-1',
  'X-CF-Country': 'JP',
  'X-Experiments': 'ss641.disabled;ss644_360p.disabled;ss656.disabled;ss661.enabled;cs210.media_element',
  'X-Processing-Id': crypto.randomUUID(),
  'X-Remote-Host': 'www.freemake.com',
  'X-Request-Attempt': '1',
  'X-Session-Id': String(Math.floor(Math.random() * 2000000000)),
  'X-User-Browser': 'Chrome',
  'X-User-Id': crypto.randomUUID(),
  'X-User-Platform': 'Windows x86_64',
});

async function fetchFreemakeData(videoId, signal) {
  const url = `${FREEMAKE_BASE}/api/videoinfo/${encodeURIComponent(videoId)}?atn=1`;
  const data = await fetchWithAbort(url, {
    headers: freemakeHeaders(),
    ...(signal ? { signal } : {}),
  }, 4000, async (response) => {
    if (!response.ok) throw new Error(`Freemake HTTP ${response.status}`);
    return response.json();
  }, streamFetch);
  const normalized = normalizeFreemakeVideo(data);
  if (!normalized || !isDirectStreamUrl(normalized.stream_url)) {
    throw new Error('Freemake returned no direct stream URL');
  }
  if (!normalized.videoId) normalized.videoId = videoId;
  return normalized;
}

const streamLocalHandlers = {
  'sia-dl': fetchSiaDlData,
  'rapid': fetchRapidData,
  'ai-fetch': fetchAiFetchData,
  'invidious': fetchInvidiousData,
  'piped': fetchPipedData,
  'acethinker': fetchAceThinkerData,
  'freemake': fetchFreemakeData,
};

// --- 動画サーバー（再生モード）の共通解決 ---
// すべてのルートはここを通る。自己 HTTP は呼ばず、StreamResolver / 共通モジュールを直接使う。
async function resolveGooglevideoPlayback(videoId) {
  const resolved = await streamResolver.resolve(videoId, {
    apiList: await resolveApiList(),
    localHandlers: streamLocalHandlers,
  });
  const data = (resolved && resolved.data) || {};
  const url = data.stream_url || '';
  if (!isDirectStreamUrl(url)) throw new Error('googlevideo stream URL was not resolved');
  const result = { url: String(url).trim() };
  if (data.separateAudio && data.audioUrl) {
    result.audioUrl = data.audioUrl;
    result.separateAudio = true;
  }
  return result;
}

// DL-Pro: getlate.dev のリダイレクト先を第一候補にし、403/タイムアウト時は
// StreamResolver（Min-Tube / Invidious 等）の direct URL へフォールバックする。
async function resolveDlProPlayback(videoId) {
  try {
    const url = await streamResolver.getLateUrl(videoId);
    if (isDirectStreamUrl(url) && await probeStreamUrl(url)) return { url: String(url).trim() };
  } catch (e) {
    // IP BAN 環境では getlate.dev が 403 を返すことがあるため下へ落とす
  }
  return resolveGooglevideoPlayback(videoId);
}

// AceThinker / Freemake の単体取得（再生モードから直接呼ぶ用）。
// 取得した URL は実際に Range で再生可能か検証してから返す。
async function resolveDirectProviderPlayback(videoId, fetcher) {
  const data = await fetcher(videoId);
  if (!data || !isDirectStreamUrl(data.stream_url)) throw new Error('direct stream URL was not resolved');
  if (!(await validateStreamData(data))) throw new Error('stream URL validation failed');
  const result = { url: String(data.stream_url).trim() };
  if (data.separateAudio && data.audioUrl) {
    result.audioUrl = data.audioUrl;
    result.separateAudio = true;
  }
  return result;
}

function playbackBaseUrl(req) {
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const protocol = forwarded === 'https' ? 'https' : (req.protocol || 'http');
  return `${protocol}://${req.get('host')}`;
}

function playbackOption(mode, source, value) {
  const data = value && typeof value === 'object' ? value : { url: value };
  const url = String(data.url || '').trim();
  if (!url) return null;
  return {
    mode,
    source,
    url,
    type: playbackTypeOf(url),
    ...(data.audioUrl ? { audioUrl: data.audioUrl, separateAudio: true } : {}),
  };
}

async function resolvePlaybackOption(mode, videoId, baseUrl) {
  switch (mode) {
    case 'googlevideo':
      return playbackOption(mode, 'stream-resolver', await resolveGooglevideoPlayback(videoId));
    case 'dl-pro':
      return playbackOption(mode, 'dl-pro', await resolveDlProPlayback(videoId));
    case 'acethinker':
      return playbackOption(mode, 'acethinker', await resolveDirectProviderPlayback(videoId, fetchAceThinkerData));
    case 'freemake':
      return playbackOption(mode, 'freemake', await resolveDirectProviderPlayback(videoId, fetchFreemakeData));
    case 'youtube-nocookie':
      return playbackOption(mode, 'youtube-nocookie', buildNocookieUrl(videoId));
    case 'youtubeedu-kahoot':
      return playbackOption(mode, 'edu/1.txt', await fetchEduEmbedUrl('kahoot', videoId, { fetchImpl: fetch }));
    case 'youtubeedu-scratch':
      return playbackOption(mode, 'edu/2.txt', await fetchEduEmbedUrl('scratch', videoId, { fetchImpl: fetch }));
    case 'elixir-network':
      return playbackOption(mode, 'wisp', buildElixirUrl(videoId, baseUrl));
    case 'youtube-pro':
      return selectBestPlayback(videoId, {
        baseUrl,
        fetchImpl: fetch,
        resolveGooglevideo: () => resolveGooglevideoPlayback(videoId).catch(() => ''),
        resolveDlPro: () => resolveDlProPlayback(videoId).catch(() => ''),
        resolveAceThinker: () => resolveDirectProviderPlayback(videoId, fetchAceThinkerData).catch(() => ''),
        resolveFreemake: () => resolveDirectProviderPlayback(videoId, fetchFreemakeData).catch(() => ''),
      });
    default:
      return null;
  }
}

/**
 * ショート判定。IP BAN 環境では www.youtube.com への直接接続が届かないため
 * プロキシ経由で HEAD を投げる。/video/:id からも自身の HTTP API を叩かず直接呼ぶ。
 * 定数(memoryCache / CACHE_TTL / USER_AGENT / isValidId)はこのファイル後半で定義されるが、
 * 呼び出しは全ルート登録後なので参照時に初期化済み。
 */
async function resolveShortStatus(videoId, signal) {
  const cacheKey = `short:${videoId}`;
  const cached = memoryCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp < CACHE_TTL)) return cached.data;

  const response = await fetchWithAbort(`https://www.youtube.com/shorts/${videoId}`, {
    method: 'HEAD',
    redirect: 'manual',
    headers: { 'User-Agent': USER_AGENT },
    ...(signal ? { signal } : {}),
  }, 3500, (res) => res, streamFetch);

  if (response.status === 429) throw Object.assign(new Error('rate limited'), { status: 429 });
  let isShort = false;
  let exists = true;
  if (response.status === 200) isShort = true;
  else if (response.status === 302 || response.status === 303) isShort = false;
  else if (response.status === 404) exists = false;

  const result = { videoId, exists, isShort };
  setCache(cacheKey, result);
  return result;
}

const ytMeta = new YtMetadata({
  fetchImpl: ytFetch,
  timeout: 6000,
  hedgeMs: 400,
  host: process.env.YT_META_HOST || "https://www.youtube.com",
  logger: (msg, extra) => {
    if (process.env.YT_META_DEBUG === "1") console.log(msg, extra || "");
  },
});

// 無料プロキシリストの自動取得（YT_META_PROXY を手で設定したときは動かない）
const proxyHarvester = autoProxy
  ? new ProxyHarvester({
    pool: ytFetch.pool,
    fetchImpl: fetch,
    sources: process.env.YT_META_PROXY_SOURCES,
    // ローカルのモック検証用（127.0.0.1 のプロキシを許可する）。本番では使わない。
    allowPrivate: process.env.YT_META_PROXY_ALLOW_PRIVATE === "1",
    logger: (msg, extra) => {
      if (process.env.YT_META_DEBUG === "1") console.log(msg, extra || "");
    },
  })
  : null;

if (YT_META_ENABLED) {
  proxyHarvester?.start(); // 裏でリストを取りに行く（起動は待たない）
  // 起動時に裏で visitorData とトレンドを温める（初回の1往復を隠す）。
  // 取れたアイコンもここで覚えておくと、後でブロックされても使い回せる。
  ytMeta.warmup().then((r) => rememberAvatars(r && r.trending ? r.trending.items : null)).catch(() => {});
  const sweepTimer = setInterval(() => ytMeta.sweep(), 300000);
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
}

/** 表示順を毎回シャッフルする（Fisher-Yates） */
function shuffle(list) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/**
 * youtube-search-api の結果を home.html が期待する形に整える。
 *
 * youtube-search-api は { id, type, thumbnail, title, channelTitle,
 * shortBylineText, length, isLive } しか返さない。
 * つまり viewCountText / publishedTimeText / channelThumbnail は常に無く、
 * length も文字列ではなく {simpleText} のオブジェクト。
 * home.html は YouTube 形式のフィールド名を見るので、ここで揃えておかないと
 * 「再生数・投稿日・再生時間・チャンネルアイコン」が全部消える。
 */
/* ------------------------------------------------------------------ アイコン */
/**
 * チャンネル名 → アイコンURL の小さな記憶域。
 *
 * InnerTube が通ったときに覚えておき、ブロックされて従来経路に落ちたときでも
 * 同じチャンネルのアイコンを出せるようにする（外部サービスへの依存を増やさない）。
 */
const AVATAR_TTL = 7 * 24 * 60 * 60 * 1000;
const avatarCache = new Map(); // name(小文字) -> { url, at }

function rememberAvatars(items) {
  for (const it of items || []) {
    const name = String(it.channelTitle || it.channel || it.author || '').trim();
    const url = it.channelThumbnail || it.channelImage || it.avatar;
    if (!name || !url) continue;
    avatarCache.set(name.toLowerCase(), { url, at: Date.now() });
  }
}

/** 取れなかった分は、以前に取れたアイコンで埋める（同じチャンネルならまず同じ画像） */
function fillAvatars(items) {
  for (const it of items || []) {
    if (!it || it.channelThumbnail) continue;
    const known = knownAvatar(it.channelTitle || it.channel || '');
    if (known) it.channelThumbnail = known;
  }
  return items;
}

function knownAvatar(name) {
  const hit = avatarCache.get(String(name || '').trim().toLowerCase());
  if (!hit) return '';
  if (Date.now() - hit.at > AVATAR_TTL) {
    avatarCache.delete(String(name || '').trim().toLowerCase());
    return '';
  }
  return hit.url;
}

function normalizeYtsItems(items) {
  return (items || [])
    .map((item) => {
      if (!item || !item.id || item.type === 'channel' || item.type === 'playlist') return null;
      return {
        ...item,
        type: 'video',
        lengthText: typeof item.lengthText === 'string'
          ? item.lengthText
          : textOf(item.lengthText != null ? item.lengthText : item.length),
        channelTitle: item.channelTitle || textOf(item.shortBylineText) || '',
        viewCountText: item.viewCountText || '',
        publishedTimeText: item.publishedTimeText || '',
        // 以前に InnerTube で取れたアイコンがあれば使い回す
        channelThumbnail: item.channelThumbnail || knownAvatar(item.channelTitle || textOf(item.shortBylineText) || ''),
      };
    })
    .filter(Boolean);
}

/**
 * 高速経路を試し、空振り（失敗・0件）なら従来の取得処理を実行する。
 * 「追加」なので、どちらも失敗したときの振る舞いは今までどおり。
 */
async function fastMeta(name, attempt, fallback, { timeout = 3500 } = {}) {
  if (!YT_META_ENABLED) return fallback();
  let timer;
  const budget = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${name} fast-path timeout`)), timeout);
  });
  const job = attempt();
  job.catch(() => {}); // 予算超過で負けた分の unhandled rejection を握りつぶす
  try {
    const out = await Promise.race([job, budget]);
    if (out && (!Array.isArray(out.items) || out.items.length > 0)) {
      rememberAvatars(out.items || (out.video ? [out.video] : []));
      fillAvatars(out.items);
      return out;
    }
    throw new Error(`${name} fast-path empty`);
  } catch (err) {
    console.warn(`[yt-meta] ${name} fallback:`, err && err.message);
    return fallback();
  } finally {
    clearTimeout(timer);
  }
}

/* SEARCH_ONLY_BEGIN */
// 検索専用の取得処理を既存ファイル内に閉じ込める。再生等のAPIには流用しない。
const { WistaSearch, SearchResolver } = (() => {
  const { TtlCache } = require("./lib/ttl-cache");
  /**
   * Wista の「キーワード検索だけ」を利用するアダプタ。
   * apiListCache / StreamResolver には登録しない。上流へのパスは /api/search に固定。
   */

  const DEFAULT_SEARCH_BASES = Object.freeze([
    'https://wista-yt-api-ls13.onrender.com',
    'https://wista-yt-api-vdjb.onrender.com',
    'https://wista-yt-api-n85t.onrender.com',
    'https://wista-yt-api-0jl8.onrender.com',
    'https://wista-yt-api.onrender.com',
  ]);
  const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

  function text(value) {
    if (typeof value === 'string' || typeof value === 'number') return String(value);
    if (!value || typeof value !== 'object') return '';
    for (const key of ['text', 'simpleText', 'content']) {
      if (typeof value[key] === 'string') return value[key];
    }
    return Array.isArray(value.runs) ? value.runs.map((run) => text(run && run.text)).join('') : '';
  }

  function httpUrl(value) {
    if (typeof value !== 'string') return '';
    try {
      const url = new URL(value.startsWith('//') ? `https:${value}` : value);
      return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : '';
    } catch (_) {
      return '';
    }
  }

  function thumbnails(value) {
    const list = Array.isArray(value) ? value : (value && value.thumbnails) || [];
    if (!Array.isArray(list)) return [];
    return list.map((thumb) => ({
      url: httpUrl(thumb && thumb.url),
      width: Math.max(0, Number(thumb && thumb.width) || 0),
      height: Math.max(0, Number(thumb && thumb.height) || 0),
    })).filter((thumb) => thumb.url).sort((a, b) => b.width - a.width);
  }

  function durationText(value) {
    const label = text(value);
    if (label) return label;
    const seconds = value && value.seconds;
    if (!Number.isFinite(seconds) || seconds < 0) return '';
    const n = Math.floor(seconds);
    const mmss = `${Math.floor(n / 60) % 60}:${String(n % 60).padStart(2, '0')}`;
    return n >= 3600 ? `${Math.floor(n / 3600)}:${mmss.padStart(5, '0')}` : `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`;
  }

  /** youtubei.js の Text / Author / Duration を既存カードのフィールドに合わせる。 */
  function normalizeWistaItems(videos) {
    if (!Array.isArray(videos)) return [];
    const seen = new Set();
    const items = [];
    for (const video of videos) {
      if (!video || typeof video !== 'object') continue;
      const kind = String(video.type || 'video').toLowerCase();
      const shortKinds = ['short', 'shorts', 'reelitem', 'shortslockupview'];
      if (!['video', 'compactvideo', 'gridvideo', ...shortKinds].includes(kind)) continue;
      // ShortsLockupView は直下に id / title を持たない。検索応答に含まれる
      // videoId と表示用メタデータだけを読み、endpoint 自体を呼ぶことはしない。
      const payload = (video.on_tap_endpoint && video.on_tap_endpoint.payload)
        || (video.inline_player_data && video.inline_player_data.payload) || {};
      const entityId = typeof video.entity_id === 'string' && video.entity_id.startsWith('shorts-shelf-item-')
        ? video.entity_id.slice('shorts-shelf-item-'.length) : '';
      const id = video.id || video.videoId || video.video_id || payload.videoId || entityId;
      if (typeof id !== 'string' || !VIDEO_ID.test(id) || seen.has(id)) continue;
      seen.add(id);
      const overlay = video.overlay_metadata || {};
      const author = video.author || {};
      const avatar = thumbnails(author.thumbnails || video.channelThumbnail);
      let thumb = thumbnails(video.thumbnails || video.thumbnail);
      if (!thumb.length) thumb = thumbnails(payload.thumbnail);
      const isLive = video.is_live === true || video.isLive === true
        || (Array.isArray(video.badges) && video.badges.some((badge) => /LIVE_NOW/.test(String(badge && badge.style))));
      // ホワイトリスト方式。上流に含まれる endpoint / 再生関連URL は結果に持ち込まない。
      items.push({
        id,
        type: 'video',
        title: text(video.title) || text(overlay.primary_text),
        channelTitle: text(author.name) || text(video.channelTitle),
        channelId: text(author.id) || text(video.channelId),
        channelThumbnail: avatar.length ? avatar[0].url : httpUrl(video.channelThumbnail),
        thumbnail: { thumbnails: thumb.length ? thumb : [{ url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 480, height: 360 }] },
        lengthText: isLive ? 'ライブ' : durationText(video.duration || video.lengthText || video.length),
        viewCountText: text(video.view_count) || text(video.viewCountText) || text(video.short_view_count) || text(overlay.secondary_text),
        publishedTimeText: text(video.published) || text(video.publishedTimeText),
        isLive,
        isShort: shortKinds.includes(kind),
      });
      if (items.length >= 60) break;
    }
    return items;
  }

  function searchBases(value) {
    const list = typeof value === 'string' ? value.split(',') : value;
    return [...new Set((Array.isArray(list) ? list : DEFAULT_SEARCH_BASES).map((base) => {
      try {
        const url = new URL(String(base).trim());
        // 管理者指定の HTTP はローカルのモック／セルフホスト検証にも使える。
        if (!/^https?:$/.test(url.protocol) || url.username || url.password) return '';
        return url.origin;
      } catch (_) {
        return '';
      }
    }).filter(Boolean))];
  }

  const emptyResult = (failed = false) => ({ items: [], hasMore: false, nextPage: null, failed });

  class WistaSearch {
    constructor({ fetchImpl = globalThis.fetch, bases, enabled = true, timeout = 2500, deadline = 4500,
      hedgeMs = 250, cooldown = 30000, ttl = 10 * 60 * 1000, max = 300, now = () => Date.now() } = {}) {
      this.fetchImpl = fetchImpl;
      this.enabled = enabled;
      this.timeout = timeout;
      this.deadline = deadline;
      this.hedgeMs = hedgeMs;
      this.cooldown = cooldown;
      this.now = now;
      this.hosts = searchBases(bases).map((base) => ({ base, failures: 0, retryAt: 0 }));
      this.cursor = 0;
      this.cache = new TtlCache({ max, ttl, now });
      this.emptyCache = new TtlCache({ max: 100, ttl: 10000, now });
    }

    /** アプリの page は 0 始まり。Wista へ送る page は 1 始まり。 */
    async search(query, { page = 0 } = {}) {
      const q = typeof query === 'string' ? query.trim() : '';
      if (!this.enabled || !q || !Number.isSafeInteger(page) || page < 0 || page > 100) return emptyResult();
      const key = JSON.stringify([q, page]);
      const empty = this.emptyCache.get(key);
      if (empty) return empty;
      const result = await this.cache.wrap(key, undefined, async () => {
        const out = await this._race(q, page);
        if (out.items.length) return out;
        // 正常な0件だけ短く記憶する。障害を「検索0件」として長期キャッシュしない。
        if (!out.failed) this.emptyCache.set(key, out);
        return null;
      });
      return result || this.emptyCache.get(key) || emptyResult(true);
    }

    async _request(host, query, page, signal) {
      const url = new URL('/api/search', host.base);
      url.searchParams.set('q', query);
      url.searchParams.set('page', String(page + 1));
      const controller = new AbortController();
      let rejectAborted;
      const onAbort = () => {
        const error = new Error('Wista search aborted or timed out');
        error.name = 'AbortError';
        rejectAborted(error);
      };
      const aborted = new Promise((_, reject) => { rejectAborted = reject; });
      controller.signal.addEventListener('abort', onAbort, { once: true });
      const fromParent = () => controller.abort();
      signal.addEventListener('abort', fromParent, { once: true });
      const timer = setTimeout(() => controller.abort(), this.timeout);
      if (signal.aborted) controller.abort();
      try {
        // timeout はヘッダー到着だけでなく JSON 本文の読み取りまで含む。
        const job = (async () => {
          const response = await this.fetchImpl(url.href, {
            method: 'GET', headers: { Accept: 'application/json' },
            signal: controller.signal, redirect: 'error', size: 4 * 1024 * 1024,
          });
          if (!response || !response.ok) throw new Error(`Wista search HTTP ${response && response.status}`);
          const data = await response.json();
          if (!data || data.error || !Array.isArray(data.videos)) throw new Error('Invalid Wista search JSON');
          const items = normalizeWistaItems(data.videos);
          if (data.videos.length && !items.length) throw new Error('Unrecognized Wista video items');
          const next = Number(data.nextPageToken);
          const hasToken = Object.prototype.hasOwnProperty.call(data, 'nextPageToken');
          const hasMore = items.length > 0 && (hasToken
            ? Number.isSafeInteger(next) && next > page + 1 && next <= 101
            : page < 100);
          return { items, hasMore, nextPage: hasMore ? (hasToken ? next - 1 : page + 1) : null, failed: false };
        })();
        return await Promise.race([job, aborted]);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', fromParent);
        controller.signal.removeEventListener('abort', onAbort);
      }
    }

    /** 最初は1台、遅ければ2台まで並走。失敗時は残りへ進み、勝者決定時は敗者を中断。 */
    _race(query, page) {
      const ordered = this.hosts.slice(this.cursor).concat(this.hosts.slice(0, this.cursor));
      this.cursor = (this.cursor + 1) % Math.max(1, this.hosts.length);
      const candidates = ordered.filter((host) => host.retryAt <= this.now());
      if (!candidates.length) return Promise.resolve(emptyResult(true));

      return new Promise((resolve) => {
        const controller = new AbortController();
        let settled = false;
        let active = 0;
        let index = 0;
        let width = 1;
        let empty = null;
        let hedgeTimer;
        let deadlineTimer;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(hedgeTimer);
          clearTimeout(deadlineTimer);
          controller.abort();
          resolve(result);
        };
        const fill = () => {
          while (!settled && active < width && index < candidates.length) {
            const host = candidates[index++];
            active += 1;
            this._request(host, query, page, controller.signal).then((out) => {
              if (settled) return;
              host.failures = 0;
              host.retryAt = 0;
              if (out.items.length) finish(out);
              else empty = out; // 正常な0件は他のホストの成功を妨げない
            }).catch(() => {
              if (settled) return; // レース敗者の中断は障害に数えない
              host.failures += 1;
              host.retryAt = this.now() + Math.min(this.cooldown * 2 ** Math.min(host.failures - 1, 4), 5 * 60 * 1000);
            }).finally(() => {
              active -= 1;
              if (settled) return;
              fill();
              if (!active && index >= candidates.length) finish(empty || emptyResult(true));
            });
          }
        };
        hedgeTimer = setTimeout(() => { width = 2; fill(); }, this.hedgeMs);
        deadlineTimer = setTimeout(() => finish(empty || emptyResult(true)), this.deadline);
        fill();
      });
    }
  }

  /** 検索専用の取得順序。再生・コメント・トレンド等には配線しない。 */

  const FILTER_NOTE = '絞り込みを適用できなかったため、条件なしの検索結果を表示しています。';
  const hasItems = (out) => !!(out && Array.isArray(out.items) && out.items.length);

  /** 空配列・例外が先に返っても、まだ動いている取得元の成功を待つ。 */
  function firstWithItems(jobs) {
    return new Promise((resolve) => {
      let remaining = jobs.length;
      if (!remaining) return resolve(null);
      for (const job of jobs) {
        Promise.resolve(job).catch(() => null).then((out) => {
          remaining -= 1;
          if (hasItems(out)) resolve(out);
          else if (!remaining) resolve(null);
        });
      }
    });
  }

  function mergeItems(base, extra, limit = 60) {
    const items = [];
    const seen = new Set();
    for (const item of [...(base || []), ...(extra || [])]) {
      if (!item || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
      if (items.length >= limit) break;
    }
    return items;
  }

  /** 呼び出し・本文処理の両方を予算で制限し、後から失敗しても unhandled rejection にしない。 */
  async function attempt(fn, timeout) {
    if (timeout <= 0) return null;
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(fn).catch(() => null),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeout); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  function resultOf(out, source, filterApplied = false) {
    if (!hasItems(out)) return null;
    const items = mergeItems(out.items, []);
    return {
      items,
      source,
      filterApplied,
      hasMore: typeof out.hasMore === 'boolean' ? out.hasMore : !!out.continuation,
      nextPage: Number.isSafeInteger(out.nextPage) ? out.nextPage : null,
    };
  }

  class SearchResolver {
    constructor({ primarySearch, wistaSearch, legacySearch, shouldRetry = () => false,
      hedgeMs = 200, primaryTimeout = 3500, retryTimeout = 1200, legacyTimeout = 1500,
      supplementWait = 300, deadline = 6500, ttl = 2 * 60 * 1000, now = () => Date.now() } = {}) {
      this.primarySearch = primarySearch;
      this.wistaSearch = wistaSearch;
      this.legacySearch = legacySearch;
      this.shouldRetry = shouldRetry;
      this.hedgeMs = hedgeMs;
      this.primaryTimeout = primaryTimeout;
      this.retryTimeout = retryTimeout;
      this.legacyTimeout = legacyTimeout;
      this.supplementWait = supplementWait;
      this.deadline = deadline;
      this.now = now;
      this.cache = new TtlCache({ max: 300, ttl, now });
    }

    async search(query, { page = 0, sp = '' } = {}) {
      const key = JSON.stringify([query, page, sp]);
      // 結果と同時リクエストを共有する（障害による0件はキャッシュしない）。
      const out = await this.cache.wrap(key, undefined, async () => {
        const result = await this._search(query, page, sp);
        return hasItems(result) ? result : null;
      });
      return out || { items: [], source: 'none', filterApplied: false, hasMore: false, nextPage: null, page };
    }

    async _search(query, page, sp) {
      const started = this.now();
      const budget = (max) => Math.max(0, Math.min(max, this.deadline - (this.now() - started)));
      const primary = (params, timeout) => attempt(
        () => this.primarySearch(query, { page, sp: params || undefined, timeout }), timeout
      ).then((out) => resultOf(out, 'innertube', !!params));

      let remoteStarted = false;
      let resolveRemote;
      const remote = new Promise((resolve) => { resolveRemote = resolve; });
      let hedgeTimer;
      const startRemote = () => {
        clearTimeout(hedgeTimer);
        if (remoteStarted) return;
        remoteStarted = true;
        attempt(() => this.wistaSearch(query, { page }), budget(this.deadline))
          .then((out) => resolveRemote(resultOf(out, 'wista')));
      };

      // InnerTube が即答すれば追加の外向き通信は不要。遅い／失敗なら Wista も使う。
      const fast = primary(sp, budget(this.primaryTimeout));
      hedgeTimer = setTimeout(startRemote, this.hedgeMs);
      fast.then((out) => { if (!hasItems(out)) startRemote(); });
      try {
        // 絞り込み時は対応する InnerTube を優先する。無条件の Wista で条件を偽装しない。
        let result = sp ? await fast : await firstWithItems([fast, remote]);
        let retried = false;
        if (!result && sp) {
          startRemote();
          retried = true;
          result = await firstWithItems([remote, primary('', budget(this.retryTimeout))]);
        }

        if (!result && !retried && this.shouldRetry()) {
          // YouTube本体に拒否されていない「通信経路の不通」のときだけ一度再挑戦。
          result = await primary(sp, budget(this.retryTimeout));
          if (result) result.source = 'innertube-retry';
        }

        // 少数でも得られた結果を長く待たせない。同じキーワードの Wista のみ短く待って補充。
        // フィルター付きの結果には、条件なしの項目を混ぜない。
        const MIN_ITEMS = 8;
        if (result && result.source === 'innertube' && !sp && result.items.length < MIN_ITEMS) {
          startRemote();
          const extra = await attempt(() => remote, budget(this.supplementWait));
          if (hasItems(extra)) {
            const items = mergeItems(result.items, extra.items);
            if (items.length > result.items.length) {
              result = { ...result, items, source: 'mixed', hasMore: result.hasMore || extra.hasMore,
                nextPage: result.nextPage || extra.nextPage };
            }
          }
        }

        if (!result && page === 0 && this.legacySearch) {
          // GetListByKeyword の第4引数は page ではなく options。ページ2以降で
          // これを使うと先頭を繰り返すため、従来経路は初回だけの最終保険にする。
          const items = await attempt(() => this.legacySearch(query, 20, 0), budget(this.legacyTimeout));
          result = resultOf({ items, hasMore: false }, 'legacy');
        }

        if (!result) return null;
        if (sp && !result.filterApplied) result.filterNote = FILTER_NOTE;
        const nextPage = result.nextPage > page ? result.nextPage : page + 1;
        return { ...result, page, nextPage: result.hasMore && page < 100 ? nextPage : null,
          hasMore: result.hasMore && page < 100 };
      } finally {
        clearTimeout(hedgeTimer);
      }
    }
  }
  return { WistaSearch, SearchResolver };
})();
/* SEARCH_ONLY_END */

// Wista の5台は検索専用。ストリーム提供元の apiListCache には加えない。
const wistaSearch = new WistaSearch({
  fetchImpl: fetch,
  enabled: process.env.WISTA_SEARCH !== "0",
  bases: process.env.WISTA_SEARCH_URLS || undefined,
  timeout: Math.min(10000, Math.max(300, Number(process.env.WISTA_SEARCH_TIMEOUT) || 2500)),
});
const searchResolver = new SearchResolver({
  primarySearch: (query, { page, sp, timeout }) => fastMeta(
    "search",
    () => ytMeta.search(query, { page, sp }),
    () => null,
    { timeout }
  ),
  wistaSearch: (query, options) => wistaSearch.search(query, options),
  legacySearch: (query, limit, page) => legacySearch(query, limit, page),
  shouldRetry: () => YT_META_ENABLED && ytMeta && !ytMeta.isBlocked && ytMeta.state().transportFailures > 0,
});

// 動的レスポンス（HTML/JSON）は Service Worker にもブラウザにもキャッシュさせない。
// キャッシュされると「動画ページに遷移できない / 古いストリームURLで再生できない」不具合になる。
// ただしプロキシのフロントエンドは静的アセットなので、従来どおりキャッシュさせる。
const STATIC_PREFIX = /^\/(?:proxy|uv|prxy)(?:\/|$)/;
app.use((req, res, next) => {
  if (!STATIC_PREFIX.test(req.path)) {
    res.setHeader('Cache-Control', 'no-store, must-revalidate');
    res.setHeader('Vary', 'Cookie');
  }
  next();
});

const cacheSweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [videoId, cachedItem] of videoCache.entries()) {
        if (cachedItem.expiry < now) {
            videoCache.delete(videoId);
        }
    }
    streamResolver.sweep();
}, 300000);
// 他のタイマーと同じく、プロセス終了を引きずらないよう unref する。
if (typeof cacheSweepTimer.unref === 'function') cacheSweepTimer.unref();

// ミドルウェア: 人間確認
// /video/* と /api/* は対象外。ここをガードすると動画ページ遷移が認証画面で詰むため。
app.use(async (req, res, next) => {
  if (req.path === "/") {
    if (!req.cookies || req.cookies.humanVerified !== "true") {
      const pages = [
        'https://raw.githubusercontent.com/woolisbest-honke/min-wlyt-plus/refs/heads/main/assist/memo/min-tube-pro-main-loading.txt',
        'https://github.com/woolisbest-honke/min-wlyt-plus/blob/main/assist/memo/min-tube-pro-sub-roading-like-command-loader-local.txt',
        'https://raw.githubusercontent.com/woolisbest-honke/min-wlyt-plus/refs/heads/main/assist/memo/google.txt',
        'https://raw.githubusercontent.com/woolisbest-honke/min-wlyt-plus/refs/heads/main/assist/memo/history.html.txt',
        'https://raw.githubusercontent.com/woolisbest-honke/min-wlyt-plus/refs/heads/main/assist/memo/gisou/chapcha.html',
        'https://raw.githubusercontent.com/woolisbest-honke/min-wlyt-plus/refs/heads/main/assist/memo/gisou/easy.html',
        'https://raw.githubusercontent.com/woolisbest-honke/min-wlyt-plus/refs/heads/main/gizo/Login.html',
        'https://github.com/woolisbest-honke/min-wlyt-plus/raw/refs/heads/main/gizo/TU.html',
        'https://github.com/woolisbest-honke/min-wlyt-plus/raw/refs/heads/main/gizo/classroom.html',
        'https://github.com/woolisbest-honke/min-wlyt-plus/raw/refs/heads/main/gizo/kensaku.html',
        'https://github.com/woolisbest-honke/min-wlyt-plus/raw/refs/heads/main/gizo/wikipedia.html'
      ];
      const randomPage = pages[Math.floor(Math.random() * pages.length)];
      try {
        // 上流が遅い・応答しないときでもトップページが固まらないよう上限を付ける。
        const response = await fetchWithTimeout(randomPage, {}, 5000);
        if (!response.ok) throw new Error(`human check HTTP ${response.status}`);
        const htmlContent = await response.text();
        return res.render("robots", { content: htmlContent });
      } catch (err) {
        return res.render("robots", { content: "<p>Verification Required</p>" });
      }
    }
  }
  next();
});

// --- API ENDPOINTS ---

const serveHome = (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "home.html"));
};

app.get("/", serveHome);
// 検索時は /search?q=...&sort=... をURLに入れる（絞り込みを残すため）。
// 再読み込みやリンク共有で開かれても 404 にならないように、同じページを返す。
// 条件の読み戻しは home.html の filtersFromUrl() がやる。
app.get("/search", serveHome);

app.get("/api/trending", async (req, res) => {
  const page = parseInt(req.query.page) || 0;
  try {
    // 高速経路: browse 1往復（キャッシュ済みなら0往復）
    const fast = await fastMeta(
      "trending",
      async () => {
        const out = await ytMeta.trending({ page });
        return out && out.items && out.items.length ? { items: shuffle(out.items) } : null;
      },
      () => null
    );
    if (fast && fast.items && fast.items.length) return res.json(fast);

    const trendingSeeds = [
      "人気急上昇", "最新 ニュース", "Music Video Official", 
      "ゲーム実況 人気", "話題の動画", "トレンド", 
      "Breaking News Japan", "Top Hits", "いま話題"
    ];

    const seed1 = trendingSeeds[(page * 2) % trendingSeeds.length];
    const seed2 = trendingSeeds[(page * 2 + 1) % trendingSeeds.length];

    // ブロック環境では従来経路は毎回ハングして終わるので、使えないときは呼ばない
    const [legacy1, legacy2] = await Promise.all([
      legacySearch(seed1, 25),
      legacySearch(seed2, 25),
    ]);
    // 従来経路のitemは home.html が見るフィールド名を持っていないので揃える
    const normalized = [...legacy1, ...legacy2];

    // youtube-search-api は viewCountText を返さないので、
    // それを条件にすると1件も残らない（＝ホームが常に空になる）。id の重複排除だけにする。
    const combined = normalized;
    const finalItems = [];
    const seenIdsServer = new Set();

    for (const item of combined) {
      if (!item || !item.id) continue;
      if (item.type !== 'video') continue;
      if (seenIdsServer.has(item.id)) continue;
      seenIdsServer.add(item.id);
      finalItems.push(item);
    }

    const result = finalItems.sort(() => 0.5 - Math.random());
    res.json({ items: result });
    
  } catch (err) {
    console.error("Trending API Error:", err);
    res.json({ items: [] });
  }
});


app.get("/api/search", async (req, res) => {
  const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
  if (!query) return res.status(400).json({ error: "Query required", items: [] });
  if (query.length > 200) return res.status(400).json({ error: "Query too long (max 200 characters)", items: [] });
  const rawPage = req.query.page === undefined ? "0" : req.query.page;
  if (typeof rawPage !== "string" || !/^\d{1,3}$/.test(rawPage) || Number(rawPage) > 100) {
    return res.status(400).json({ error: "page must be an integer between 0 and 100", items: [] });
  }
  const page = Number(rawPage);
  const filters = filtersFromQuery(req.query);
  const sp = buildSearchParams(filters);
  try {
    // InnerTube / Wista（検索専用）/ 従来の検索を追加方式で併用する。
    const out = await searchResolver.search(query, { page, sp });
    rememberAvatars(out.items);
    fillAvatars(out.items);
    return res.json({ ...out, filters });
  } catch (err) {
    // 取得元が全滅しても 500 の HTML を返さない。
    console.error("Search API Error:", err && err.message);
    return res.json({ items: [], filters, filterApplied: false, source: "error", page, hasMore: false, nextPage: null });
  }
});


app.get("/api/recommendations", async (req, res) => {
  const { title, channel, id } = req.query;
  try {
    // 高速経路: next 1往復で「この動画の関連動画」をそのまま取る。
    // 従来は yts に3往復（トピック/チャンネル/関連）していた。
    if (id) {
      const fast = await fastMeta(
        "recommendations",
        async () => {
          const meta = await ytMeta.videoMeta(String(id));
          const items = (meta.related || []).filter((it) => it && it.id && it.id !== id);
          return items.length ? { items: shuffle(items) } : null;
        },
        () => null
      );
      if (fast && fast.items && fast.items.length) return res.json(fast);
    }

    const cleanKwd = String(title || '')
      .replace(/[【】「」()!！?？\[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const words = cleanKwd.split(' ').filter(w => w.length >= 2);
    const mainTopic = words.length > 0 ? words.slice(0, 2).join(' ') : cleanKwd;

    // ブロック環境では従来経路は毎回ハングして終わるので、使えないときは呼ばない
    const [topicRes, channelRes, relatedRes] = await Promise.all([
      legacySearch(`${mainTopic}`, 12),
      legacySearch(`${channel}`, 8),
      legacySearch(`${mainTopic} 関連`, 8)
    ]);

    const rawList = [...topicRes, ...channelRes, ...relatedRes];

    const seenIds = new Set([id]); 
    const seenNormalizedTitles = new Set();
    const finalItems = [];

    for (const item of rawList) {
      if (!item.id || item.type !== 'video') continue;
      if (seenIds.has(item.id)) continue;
      // タイトルが無い項目で .toLowerCase() が落ちて関連動画が全滅しないようにする。
      const itemTitle = String(item.title || '');
      if (!itemTitle) continue;

      // タイトルの正規化による「重複内容」の排除
      const normalized = itemTitle.toLowerCase()
        .replace(/\s+/g, '')
        .replace(/official|lyrics|mv|musicvideo|video|公式|実況|解説/g, '');

      const titleSig = normalized.substring(0, 12);
      if (seenNormalizedTitles.has(titleSig)) continue;

      seenIds.add(item.id);
      seenNormalizedTitles.add(titleSig);
      finalItems.push(item);

      if (finalItems.length >= 24) break; 
    }

    const result = finalItems.sort(() => 0.5 - Math.random());
    res.json({ items: result });
  } catch (err) {
    console.error("Rec Engine Error:", err);
    res.json({ items: [] });
  }
});

const escapeAttr = (value) =>
  String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const escapeHtml = (value) =>
  String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// HTML 中の <script> に文字列を埋め込むためのヘルパー。
// JSON.stringify だけでは < が残り、</script> でタグが壊れてしまう。
const jsString = (value) =>
  JSON.stringify(value == null ? "" : String(value))
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

const videoHtml = (url, videoId, audioUrl = "") =>
  `<video id="mainPlayer" controls autoplay playsinline preload="auto"${audioUrl ? ` data-audio-src="${escapeAttr(audioUrl)}"` : ""} poster="https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg" style="width:100%; height:100%; position:relative; z-index:10; background:#000;"><source src="${escapeAttr(url)}" type="video/mp4"></video>`;

const iframeHtml = (url) =>
  `<iframe id="mainIframe" src="${escapeAttr(url)}" frameborder="0" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen style="width:100%; height:100%; position:relative; z-index:10;"></iframe>`;

const isEmbedUrl = (url) => typeof url === "string" && url.includes("embed");
const isDirectStreamUrl = (url) =>
  typeof url === "string" && url.trim() !== "" && url !== "youtube-nocookie" && !isEmbedUrl(url);

// 動画サーバーごとの URL 生成は lib/playback-modes.js に集約した。
// 古い resolveModeUrl は削除し、/api/playback/* と各互換ルートが共通実装を呼ぶ。

/**
 * プレイヤー HTML をサーバー側で組み立てる（旧・最速バージョンの復元）。
 * クライアントの window.onload と追加 fetch を待たず、
 * HTML の解析中にストリームのバッファリングが始まる。
 */
/**
 * 初期再生は常に解決済みのストリームURLを <video src> で再生する。
 * 保存済みの playbackMode はメニューを選んだ後の切り替えにだけ使い、
 * ページを開いた瞬間の埋め込みフォールバックは行わない。
 * 直接再生できないURL（embed / youtube-nocookie）はプレイヤーを出さない。
 */
function buildPlayerHtml({ videoId, videoData }) {
  const rawUrl = (videoData && videoData.stream_url) || "";
  if (!isDirectStreamUrl(rawUrl)) {
    // 全取得元が失敗しても、埋め込み系サーバーへ即座に切り替えられる導線を残す
    // （wkt-Plus のエラー画面がサーバー一覧を出すのと同じ考え方）。
    const safeId = encodeURIComponent(videoId);
    const fallbackButtons = [
      ['Youtube-Pro', `/api/playback/youtube-pro/${safeId}`],
      ['YoutubeEdu-Kahoot', `/api/playback/youtubeedu-kahoot/${safeId}`],
      ['YoutubeEdu-Scratch', `/api/playback/youtubeedu-scratch/${safeId}`],
      ['Youtube-nocookie', `/api/playback/youtube-nocookie/${safeId}`],
      ['Elixir-Network', `/api/playback/elixir-network/${safeId}`],
    ].map(([label, path]) =>
      `<button type="button" onclick="event.stopPropagation();changeServer('${label}', '${path}', event)" style="background:#272727;color:#fff;border:1px solid #444;border-radius:18px;padding:8px 14px;cursor:pointer;font-size:13px;">${label} で再生</button>`
    ).join('');
    return {
      mode: "googlevideo",
      html: `<div id="mainPlayer" style="width:100%;height:100%;display:flex;flex-direction:column;gap:12px;align-items:center;justify-content:center;background:#000;color:#aaa;position:relative;z-index:10;text-align:center;padding:16px;">直接再生できるストリームURLが見つかりませんでした<div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;">${fallbackButtons}</div></div>`,
    };
  }
  const audioUrl = videoData && videoData.separateAudio ? videoData.audioUrl || "" : "";
  return { mode: "googlevideo", html: videoHtml(rawUrl, videoId, audioUrl) };
}

app.get("/video/:id", async (req, res, next) => {
const videoId = req.params.id;
let upstream = null;
try {
let videoData = null;
// コメントはプレイヤー表示のクリティカルパスから外し、ページ表示後に必要なタイミングで取得する。

// x-forwarded-proto はプロキシを挟むと "https,http" のようにカンマ区切りで来る。
// 先頭の値だけを使う（playbackBaseUrl と同じ扱い）。
const protocol = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim() || 'http';
const host = req.headers.host;
const baseUrl = `${protocol}://${host}`;
upstream = abortOnResponseClose(res);

// --- ストリーム取得（高速化版） ---
// 動画本体が再生可能になった時点で HTML を返す。コメントは /api/comments から後読みし、
// 上流のコメントAPIが遅いときもプレイヤー表示を待たせない。
// localHandlers: 自分自身の /rapid 等へ HTTP で往復せず、同一プロセスで取得する。
const resolved = await streamResolver.resolve(videoId, {
  apiList: await resolveApiList(),
  baseUrl,
  localHandlers: streamLocalHandlers,
  signal: upstream.signal,
});

if (resolved) {
  videoData = resolved.data;
  if (process.env.NODE_ENV !== 'test') {
    console.log(`[stream] ${videoId} <- ${resolved.provider} (${resolved.ms}ms, cached=${resolved.cached})`);
  }
}

// 直接再生できないURL（embed / youtube-nocookie プレースホルダ）は初期描画の対象から外す。
// メニューで明示的に googlevideo を選んだ時だけ既存の iframe フォールバックを使えるように、
// 値自体は sentinel のまま残す（isDirectStreamUrl が false を返すので初期描画には出ない）。
if (!videoData || !isDirectStreamUrl(videoData.stream_url)) {
  videoData = {
    ...(videoData || {}),
    videoTitle: videoData?.videoTitle || "再生できない動画",
    channelName: videoData?.channelName || "",
    stream_url: "youtube-nocookie",
  };
}

// 上流がタイトルを返さない場合でもページ描画を壊さない
videoData.videoTitle = videoData.videoTitle || "";
videoData.channelName = videoData.channelName || "";

// HTML/JS に埋め込む用。動画IDはURL由来なので必ずエンコードしてから使う。
const safeId = encodeURIComponent(videoId);

let isShortForm = String(videoData.videoTitle).includes('#');

if (isShortForm) {
    try {
        // 自己HTTP(/short-check)を叩かず、プロキシ付きで直接判定する。
        const shortCheckData = await resolveShortStatus(videoId, upstream.signal);
        isShortForm = shortCheckData.isShort === true;
    } catch (e) {
        console.warn('ショート判定失敗:', e && e.message);
        isShortForm = false;
    }
}

    if (isShortForm) {
const shortsHtml = `
<!DOCTYPE html>
<html lang="ja">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>${escapeHtml(videoData.videoTitle)}</title>
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.0.0/css/all.min.css">
    <style>
        body, html { margin: 0; padding: 0; width: 100%; height: 100%; background: #000; color: #fff; font-family: "Roboto", sans-serif; overflow: hidden; }
        .shorts-wrapper { position: relative; width: 100%; height: 100%; display: flex; justify-content: center; align-items: center; background: #000; }
        .video-container { position: relative; height: 94vh; aspect-ratio: 9/16; background: #000; border-radius: 12px; overflow: hidden; box-shadow: 0 0 20px rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; z-index: 10; }
        @media (max-width: 600px) { .video-container { height: 100%; width: 100%; border-radius: 0; } }
        /* 動画を常に最前面へ */
        video, iframe { width: 100%; height: 100%; object-fit: cover; border: none; position: relative; z-index: 11; visibility: hidden; }
        .progress-container { position: absolute; bottom: 0; left: 0; width: 100%; height: 2px; background: rgba(255,255,255,0.2); z-index: 25; }
        .progress-bar { height: 100%; background: #ff0000; width: 0%; transition: width 0.1s linear; }
        .bottom-overlay { position: absolute; bottom: 0; left: 0; width: 100%; padding: 100px 16px 24px; background: linear-gradient(transparent, rgba(0,0,0,0.8)); z-index: 20; pointer-events: none; }
        .bottom-overlay * { pointer-events: auto; }
        .channel-info { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; }
        .channel-info img { width: 32px; height: 32px; border-radius: 50%; }
        .channel-name { font-weight: 500; font-size: 15px; }
        .subscribe-btn { background: #fff; color: #000; border: none; padding: 6px 12px; border-radius: 18px; font-size: 12px; font-weight: bold; cursor: pointer; margin-left: 8px; }
        .video-title { font-size: 14px; line-height: 1.4; margin-bottom: 8px; font-weight: 400; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
        .side-bar { position: absolute; right: 8px; bottom: 80px; display: flex; flex-direction: column; gap: 16px; align-items: center; z-index: 30; }
        .action-btn { display: flex; flex-direction: column; align-items: center; cursor: pointer; }
        .btn-icon { width: 44px; height: 44px; background: rgba(255,255,255,0.12); border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 20px; transition: 0.2s; margin-bottom: 4px; }
        .btn-icon:active { transform: scale(0.9); background: rgba(255,255,255,0.25); }
        .action-btn span { font-size: 11px; text-shadow: 0 1px 2px rgba(0,0,0,0.8); font-weight: 400; }
        .swipe-hint { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); background: rgba(0,0,0,0.6); padding: 12px 20px; border-radius: 30px; display: flex; align-items: center; gap: 10px; z-index: 50; opacity: 0; pointer-events: none; transition: opacity 0.5s; border: 1px solid rgba(255,255,255,0.2); }
        .swipe-hint.show { opacity: 1; animation: bounce 2s infinite; }
        @keyframes bounce { 0%, 100% { transform: translate(-50%, -50%); } 50% { transform: translate(-50%, -60%); } }
        .comments-panel { position: absolute; bottom: 0; left: 0; width: 100%; height: 70%; background: #181818; border-radius: 16px 16px 0 0; z-index: 40; transform: translateY(100%); transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1); display: flex; flex-direction: column; }
        .comments-panel.open { transform: translateY(0); }
        .comments-header { padding: 16px; border-bottom: 1px solid #333; display: flex; justify-content: space-between; align-items: center; }
        .comments-body { flex: 1; overflow-y: auto; padding: 16px; }
        .comment-item { display: flex; gap: 12px; margin-bottom: 18px; }
        .comment-avatar { width: 32px; height: 32px; border-radius: 50%; }
        .top-nav { position: absolute; top: 16px; left: 16px; z-index: 35; display: flex; align-items: center; color: white; text-decoration: none; }
        .top-nav i { font-size: 20px; filter: drop-shadow(0 0 4px rgba(0,0,0,0.5)); }
        .loading-screen { position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: #000; z-index: 100; display: flex; align-items: center; justify-content: center; opacity: 1; transition: 0.3s; }
        .loading-screen.fade { opacity: 0; pointer-events: none; }
    </style>
</head>
<body>
    <div id="loader" class="loading-screen"><i class="fas fa-circle-notch fa-spin fa-2x"></i></div>
    <div class="shorts-wrapper">
        <div class="video-container">
            <a href="/" class="top-nav"><i class="fas fa-arrow-left"></i></a>
            <div id="swipeHint" class="swipe-hint"><i class="fas fa-hand-pointer"></i><span>下にスワイプして次の動画へ移動</span></div>
            
            ${isDirectStreamUrl(videoData.stream_url)
                ? `<video id="videoPlayer" data-src="${escapeAttr(videoData.stream_url)}"${videoData.separateAudio && videoData.audioUrl ? ` data-audio-src="${escapeAttr(videoData.audioUrl)}"` : ""} loop playsinline></video>`
                : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#aaa;">直接再生できるストリームURLが見つかりませんでした</div>`}


            <div class="progress-container"><div id="progressBar" class="progress-bar"></div></div>
            <div class="side-bar">
                <div class="action-btn"><div class="btn-icon"><i class="fas fa-thumbs-up"></i></div><span>${videoData.likeCount || '評価'}</span></div>
                <div class="action-btn"><div class="btn-icon"><i class="fas fa-thumbs-down"></i></div><span>低評価</span></div>
                <div class="action-btn" onclick="toggleComments()"><div class="btn-icon"><i class="fas fa-comment-dots"></i></div><span id="commentCount">…</span></div>
                <div class="action-btn"><div class="btn-icon"><i class="fas fa-share"></i></div><span>共有</span></div>
                <div class="action-btn"><div class="btn-icon" style="background:none;"><img src="${videoData.channelImage || `/api/avatar?name=${encodeURIComponent(videoData.channelName||'C')}`}" style="width:30px; height:30px; border-radius:4px; border:2px solid #fff;" onerror="this.remove()"></div></div>
            </div>
            <div class="bottom-overlay">
                <div class="channel-info"><img src="${videoData.channelImage || `/api/avatar?name=${encodeURIComponent(videoData.channelName||'C')}`}" onerror="this.remove()"><a href="/channel/${encodeURIComponent(videoData.channelName)}" style="text-decoration:none;color:inherit;"><span class="channel-name">@${escapeHtml(videoData.channelName)}</span></a><button id="shortSubBtn" class="subscribe-btn" onclick="toggleShortSub()">登録</button></div>
                <div class="video-title">${escapeHtml(videoData.videoTitle)}</div>
            </div>
            <div id="commentsPanel" class="comments-panel">
                <div class="comments-header"><h3 style="margin:0; font-size:16px;">コメント</h3><i class="fas fa-times" style="cursor:pointer;" onclick="toggleComments()"></i></div>
                <div class="comments-body" id="commentsBody" data-comments-list>
                    <p style="text-align:center; color:#888;">コメントを読み込み中…</p>
                </div>
            </div>
        </div>
    </div>
    <script>
        let startY = 0;
        const loader = document.getElementById('loader');
        const commentsPanel = document.getElementById('commentsPanel');
        const commentsBody = document.getElementById('commentsBody');
        const commentCountEl = document.getElementById('commentCount');
        const swipeHint = document.getElementById('swipeHint');
        const progressBar = document.getElementById('progressBar');
        const commentsEndpoint = ${jsString(`/api/comments/${safeId}`)};
        let commentsLoadPromise = null;

        function renderComments(data) {
            const comments = Array.isArray(data && data.comments) ? data.comments : [];
            const count = Number(data && data.commentCount) || 0;
            commentCountEl.textContent = count > 0 ? count.toLocaleString() : '0';
            commentsBody.replaceChildren();

            if (!comments.length) {
                const empty = document.createElement('p');
                empty.style.cssText = 'text-align:center;color:#888;';
                empty.textContent = 'コメントはありません';
                commentsBody.appendChild(empty);
                return;
            }

            const fragment = document.createDocumentFragment();
            comments.slice(0, 50).forEach((comment) => {
                const row = document.createElement('div');
                row.className = 'comment-item';
                const avatar = document.createElement('img');
                avatar.className = 'comment-avatar';
                avatar.alt = '';
                avatar.loading = 'lazy';
                const avatarUrl = comment && comment.authorThumbnails && comment.authorThumbnails[0]
                    ? comment.authorThumbnails[0].url : '';
                if (/^https?:\\/\\//i.test(String(avatarUrl || ''))) avatar.src = avatarUrl;
                else avatar.hidden = true;

                const body = document.createElement('div');
                const author = document.createElement('div');
                author.style.cssText = 'font-size:12px;color:#aaa;font-weight:bold;';
                author.textContent = String((comment && comment.author) || '');
                const text = document.createElement('div');
                text.style.cssText = 'font-size:14px;margin-top:2px;';
                text.textContent = String((comment && comment.content) || '');
                body.append(author, text);
                row.append(avatar, body);
                fragment.appendChild(row);
            });
            commentsBody.appendChild(fragment);
        }

        function loadComments() {
            if (commentsLoadPromise) return commentsLoadPromise;
            commentsLoadPromise = fetch(commentsEndpoint, { headers: { Accept: 'application/json' } })
                .then((response) => {
                    if (!response.ok) throw new Error('comments request failed');
                    return response.json();
                })
                .then(renderComments)
                .catch(() => {
                    const message = document.createElement('p');
                    message.style.cssText = 'text-align:center;color:#888;';
                    message.textContent = 'コメントを読み込めませんでした';
                    commentsBody.replaceChildren(message);
                    commentsLoadPromise = null;
                });
            return commentsLoadPromise;
        }

        // Invidious の adaptiveFormats は映像と音声が別URLなので、ショートでも同期再生する。
        function attachShortsAudio(video) {
            const audioSrc = video && video.dataset ? video.dataset.audioSrc : '';
            if (!audioSrc || !window.Audio) return;
            const audio = new Audio(audioSrc);
            audio.preload = 'auto';
            let syncing = false;
            const sync = () => {
                if (syncing) return;
                syncing = true;
                try {
                    audio.muted = video.muted;
                    audio.volume = video.volume;
                    if (video.readyState > 0 && Math.abs(audio.currentTime - video.currentTime) > 0.35) {
                        audio.currentTime = video.currentTime;
                    }
                    if (!video.paused && audio.paused) audio.play().catch(() => {});
                    if (video.paused && !audio.paused) audio.pause();
                } catch (e) {} finally { syncing = false; }
            };
            video.addEventListener('play', sync);
            video.addEventListener('playing', sync);
            video.addEventListener('pause', sync);
            video.addEventListener('seeked', sync);
            video.addEventListener('timeupdate', sync);
            video.addEventListener('volumechange', sync);
            video.addEventListener('ended', () => audio.pause());
            sync();
        }

        // window.onload ではなく DOMContentLoaded（画像完了を待たない分だけ早く再生が始まる）
        // ショートも保存済み playbackMode には依存せず、解決済みの direct stream URL だけを再生する。
        document.addEventListener('DOMContentLoaded', () => {
            const videoEl = document.getElementById('videoPlayer');
            if (videoEl && videoEl.dataset.src) {
                videoEl.src = videoEl.dataset.src;
                videoEl.style.visibility = 'visible';
                videoEl.play().catch(() => {});
                videoEl.ontimeupdate = () => { const p = (videoEl.currentTime / videoEl.duration) * 100; progressBar.style.width = p + '%'; };
                attachShortsAudio(videoEl);
            }
            loader.classList.add('fade');
            swipeHint.classList.add('show');
            setTimeout(() => { swipeHint.classList.remove('show'); }, 300);
        });

        function toggleComments() {
            const isOpen = commentsPanel.classList.toggle('open');
            if (isOpen) loadComments();
        }
        // チャンネル登録機能（ショート）
        const SHORT_CHANNEL = ${jsString(videoData.channelName || '')};
        const SHORT_SUB_KEY = 'subscribed_' + SHORT_CHANNEL;
        const shortSubBtn = document.getElementById('shortSubBtn');
        function updateShortSubBtn() {
          const isSub = localStorage.getItem(SHORT_SUB_KEY) === 'true';
          shortSubBtn.textContent = isSub ? '登録済み' : '登録';
          shortSubBtn.style.background = isSub ? 'rgba(255,255,255,0.3)' : '#fff';
          shortSubBtn.style.color = isSub ? '#fff' : '#000';
        }
        function toggleShortSub() {
          const isSub = localStorage.getItem(SHORT_SUB_KEY) === 'true';
          if (isSub) localStorage.removeItem(SHORT_SUB_KEY);
          else localStorage.setItem(SHORT_SUB_KEY, 'true');
          updateShortSubBtn();
        }
        updateShortSubBtn();
        async function loadNextShort() {
            if (commentsPanel.classList.contains('open')) return;
            loader.classList.remove('fade');
            try {
                const params = new URLSearchParams({ title: ${jsString(videoData.videoTitle)}, channel: ${jsString(videoData.channelName)}, id: ${jsString(videoId)} });
                const res = await fetch(\`/api/recommendations?\${params.toString()}\`);
                const data = await res.json();
                const nextShort = data.items.find(item => String(item.title || '').includes('#')) || data.items[0];
                if (nextShort) { window.location.href = '/video/' + nextShort.id; } else { window.location.href = '/'; }
            } catch (e) { window.location.href = '/'; }
        }
        window.addEventListener('touchstart', e => startY = e.touches[0].pageY);
        window.addEventListener('touchend', e => { const endY = e.changedTouches[0].pageY; if (startY - endY > 100) loadNextShort(); });
        window.addEventListener('wheel', e => { if (e.deltaY > 50) loadNextShort(); }, { passive: true });
        document.addEventListener('click', (e) => { if (commentsPanel.classList.contains('open') && !commentsPanel.contains(e.target) && !e.target.closest('.action-btn')) { toggleComments(); } });
    </script>
</body>
</html>`;
      upstream.cleanup();
      return res.send(shortsHtml);
    }

    // --- STANDARD VIDEO MODE HTML ---
    // プレイヤーはサーバー側で直接書き込む（window.onload と追加fetchを待たない = 最速起動）
// 初期描画は保存済みモードに依存させず、常に direct stream URL で再生する。
const playerState = buildPlayerHtml({ videoId, videoData });
const playerHtml = playerState.html;
const renderedMode = playerState.mode;

    const html = `
<!DOCTYPE html>
<html lang="ja">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escapeHtml(videoData.videoTitle)} - YouTube Pro</title>
    <link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.0.0/css/all.min.css">
    <style>
        :root { --bg-main: #0f0f0f; --bg-secondary: #272727; --bg-hover: #3f3f3f; --text-main: #f1f1f1; --text-sub: #aaaaaa; --yt-red: #ff0000; }
        body { margin: 0; padding: 0; background: var(--bg-main); color: var(--text-main); font-family: "Roboto", "Arial", sans-serif; overflow-x: hidden; }
        .navbar { position: fixed; top: 0; width: 100%; height: 56px; background: var(--bg-main); display: flex; align-items: center; justify-content: space-between; padding: 0 16px; box-sizing: border-box; z-index: 1000; border-bottom: 1px solid #222; }
        .nav-left { display: flex; align-items: center; gap: 16px; }
        .logo { display: flex; align-items: center; color: white; text-decoration: none; font-weight: bold; font-size: 18px; }
        .logo i { color: var(--yt-red); font-size: 24px; margin-right: 4px; }
        .nav-center { flex: 0 1 600px; display: flex; position: relative; }
        .search-bar { display: flex; width: 100%; background: #121212; border: 1px solid #303030; border-radius: 40px 0 0 40px; padding: 0 16px; }
        .search-bar input { width: 100%; background: transparent; border: none; color: white; height: 38px; font-size: 16px; outline: none; }
        .search-btn { background: #222; border: 1px solid #303030; border-left: none; border-radius: 0 40px 40px 0; width: 64px; height: 40px; color: white; cursor: pointer; }
        .autocomplete-dropdown { position: absolute; top: calc(100% + 4px); left: 0; width: calc(100% - 64px); background: #212121; border-radius: 12px; box-shadow: 0 4px 6px rgba(0,0,0,0.3); z-index: 2000; overflow: hidden; display: none; padding: 12px 0; border: 1px solid #303030; }
        .autocomplete-item { padding: 8px 16px; display: flex; align-items: center; gap: 12px; cursor: pointer; color: white; font-size: 16px; }
        .autocomplete-item:hover { background: #3f3f3f; }
        .autocomplete-item i { color: #aaa; font-size: 14px; }
        .container { margin-top: 56px; display: flex; justify-content: center; padding: 24px; gap: 24px; max-width: 1700px; margin-left: auto; margin-right: auto; }
        .main-content { flex: 1; min-width: 0; position: relative; }
        .sidebar { width: 400px; flex-shrink: 0; }
        .player-container { width: 100%; aspect-ratio: 16 / 9; background: black; border-radius: 12px; overflow: hidden; position: relative; z-index: 100; box-shadow: 0 4px 30px rgba(0,0,0,0.7); }
        .video-title { font-size: 20px; font-weight: bold; margin: 12px 0; line-height: 28px; }
        .owner-row { display: flex; align-items: center; justify-content: space-between; margin-bottom: 16px; }
        .owner-info { display: flex; align-items: center; gap: 12px; }
        .owner-info img { width: 40px; height: 40px; border-radius: 50%; object-fit: cover; }
        .channel-name { font-weight: bold; font-size: 16px; }
        .btn-sub { background: white; color: black; border: none; padding: 0 16px; height: 36px; border-radius: 18px; font-weight: bold; cursor: pointer; }
        .action-btn { background: var(--bg-secondary); border: none; color: white; padding: 0 16px; height: 36px; border-radius: 18px; cursor: pointer; font-size: 14px; }
        .description-box { background: var(--bg-secondary); border-radius: 12px; padding: 12px; font-size: 14px; margin-bottom: 24px; cursor: pointer; transition: background 0.2s; }
        .description-box:hover { background: var(--bg-hover); }
        .description-content { max-height: 60px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; margin-top: 8px; line-height: 1.5; }
        .description-box.expanded .description-content { max-height: none; -webkit-line-clamp: unset; display: block; }
        .description-show-more { font-weight: bold; margin-top: 8px; font-size: 14px; }
        .comment-item { display: flex; gap: 16px; margin-bottom: 20px; }
        .comment-avatar { width: 40px; height: 40px; border-radius: 50%; }
        .comment-author { font-weight: bold; font-size: 13px; margin-bottom: 4px; display: block; }
        .rec-item { display: flex; gap: 8px; margin-bottom: 12px; cursor: pointer; text-decoration: none; color: inherit; }
        .rec-thumb { width: 160px; height: 90px; flex-shrink: 0; border-radius: 8px; overflow: hidden; background: #222; }
        .rec-thumb img { width: 100%; height: 100%; object-fit: cover; }
        .rec-info { display: flex; flex-direction: column; justify-content: flex-start; }
        .rec-title { font-size: 14px; font-weight: bold; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; margin-bottom: 4px; }
        .rec-meta { font-size: 12px; color: var(--text-sub); margin-top: 2px; }
        .shorts-shelf-container { margin-top: 24px; border-top: 4px solid var(--bg-secondary); padding-top: 20px; margin-bottom: 24px; }
        .shorts-shelf-title { display: flex; align-items: center; font-size: 18px; font-weight: bold; margin-bottom: 16px; color: white; }
        .shorts-shelf-title svg { margin-right: 8px; width: 24px; height: 24px; }
        .shorts-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; }
        .short-card { text-decoration: none; color: inherit; display: block; }
        .short-thumb { aspect-ratio: 9/16; border-radius: 8px; overflow: hidden; background: #222; }
        .short-thumb img { width: 100%; height: 100%; object-fit: cover; }
        .short-info { margin-top: 8px; }
        .short-title { font-size: 14px; font-weight: 500; line-height: 1.4; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
        .short-views { font-size: 12px; color: var(--text-sub); margin-top: 4px; }
        .server-dropdown-container { position: relative; display: inline-block; margin-left: 12px; }
        .btn-server { background: var(--bg-secondary); color: var(--text-main); border: none; padding: 0 16px; height: 36px; border-radius: 18px; font-weight: bold; cursor: pointer; display: flex; align-items: center; gap: 8px; font-size: 14px; transition: background 0.2s; }
        .btn-server:hover { background: var(--bg-hover); }
        .server-menu { display: none; position: absolute; top: 100%; left: 0; margin-top: 8px; background: var(--bg-secondary); border-radius: 8px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.5); z-index: 200; min-width: 220px; border: 1px solid #333; }
        .server-menu.show { display: block; }
        .server-option { padding: 12px 16px; cursor: pointer; font-size: 14px; transition: background 0.2s; display: flex; align-items: center; }
        .server-option:hover { background: var(--bg-hover); }
        .server-option.active { background: #333; border-left: 4px solid var(--yt-red); padding-left: 12px; }
        .video-loading-overlay { position: absolute; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0, 0, 0, 0.7); z-index: 150; display: flex; flex-direction: column; align-items: center; justify-content: center; color: white; opacity: 0; pointer-events: none; transition: opacity 0.3s ease; backdrop-filter: blur(2px); }
        .video-loading-overlay.active { opacity: 1; pointer-events: auto; }
        .spinner { border: 4px solid rgba(255, 255, 255, 0.1); width: 50px; height: 50px; border-radius: 50%; border-top-color: var(--yt-red); animation: spin 1s ease-in-out infinite; margin-bottom: 16px; }
        @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
        @media (max-width: 1000px) { .container { flex-direction: column; padding: 0; } .sidebar { width: 100%; padding: 16px; box-sizing: border-box; } .player-container { border-radius: 0; } .main-content { padding: 16px; } }
    </style>
</head>
<body>
<nav class="navbar">
    <div class="nav-left"><a href="/" class="logo"><i class="fab fa-youtube"></i>YouTube Pro</a></div>
    <div class="nav-center">
        <form class="search-bar" action="/nothing/search">
            <input type="text" name="q" id="searchInput" placeholder="検索" autocomplete="off">
            <button type="submit" class="search-btn"><i class="fas fa-search"></i></button>
        </form>
        <div id="autocompleteDropdown" class="autocomplete-dropdown"></div>
    </div>
    <div style="width:100px;"></div>
</nav>

<div class="container">
    <div class="main-content">
        <div class="player-container">
            <div id="playerWrapper" style="width:100%; height:100%;">
                ${playerHtml}
            </div>
            <div id="videoLoadingOverlay" class="video-loading-overlay">
                <div class="spinner"></div>
                <div style="font-weight: bold; font-size: 16px;">動画サーバーに接続中...</div>
            </div>
        </div>
        <h1 class="video-title">${escapeHtml(videoData.videoTitle)}</h1>
        <div class="owner-row">
            <div class="owner-info">
                <a href="/channel/${encodeURIComponent(videoData.channelName)}" style="display:flex;align-items:center;gap:12px;text-decoration:none;color:inherit;">
                  <img id="ownerAvatar" src="${videoData.channelImage || `/api/avatar?name=${encodeURIComponent(videoData.channelName||'C')}`}" style="width:40px;height:40px;border-radius:50%;object-fit:cover;" onerror="this.remove()">
                  <div class="channel-name">${escapeHtml(videoData.channelName)}</div>
                </a>
                <button id="subBtn" class="btn-sub" onclick="toggleSubscribeVideo()">チャンネル登録</button>
                <div class="server-dropdown-container">
                    <button class="btn-server" onclick="toggleServerMenu()">
                        <i class="fas fa-server"></i> 動画サーバー <i class="fas fa-chevron-down" style="font-size: 12px; margin-left: 2px;"></i>
                    </button>
                    <div id="serverMenu" class="server-menu">
                        <div class="server-option active" onclick="changeServer('googlevideo', '', event)">Googlevideo</div>
                        <div class="server-option" onclick="changeServer('youtube-nocookie', '/api/playback/youtube-nocookie/${safeId}', event)">Youtube-nocookie</div>
                        <div class="server-option" onclick="changeServer('DL-Pro', '/api/playback/dl-pro/${safeId}', event)">DL-Pro</div>
                        <div class="server-option" onclick="changeServer('AceThinker', '/api/playback/acethinker/${safeId}', event)">AceThinker</div>
                        <div class="server-option" onclick="changeServer('Freemake', '/api/playback/freemake/${safeId}', event)">Freemake</div>
                        <div class="server-option" onclick="changeServer('YoutubeEdu-Kahoot', '/api/playback/youtubeedu-kahoot/${safeId}', event)">YoutubeEdu-Kahoot</div>
                        <div class="server-option" onclick="changeServer('YoutubeEdu-Scratch', '/api/playback/youtubeedu-scratch/${safeId}', event)">YoutubeEdu-Scratch</div>
                        <div class="server-option" onclick="changeServer('Youtube-Pro', '/api/playback/youtube-pro/${safeId}', event)">Youtube-Pro</div>
                        <div class="server-option" onclick="changeServer('Elixir-Network', '/api/playback/elixir-network/${safeId}', event)">Elixir-Network</div>
                    </div>
                </div>
            </div>
            <div style="display:flex; gap:8px;"><button class="action-btn">👍 ${videoData.likeCount || 0}</button><button class="action-btn">共有</button><a class="action-btn" href="/download/${safeId}" style="text-decoration:none;color:inherit;">保存</a></div>
        </div>
        <div class="description-box" id="descriptionBox" onclick="toggleDescription(event)">
            <b>${videoData.videoViews || '0'} 回視聴</b>
            <div class="description-content" id="descriptionContent">
                ${escapeHtml(videoData.videoDes || '').replace(/\r\n|\n|\r/g, '<br>')}
            </div>
            <div class="description-show-more" id="descriptionToggleBtn">全文を表示</div>
        </div>
        <div class="comments-section" id="commentsSection">
            <h3>コメント <span id="commentCount">…</span> 件</h3>
            <div class="comments-list" data-comments-list>
                <p class="comments-loading">コメントを読み込み中…</p>
            </div>
        </div>
    </div>
    <div class="sidebar">
        <div id="recommendations"></div>
        <div id="shortsShelf" class="shorts-shelf-container" style="display:none;">
            <div class="shorts-shelf-title">
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="red">
                    <path d="M17.77,10.32l-1.2-.5L18,9.06a3.74,3.74,0,0,0-3.5-6.62L6,6.94a3.74,3.74,0,0,0,.23,6.74l1.2.49L6,14.93a3.75,3.75,0,0,0,3.5,6.63l8.5-4.5a3.74,3.74,0,0,0-.23-6.74Z"/>
                    <polygon points="10 14.65 15 12 10 9.35 10 14.65" fill="#fff"/>
                </svg>
                Shorts
            </div>
            <div id="shortsGrid" class="shorts-grid"></div>
        </div>
    </div>
</div>

<script>
    function toggleServerMenu() { document.getElementById('serverMenu').classList.toggle('show'); }
    window.addEventListener('click', function(e) { if (!e.target.closest('.server-dropdown-container')) { const menu = document.getElementById('serverMenu'); if (menu && menu.classList.contains('show')) menu.classList.remove('show'); } });

    const VIDEO_CHANNEL = ${jsString(videoData.channelName || '')};
    const SUB_KEY_VIDEO = 'subscribed_' + VIDEO_CHANNEL;
    const subBtn = document.getElementById('subBtn');
    function updateSubBtnUI() {
      const isSub = localStorage.getItem(SUB_KEY_VIDEO) === 'true';
      if (isSub) {
        subBtn.textContent = '登録済み';
        subBtn.style.background = '#272727';
        subBtn.style.color = '#aaa';
      } else {
        subBtn.textContent = 'チャンネル登録';
        subBtn.style.background = 'white';
        subBtn.style.color = 'black';
      }
    }
    function toggleSubscribeVideo() {
      const isSub = localStorage.getItem(SUB_KEY_VIDEO) === 'true';
      if (isSub) {
        localStorage.removeItem(SUB_KEY_VIDEO);
      } else {
        localStorage.setItem(SUB_KEY_VIDEO, 'true');
      }
      updateSubBtnUI();
    }
    updateSubBtnUI();

    // 選んだ動画サーバーは cookie / localStorage に保存する。
    // 保存値はメニュー選択の履歴として扱い、次に開くページの初期再生には使わない。
    function rememberServer(serverName) {
        localStorage.setItem('playbackMode', serverName);
        document.cookie = 'playbackMode=' + encodeURIComponent(serverName) + '; path=/; max-age=31536000; samesite=lax';
    }

    function markActiveServerOption(serverName) {
        const opts = document.querySelectorAll('.server-option');
        opts.forEach(opt => opt.classList.remove('active'));
        opts.forEach(opt => {
            const onclick = opt.getAttribute('onclick') || '';
            if (onclick.includes("'" + serverName + "'")) opt.classList.add('active');
        });
    }

    // Invidious の adaptiveFormats は映像と音声が別URLのことがある。
    let activeSeparateAudio = null;
    function stopSeparateAudio() {
        if (!activeSeparateAudio) return;
        try { activeSeparateAudio.pause(); activeSeparateAudio.src = ''; } catch (e) {}
        activeSeparateAudio = null;
    }
    function attachSeparateAudio(video) {
        const audioSrc = video && video.dataset ? video.dataset.audioSrc : '';
        if (!audioSrc || !window.Audio) return null;
        stopSeparateAudio();
        const audio = new Audio(audioSrc);
        audio.preload = 'auto';
        activeSeparateAudio = audio;
        let syncing = false;
        const sync = () => {
            if (syncing) return;
            syncing = true;
            try {
                audio.muted = video.muted;
                audio.volume = video.volume;
                if (video.readyState > 0 && Math.abs(audio.currentTime - video.currentTime) > 0.35) {
                    audio.currentTime = video.currentTime;
                }
                if (!video.paused && audio.paused) audio.play().catch(() => {});
                if (video.paused && !audio.paused) audio.pause();
            } catch (e) {} finally { syncing = false; }
        };
        video.addEventListener('play', sync);
        video.addEventListener('playing', sync);
        video.addEventListener('pause', sync);
        video.addEventListener('seeked', sync);
        video.addEventListener('timeupdate', sync);
        video.addEventListener('volumechange', sync);
        video.addEventListener('ended', () => audio.pause());
        sync();
        return audio;
    }

    async function changeServer(serverName, endpointPath, event) {
        // --- 修正箇所：サーバー名を localStorage に保存 ---
        rememberServer(serverName);

        document.getElementById('serverMenu').classList.remove('show');
        const options = document.querySelectorAll('.server-option');
        options.forEach(opt => opt.classList.remove('active'));
        
        // メニュー上の active 状態を同期
        if (event && event.currentTarget) {
            event.currentTarget.classList.add('active');
        } else {
            // 自動起動時などは文字列検索で active を付与
            options.forEach(opt => {
               if (opt.getAttribute('onclick').includes("'" + serverName + "'")) opt.classList.add('active');
            });
        }

        const overlay = document.getElementById('videoLoadingOverlay');
        overlay.classList.add('active');

        try {
            let newUrl = '';
            let isDirect = false;
            let separateAudioUrl = '';
            if (serverName === 'googlevideo') {
                const STREAM_URL = ${jsString(videoData.stream_url || "")};
                const AUDIO_URL = ${jsString(videoData.separateAudio ? videoData.audioUrl || "" : "")};
                const VIDEO_ID = ${jsString(videoId)};
                if (STREAM_URL && STREAM_URL !== "youtube-nocookie") {
                    newUrl = STREAM_URL;
                    isDirect = true;
                    separateAudioUrl = AUDIO_URL;
                } else {
                    newUrl = \`https://www.youtube-nocookie.com/embed/\${VIDEO_ID}?autoplay=1\`;
                }
            } else {
                const res = await fetch(endpointPath, { cache: 'no-store' });
                if (!res.ok) throw new Error("サーバーエラー");
                const contentType = res.headers.get('content-type') || '';
                if (contentType.includes('application/json')) {
                    const option = await res.json();
                    if (!option || !option.url) throw new Error("再生URLが取得できませんでした");
                    newUrl = option.url;
                    isDirect = option.type === 'video';
                    separateAudioUrl = option.separateAudio && option.audioUrl ? option.audioUrl : '';
                } else {
                    newUrl = (await res.text()).trim();
                    isDirect = !!newUrl && !newUrl.includes('embed') && newUrl !== 'youtube-nocookie';
                }
            }

            const playerContainer = document.getElementById('playerWrapper');
            // 方式名ではなく、解決結果の type で video / iframe を決める。
            const isIframe = !isDirect;

            let playerHtml = '';
            if (isIframe) {
                playerHtml = \`<iframe id="mainIframe" src="\${newUrl}" frameborder="0" allowfullscreen style="width:100%; height:100%; position:relative; z-index:10;"></iframe>\`;
            } else {
                playerHtml = \`<video id="mainPlayer" controls autoplay style="width:100%; height:100%; position:relative; z-index:10; background:#000;"><source src="\${newUrl}" type="video/mp4"></video>\`;
            }
            stopSeparateAudio();
            playerContainer.innerHTML = playerHtml;
            const newVideo = document.getElementById('mainPlayer');
            if (newVideo) { 
                if (separateAudioUrl && !isIframe) {
                    newVideo.dataset.audioSrc = separateAudioUrl;
                    attachSeparateAudio(newVideo);
                }
                newVideo.load(); 
                newVideo.play().catch(e => console.log("Auto")); 

                if (isDirect && serverName === 'googlevideo' && !window.googlevideoReloaded) {
                    window.googlevideoReloaded = true;
                    setTimeout(() => {
                        const vid = document.getElementById('mainPlayer');
                        if (vid) {
                            const currentTime = vid.currentTime;
                            const isPlaying = !vid.paused;
                            vid.load();
                            vid.currentTime = currentTime;
                            if (isPlaying) vid.play().catch(e => {});
                        }
                    }, 2000);
                }
            }
        } catch (error) { console.error(error); } finally { overlay.classList.remove('active'); }
    }

    const escapeText = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

    const commentsEndpoint = ${jsString(`/api/comments/${safeId}`)};
    const commentsList = document.querySelector('[data-comments-list]');
    const commentCountEl = document.getElementById('commentCount');
    let commentsLoadPromise = null;

    function renderComments(data) {
        const comments = Array.isArray(data && data.comments) ? data.comments : [];
        const count = Number(data && data.commentCount) || 0;
        commentCountEl.textContent = count > 0 ? count.toLocaleString() : '0';
        commentsList.replaceChildren();

        if (!comments.length) {
            const empty = document.createElement('p');
            empty.className = 'comments-loading';
            empty.textContent = 'コメントはありません';
            commentsList.appendChild(empty);
            return;
        }

        const fragment = document.createDocumentFragment();
        comments.slice(0, 50).forEach((comment) => {
            const row = document.createElement('div');
            row.className = 'comment-item';
            const avatar = document.createElement('img');
            avatar.className = 'comment-avatar';
            avatar.alt = '';
            avatar.loading = 'lazy';
            const avatarUrl = comment && comment.authorThumbnails && comment.authorThumbnails[0]
                ? comment.authorThumbnails[0].url : '';
            if (/^https?:\\/\\//i.test(String(avatarUrl || ''))) avatar.src = avatarUrl;
            else avatar.hidden = true;

            const body = document.createElement('div');
            const author = document.createElement('span');
            author.className = 'comment-author';
            author.textContent = String((comment && comment.author) || '');
            const text = document.createElement('div');
            text.style.fontSize = '14px';
            text.textContent = String((comment && comment.content) || '');
            body.append(author, text);
            row.append(avatar, body);
            fragment.appendChild(row);
        });
        commentsList.appendChild(fragment);
    }

    function loadComments() {
        if (commentsLoadPromise) return commentsLoadPromise;
        commentsLoadPromise = fetch(commentsEndpoint, { headers: { Accept: 'application/json' } })
            .then((response) => {
                if (!response.ok) throw new Error('comments request failed');
                return response.json();
            })
            .then(renderComments)
            .catch(() => {
                const message = document.createElement('p');
                message.className = 'comments-loading';
                message.textContent = 'コメントを読み込めませんでした';
                commentsList.replaceChildren(message);
                commentsLoadPromise = null;
            });
        return commentsLoadPromise;
    }

    async function loadRecommendations() {
        const params = new URLSearchParams({ title: ${jsString(videoData.videoTitle)}, channel: ${jsString(videoData.channelName)}, id: ${jsString(videoId)} });
        const res = await fetch(\`/api/recommendations?\${params.toString()}\`);
        const data = await res.json();
        const shorts = data.items.filter(item => String(item.title || '').includes('#'));
        const regulars = data.items.filter(item => !String(item.title || '').includes('#'));
        document.getElementById('recommendations').innerHTML = regulars.map(item => \`
            <a href="/video/\${encodeURIComponent(item.id)}" class="rec-item">
                <div class="rec-thumb"><img src="https://i.ytimg.com/vi/\${encodeURIComponent(item.id)}/mqdefault.jpg" loading="lazy"></div>
                <div class="rec-info">
                    <div class="rec-title">\${escapeText(item.title)}</div>
                    <div class="rec-meta">\${escapeText(item.channelTitle)}</div>
                    <div class="rec-meta">\${escapeText(item.viewCountText || '')}</div>
                </div>
            </a>
        \`).join('');
        if (shorts.length > 0) {
            const shelf = document.getElementById('shortsShelf');
            const grid = document.getElementById('shortsGrid');
            shelf.style.display = 'block';
            grid.innerHTML = shorts.slice(0, 4).map(item => \`
                <a href="/video/\${encodeURIComponent(item.id)}" class="short-card">
                    <div class="short-thumb"><img src="https://i.ytimg.com/vi/\${encodeURIComponent(item.id)}/hq720.jpg" loading="lazy"></div>
                    <div class="short-info">
                        <div class="short-title">\${escapeText(item.title)}</div>
                        <div class="short-views">\${escapeText(item.viewCountText || '')}</div>
                    </div>
                </a>
            \`).join('');
        }
    }
    // 初期描画モード（常に googlevideo = 解決済み direct stream URL）。
    // 保存済み playbackMode はメニューを選んだ時だけ適用し、読み込み直後は差し替えない。
    const RENDERED_MODE = ${jsString(renderedMode)};
    const PAGE_VIDEO_ID = ${jsString(videoId)};

    // 初期解決が一時的に失敗してプレースホルダになっても、ページ側で再取得して再生を復旧する。
    async function recoverInitialPlayer() {
        const current = document.getElementById('mainPlayer');
        if (!current || current.tagName === 'VIDEO') return;
        const wrapper = document.getElementById('playerWrapper');
        if (!wrapper) return;
        if (!current.dataset.retryBound) {
            current.dataset.retryBound = '1';
            current.style.cursor = 'pointer';
            current.addEventListener('click', () => { recoverInitialPlayer(); });
        }
        for (let attempt = 0; attempt < 3; attempt += 1) {
            try {
                const res = await fetch('/api/playback/googlevideo/' + encodeURIComponent(PAGE_VIDEO_ID), { cache: 'no-store' });
                if (!res.ok) throw new Error('HTTP ' + res.status);
                const option = await res.json();
                if (!option || !option.url || option.type !== 'video') throw new Error('no direct url');
                const video = document.createElement('video');
                video.id = 'mainPlayer';
                video.controls = true;
                video.autoplay = true;
                video.playsInline = true;
                video.preload = 'auto';
                video.poster = 'https://i.ytimg.com/vi/' + encodeURIComponent(PAGE_VIDEO_ID) + '/maxresdefault.jpg';
                video.style.cssText = 'width:100%; height:100%; position:relative; z-index:10; background:#000;';
                const source = document.createElement('source');
                source.src = option.url;
                source.type = 'video/mp4';
                video.appendChild(source);
                if (option.separateAudio && option.audioUrl) video.dataset.audioSrc = option.audioUrl;
                wrapper.replaceChildren(video);
                if (option.separateAudio && option.audioUrl) attachSeparateAudio(video);
                video.load();
                video.play().catch(() => {});
                return;
            } catch (e) {
                await new Promise((resolve) => setTimeout(resolve, 1000));
            }
        }
    }

    // window.onload は全リソース（画像・フォント）の完了を待ってしまうため使わない。
    // DOMContentLoaded ならHTML解析直後に動き出し、プレイヤーは既にバッファリング済み。
    document.addEventListener('DOMContentLoaded', () => {
        markActiveServerOption(RENDERED_MODE);
        const initialVideo = document.getElementById('mainPlayer');
        if (initialVideo && initialVideo.tagName === 'VIDEO') {
            attachSeparateAudio(initialVideo);
        } else {
            recoverInitialPlayer();
        }
        loadRecommendations();

        const commentsSection = document.getElementById('commentsSection');
        if (commentsSection && 'IntersectionObserver' in window) {
            const commentsObserver = new IntersectionObserver((entries, observer) => {
                if (entries.some((entry) => entry.isIntersecting)) {
                    observer.disconnect();
                    loadComments();
                }
            }, { rootMargin: '350px 0px' });
            commentsObserver.observe(commentsSection);
        } else {
            loadComments();
        }

        // 保存済みモードは restored しない。ユーザーがメニューから選んだ時のみ changeServer が走る。
    });

    const searchInput = document.getElementById('searchInput');
    const autocompleteDropdown = document.getElementById('autocompleteDropdown');
    let searchTimeout = null;

    if(searchInput) {
        searchInput.addEventListener('input', (e) => {
            const query = e.target.value.trim();
            if (!query) {
                autocompleteDropdown.style.display = 'none';
                return;
            }
            clearTimeout(searchTimeout);
            searchTimeout = setTimeout(() => {
                const script = document.createElement('script');
                script.src = 'https://suggestqueries.google.com/complete/search?client=youtube&ds=yt&q=' + encodeURIComponent(query) + '&jsonp=handleAutocomplete';
                document.body.appendChild(script);
            }, 200);
        });
    }

    window.handleAutocomplete = function(data) {
        const suggestions = data[1];
        if (!suggestions || suggestions.length === 0) {
            autocompleteDropdown.style.display = 'none';
            return;
        }
        autocompleteDropdown.innerHTML = suggestions.map(function(s) {
            return '<div class="autocomplete-item" data-query="' + encodeURIComponent(s[0]) + '" onclick="selectSuggestion(this)">' +
                   '<i class="fas fa-search"></i><span>' + s[0] + '</span>' +
                   '</div>';
        }).join('');
        autocompleteDropdown.style.display = 'block';
    };

    window.selectSuggestion = function(el) {
        searchInput.value = decodeURIComponent(el.getAttribute('data-query'));
        autocompleteDropdown.style.display = 'none';
        searchInput.closest('form').submit();
    };

    document.addEventListener('click', (e) => {
        if (!e.target.closest('.nav-center')) {
            if(autocompleteDropdown) autocompleteDropdown.style.display = 'none';
        }
    });

    function toggleDescription(e) {
        if(e && e.target.tagName === 'A') return;
        const box = document.getElementById('descriptionBox');
        const btn = document.getElementById('descriptionToggleBtn');
        if (box.classList.contains('expanded')) {
            box.classList.remove('expanded');
            btn.textContent = '全文を表示';
        } else {
            box.classList.add('expanded');
            btn.textContent = '一部を表示';
        }
    }
</script>
</body>
</html>
    `;
    upstream.cleanup();
    res.send(html);
  } catch (err) {
    // upstream は try 内で代入されるので、生成前に例外が起きた場合も安全に扱う。
    if (upstream) upstream.cleanup();
    next(err);
  }
});

app.get("/nothing/*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "home.html"));
});

app.post("/api/save-history", express.json(), (req, res) => {
  res.json({ success: true });
});
app.get('/rapid/:id', async (req, res) => {
  const upstream = abortOnResponseClose(res);
  try {
    const data = await fetchRapidData(req.params.id, upstream.signal);
    if (upstream.signal.aborted || res.destroyed) return;
    res.json(data);
  } catch (error) {
    if (!res.destroyed) {
      console.error(error);
      res.status(500).json({ error: "Internal Server Error" });
    }
  } finally {
    upstream.cleanup();
  }
});

// AceThinker / Freemake の単体取得 API（JSON）。レース内では localHandlers として直接呼ぶ。
app.get('/acethinker/:videoId', async (req, res) => {
  const upstream = abortOnResponseClose(res);
  try {
    const data = await fetchAceThinkerData(req.params.videoId, upstream.signal);
    if (upstream.signal.aborted || res.destroyed) return;
    res.json(data);
  } catch (error) {
    if (!res.destroyed) res.status(502).json({ error: 'AceThinker stream unavailable', message: error.message });
  } finally {
    upstream.cleanup();
  }
});

app.get('/freemake/:videoId', async (req, res) => {
  const upstream = abortOnResponseClose(res);
  try {
    const data = await fetchFreemakeData(req.params.videoId, upstream.signal);
    if (upstream.signal.aborted || res.destroyed) return;
    res.json(data);
  } catch (error) {
    if (!res.destroyed) res.status(502).json({ error: 'Freemake stream unavailable', message: error.message });
  } finally {
    upstream.cleanup();
  }
});

// --- 追加: コメントの追加読み込み用API ---
app.get("/api/comments/:videoId", async (req, res) => {
  const videoId = req.params.videoId;
  const continuation = req.query.continuation || ""; // 続きのトークン

  // 高速経路: InnerTube。継続トークンは受け取り側で正規化するので
  // 「二重エンコードで 400 → ずっと続きが読めない」が起きない。
  if (YT_META_ENABLED) {
    try {
      const data = continuation
        ? await ytMeta.commentsNext(continuation)
        : await ytMeta.comments(videoId);
      if (data && Array.isArray(data.comments) && (data.comments.length || data.commentCount)) {
        return res.json(data);
      }
    } catch (err) {
      console.warn("[yt-meta] comments fallback:", err && err.message);
    }
  }

  if (!continuation) {
    try {
      // API 側でも短時間キャッシュし、ページを行き来したときの再取得を省く。
      const data = await streamResolver.resolveComments(videoId, { apiList: apiListCache });
      return res.json(data);
    } catch (err) {
      console.warn('[comments] fallback:', err && err.message);
    }
  }

  for (const apiBase of apiListCache) {
    try {
      // 継続トークンは URL エンコードし、API が受け取った値をそのまま中継する。
      const query = continuation ? `?continuation=${encodeURIComponent(continuation)}` : '';
      const url = `${apiBase}/api/comments/${videoId}${query}`;
      const cRes = await fetchWithTimeout(url, {}, 3000, streamFetch);
      if (cRes.ok) {
        const data = await cRes.json();
        return res.json(data); // 成功したら即座に返す
      }
    } catch (e) { continue; }
  }
  // 取得元が全滅しても 500 にしない（UI は「0件」として扱える）
  res.json({ commentCount: 0, comments: [], continuation: null });
});

// --- 修正: 既存の /api/channel (ページングをより確実に) ---

app.get('/streams', (req, res) => {
    const cacheData = Object.fromEntries(videoCache);
    res.json(cacheData);
});

// 取得元の稼働状況（統計 + サーキットブレーカー）。認証情報は含まない。
app.get('/api/stream-status', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    ...streamResolver.status(),
    apiListCount: apiListCache.length,
    aceThinkerBases,
    now: Date.now(),
  });
});

// 動画の保存（Choco-Tube-Plus の /download 相当）。
// 任意 URL を受け取ると SSRF になるため、videoId から解決した直リンクだけを転送する。
app.get('/download/:videoId', async (req, res) => {
  const videoId = req.params.videoId;
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) {
    return res.status(400).type('text/plain').send('invalid video id');
  }
  const upstream = abortOnResponseClose(res);
  try {
    const resolved = await streamResolver.resolve(videoId, {
      apiList: await resolveApiList(),
      baseUrl: playbackBaseUrl(req),
      localHandlers: streamLocalHandlers,
      signal: upstream.signal,
    });
    const data = resolved && resolved.data;
    if (!data || !isDirectStreamUrl(data.stream_url)) {
      return res.status(502).type('text/plain').send('stream unavailable');
    }
    const upstreamRes = await streamFetch(data.stream_url, {
      method: 'GET',
      headers: { 'User-Agent': userAgents[0] },
      signal: upstream.signal,
    });
    if (!upstreamRes || !upstreamRes.ok) {
      return res.status(502).type('text/plain').send('upstream stream error');
    }
    const baseName = String(data.videoTitle || videoId)
      .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
      .trim()
      .slice(0, 120) || videoId;
    res.setHeader('Content-Type', upstreamRes.headers.get('content-type') || 'video/mp4');
    const length = upstreamRes.headers.get('content-length');
    if (length) res.setHeader('Content-Length', length);
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(`${baseName}.mp4`)}`);
    res.setHeader('Cache-Control', 'no-store');
    if (upstreamRes.body && typeof upstreamRes.body.pipe === 'function') {
      upstreamRes.body.on('error', () => {
        if (!res.headersSent) res.status(502);
        res.end();
      });
      upstreamRes.body.pipe(res);
    } else {
      const buffer = Buffer.from(await upstreamRes.arrayBuffer());
      res.end(buffer);
    }
  } catch (error) {
    if (!res.headersSent && !res.destroyed) {
      res.status(502).type('text/plain').send('download failed');
    }
  } finally {
    upstream.cleanup();
  }
});
// --- 再生方式の共通 JSON API ---
// 新しいクライアントは JSON の { url, type, source } を受け取り、
// type=video なら <video>、type=iframe なら <iframe> を組み立てる。
const PLAYBACK_MODES = new Set([
  'googlevideo',
  'youtube-nocookie',
  'youtubeedu-kahoot',
  'youtubeedu-scratch',
  'dl-pro',
  'acethinker',
  'freemake',
  'youtube-pro',
  'elixir-network',
]);

app.get('/api/playback/:mode/:videoId', async (req, res) => {
  const { mode, videoId } = req.params;
  if (!PLAYBACK_MODES.has(mode)) {
    return res.status(400).json({ error: 'unknown playback mode', mode });
  }
  try {
    const option = await resolvePlaybackOption(mode, videoId, playbackBaseUrl(req));
    if (!option) return res.status(502).json({ error: 'playback URL unavailable', mode, videoId });
    res.set('Cache-Control', 'no-store');
    return res.json(option);
  } catch (error) {
    if (!res.destroyed) {
      return res.status(502).json({ error: error.message || 'playback URL resolution failed', mode, videoId });
    }
  }
});

// 旧エンドポイント互換。URL だけを text/plain で返す。
async function sendLegacyPlayback(mode, req, res, idParam = 'videoId') {
  try {
    const videoId = req.params[idParam];
    const option = await resolvePlaybackOption(mode, videoId, playbackBaseUrl(req));
    if (!option) return res.status(502).type('text/plain').send('');
    res.set('Cache-Control', 'no-store');
    return res.type('text/plain; charset=utf-8').send(option.url);
  } catch (error) {
    if (!res.destroyed) res.status(502).type('text/plain').send('');
  }
}

// DL-Pro は getlate.dev から direct stream URL を引く専用方式。
// /360 は既存互換の別名として残す。
app.get('/360/:videoId', (req, res) => sendLegacyPlayback('dl-pro', req, res));
app.get('/dl-pro/:videoId', (req, res) => sendLegacyPlayback('dl-pro', req, res));

// 教育用パラメータは毎回取得する。1.txt = Kahoot、2.txt = Scratch。
app.get('/scratch-edu/:id', (req, res) => sendLegacyPlayback('youtubeedu-scratch', req, res, 'id'));
app.get('/kahoot-edu/:id', (req, res) => sendLegacyPlayback('youtubeedu-kahoot', req, res, 'id'));
app.get('/nocookie/:id', (req, res) => sendLegacyPlayback('youtube-nocookie', req, res, 'id'));

app.get('/pro-stream/:videoId', (req, res) => {
  const videoId = req.params.videoId;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Pro Stream — ${videoId}</title>
<style>
  :root{--bg:#000814;--accent:#00e5ff;--muted:#9fb6c8}
  html,body{height:100%;margin:0;background:radial-gradient(ellipse at center, rgba(0,8,20,1) 0%, rgba(0,4,10,1) 70%);font-family:Inter,system-ui,Roboto,"Hiragino Kaku Gothic ProN",Meiryo,sans-serif;color:#e6f7ff}
  .stage{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;overflow:hidden}
  .frame{position:relative;width:100%;height:100%;background:#000;overflow:hidden}
  .layer{position:absolute;inset:0;transition:opacity .8s cubic-bezier(.2,.9,.2,1), transform .8s;display:flex;align-items:center;justify-content:center}
  .layer iframe{width:100%;height:100%;border:0;display:block}
  .layer.inactive{opacity:0;transform:scale(1.02);pointer-events:none}
  .layer.active{opacity:1;transform:scale(1);pointer-events:auto}
  .hud{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:80;display:flex;flex-direction:column;align-items:center;gap:14px;backdrop-filter:blur(6px)}
  .card{min-width:360px;max-width:88vw;padding:18px 20px;border-radius:14px;background:linear-gradient(180deg, rgba(255,255,255,0.03), rgba(0,0,0,0.35));box-shadow:0 10px 40px rgba(0,0,0,0.6);color:#dff9ff}
  .title{font-size:18px;font-weight:700;color:var(--accent);letter-spacing:0.6px}
  .status{margin-top:8px;font-size:14px;font-weight:600}
  .sub{margin-top:6px;font-size:13px;color:var(--muted);line-height:1.4}
  .streams{margin-top:12px;display:flex;flex-direction:column;gap:8px;max-height:160px;overflow:auto;padding-right:6px}
  .stream-item{display:flex;justify-content:space-between;align-items:center;padding:8px;border-radius:8px;background:rgba(255,255,255,0.02);font-size:13px}
  .stream-item.ok{border-left:4px solid #2ee6a7}
  .stream-item.fail{opacity:0.6;border-left:4px solid #ff6b6b}
  .progress{height:6px;background:rgba(255,255,255,0.04);border-radius:6px;overflow:hidden;margin-top:10px}
  .bar{height:100%;width:0%;background:linear-gradient(90deg,var(--accent),#2ee6a7)}
  .btn{background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.06);color:#dff9ff;padding:8px 12px;border-radius:10px;cursor:pointer;font-weight:600}
  .btn.primary{background:linear-gradient(90deg,var(--accent),#2ee6a7);color:#001}
  @media (max-width:720px){.card{min-width:300px;padding:14px}.title{font-size:16px}}
</style>
</head>
<body>
<div class="stage">
  <div class="frame" id="frame"></div>

  <div class="hud" id="hud">
    <div class="card" id="card">
      <div class="title">Pro Stream — 読み込み中</div>
      <div class="status" id="status">初期化しています…</div>
      <div class="sub" id="sub">エンドポイントへ接続中</div>
      <div class="progress" aria-hidden="true"><div class="bar" id="progressBar"></div></div>
      <div class="streams" id="streamsList" aria-live="polite"></div>
    </div>
  </div>
</div>

<script>
const VIDEO_ID = ${jsString(videoId)};
const ENDPOINTS = [
  {name:'/scratch-edu', path:'/scratch-edu/' + VIDEO_ID},
  {name:'/kahoot-edu', path:'/kahoot-edu/' + VIDEO_ID},
  {name:'/nocookie', path:'/nocookie/' + VIDEO_ID}
];
const PLAYABLE_TIMEOUT = 9000;

const frame = document.getElementById('frame');
const hud = document.getElementById('hud');
const statusEl = document.getElementById('status');
const subEl = document.getElementById('sub');
const streamsList = document.getElementById('streamsList');
const progressBar = document.getElementById('progressBar');

let layers = [];
let activeIndex = 0;
let globalMuted = true;

function setStatus(main, sub){ statusEl.textContent = main; subEl.textContent = sub || ''; }
function setProgress(p){ progressBar.style.width = Math.max(0, Math.min(1,p)) * 100 + '%'; }
function upsertStreamRow(name, url, state, note){
  let el = document.querySelector('[data-stream="'+name+'"]');
  if(!el){
    el = document.createElement('div');
    el.className = 'stream-item';
    el.dataset.stream = name;
    el.innerHTML = '<div class="label"><strong>'+name+'</strong><div style="font-size:12px;color:var(--muted)">'+(url||'')+'</div></div><div class="state"></div>';
    streamsList.appendChild(el);
  }
  el.querySelector('.state').textContent = note || (state === 'ok' ? '取得済' : '失敗');
  el.classList.toggle('ok', state === 'ok');
  el.classList.toggle('fail', state !== 'ok');
}

async function fetchAllUrls(){
  setStatus('URL取得中', '各エンドポイントに問い合わせています');
  const results = [];
  for(let i=0;i<ENDPOINTS.length;i++){
    const ep = ENDPOINTS[i];
    upsertStreamRow(ep.name, '', 'pending', '問い合わせ中');
    try{
      const res = await fetch(ep.path, {cache:'no-store'});
      if(!res.ok) throw new Error('HTTP ' + res.status);
      const text = (await res.text()).trim();
      if(text){
        results.push({name:ep.name, url:text, ok:true});
        upsertStreamRow(ep.name, text, 'ok', 'URL取得');
      } else {
        results.push({name:ep.name, url:null, ok:false});
        upsertStreamRow(ep.name, '', 'fail', '空のレスポンス');
      }
    }catch(err){
      results.push({name:ep.name, url:null, ok:false});
      upsertStreamRow(ep.name, '', 'fail', err.message || '取得失敗');
    }
    setProgress((i+1)/ENDPOINTS.length * 0.4);
  }
  return results;
}

function createLayer(name, url, idx){
  const layer = document.createElement('div');
  layer.className = 'layer inactive';
  layer.style.zIndex = 10 + idx;
  layer.dataset.name = name;
  const iframe = document.createElement('iframe');
  iframe.setAttribute('allow','autoplay; fullscreen; picture-in-picture');
  iframe.setAttribute('allowfullscreen','');

  try {
    const u = new URL(url, location.href);
    if(!u.searchParams.has('autoplay')) u.searchParams.set('autoplay','1');
    if(!u.searchParams.has('mute')) u.searchParams.set('mute','1');
    iframe.src = u.toString();
  } catch(e) {
    iframe.src = url + (url.includes('?') ? '&' : '?') + 'autoplay=1&mute=1';
  }

  layer.appendChild(iframe);
  frame.appendChild(layer);
  return {name, url, el:layer, iframe, state:'init', ok:false};
}

function initGenericIframe(layerObj){
  return new Promise((resolve) => {
    const iframe = layerObj.iframe;
    let resolved = false;
    const onLoad = () => {
      if(resolved) return;
      resolved = true;
      layerObj.state = 'loaded';
      layerObj.ok = true;
      resolve({ok:true});
    };
    const onErr = () => {
      if(resolved) return;
      resolved = true;
      layerObj.state = 'error';
      layerObj.ok = false;
      resolve({ok:false});
    };
    iframe.addEventListener('load', onLoad, {once:true});
    setTimeout(()=>{ if(!resolved) onErr(); }, PLAYABLE_TIMEOUT);
  });
}

async function initLayers(results){
  setStatus('埋め込みを初期化中', 'プレイヤーを生成しています');

  const valid = results.filter(r => r.ok && r.url);

  if(valid.length === 0){
    setStatus('再生可能なストリームが見つかりません', '別の動画IDをお試しください');
    setProgress(1);
    return;
  }

  setStatus('埋め込み候補を検査中', '最初に再生可能なストリームを一つだけ選択します');
  setProgress(0.4);

  let chosen = null;
  for(let i=0;i<valid.length;i++){
    const r = valid[i];
    upsertStreamRow(r.name, r.url, 'pending', '埋め込み生成（試行）');
    const obj = createLayer(r.name, r.url, 0);
    const check = await initGenericIframe(obj);
    if(check && check.ok){
      chosen = obj;
      upsertStreamRow(r.name, r.url, 'ok', 'ロード完了（採用）');
      break;
    } else {
      try{ obj.el.remove(); }catch(e){}
      upsertStreamRow(r.name, r.url, 'fail', '埋め込み失敗');
    }
    setProgress(0.4 + (i+1)/valid.length * 0.2);
  }

  if(!chosen){
    setStatus('全ての埋め込みが失敗しました', '別の動画IDをお試しください');
    setProgress(1);
    return;
  }

  valid.forEach(v => {
    const el = document.querySelector('[data-stream="'+v.name+'"]');
    if(el && el.classList.contains('ok') === false){
      el.querySelector('.state').textContent = '未採用';
      el.classList.remove('ok');
      el.classList.add('fail');
    }
  });

  layers = [chosen];
  activeIndex = 0;
  updateLayerVisibility();
  setProgress(0.85);
  setStatus('自動再生を試行中', 'ミュートで再生を開始します');

  try{ chosen.iframe.focus(); }catch(e){}

  setTimeout(()=> {
    setProgress(1);
    setStatus('没入準備完了', '画面をタップすると音声再生が可能になる場合があります');
    hud.style.transition = 'opacity .8s ease';
    hud.style.opacity = '0';
    setTimeout(()=> { hud.style.display = 'none'; }, 900);
  }, 900);
}

function updateLayerVisibility(){
  layers.forEach((l,i) => {
    if(i === activeIndex){ l.el.classList.remove('inactive'); l.el.classList.add('active'); }
    else { l.el.classList.remove('active'); l.el.classList.add('inactive'); }
  });
}

function showNext(){
  if(layers.length <= 1) return;
  activeIndex = (activeIndex + 1) % layers.length;
  updateLayerVisibility();
}

function toggleMute(){
  globalMuted = !globalMuted;
  layers.forEach(l => {
    try{ l.iframe.contentWindow.postMessage(JSON.stringify({event:'command',func: globalMuted ? 'mute' : 'unMute', args:[]}), '*'); }catch(e){}
    try{ l.iframe.muted = globalMuted; }catch(e){}
  });
}

function enterImmersive(){
  const el = document.documentElement;
  if(el.requestFullscreen) el.requestFullscreen();
  else if(el.webkitRequestFullscreen) el.webkitRequestFullscreen();
}

(async function main(){
  try{
    setStatus('初期化中', 'エンドポイントを問い合わせています');
    const results = await fetchAllUrls();
    setStatus('URL取得完了', '埋め込みを初期化します');
    await initLayers(results);
  }catch(err){
    console.error(err);
    setStatus('エラーが発生しました', String(err));
  }
})();

frame.addEventListener('click', ()=> {
  if(hud.style.display !== 'none'){
    hud.style.display = 'none';
    layers.forEach(l => { try{ l.iframe.focus(); }catch(e){} });
  } else {
    showNext();
  }
});
</script>
</body>
</html>`);
});

app.get('/sia-dl/:videoId', async (req, res) => {
    const upstream = abortOnResponseClose(res);
    try {
        const data = await fetchSiaDlData(req.params.videoId, upstream.signal);
        if (upstream.signal.aborted || res.destroyed) return;
        res.json(data);
    } catch (error) {
        if (!res.destroyed) {
            console.error('Error fetching data:', error);
            res.status(500).json({ error: 'Internal Server Error', message: error.message });
        }
    } finally {
        upstream.cleanup();
    }
});

app.get('/ai-fetch/:videoId', async (req, res) => {
    const upstream = abortOnResponseClose(res);
    try {
        const data = await fetchAiFetchData(req.params.videoId, upstream.signal);
        if (upstream.signal.aborted || res.destroyed) return;
        res.json(data);
    } catch (error) {
        if (!res.destroyed) {
            console.error("Error fetching video data:", error);
            res.status(500).json({ error: "Failed to fetch video data" });
        }
    } finally {
        upstream.cleanup();
    }
});

app.get("/youtube-pro", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "min-tube-pro.html"));
});

app.get("/min-img.png", (req, res) => {
  const filePath = path.join(__dirname, "img", "min-tube-pro.png");
  res.sendFile(filePath);
});

app.get("/helios", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "proxy/helios.html"));
});

app.get("/chat", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "chat/chat.html"));
});

app.get("/nautilus-os", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "proxy/NautilusOS.html"));
});

app.get("/unblockers", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/search.html"));
});

app.get("/labo5", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/html-tube.html"));
});

app.get("/ai", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/aibot.html"));
});

app.get("/dl-pro", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/study2525.html"));
});

app.get("/update", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/sorry.html"));
});

app.get("/blog", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/sorry.html"));
});

app.get("/game", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/sorry.html"));
});
app.get("/minecraft", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "game/fun/Minecraft.html"));
});

app.get("/play", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "game/play.html"));
});
app.get("/anime", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/anime.html"));
});

app.get("/movie", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/sorry.html"));
});

app.get("/check", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/check.html"));
});

app.get("/use-api", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/sorry.html"));
});

app.get("/version", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "raw/version.json"));
});
app.get("/vc", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/Vc.html"));
});
app.get("/code", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/Code.html"));
});
app.get("/croxy", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "proxy/croxy.html"));
});
app.get("/games.json", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "game/games.json"));
});
app.get("/gust", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "proxy/GUST.html"));
});
app.get("/easy", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "proxy/easy.html"));
});

app.get("/urls", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/public-url.html"));
});

app.get("/own", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "proxy/own.html"));
});

app.get("/wista", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "wista.html"));
});

app.get("/sia", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "sia/index.html"));
});

app.get("/k-tube", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/iframe/k-tube.html"));
});

app.get("/science", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/iframe/science.html"));
});

app.get("/earth", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/iframe/earth.html"));
});

app.get("/home-v2", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "test/home-v2-test.html"));
});

app.get("/sys-update", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "app/update.html"));
});

app.get("/classroom.192", (_req, res) => {
  res.sendFile(path.join(__dirname, "img", "classroom.192.png"));
});

app.get("/classroom.512", (_req, res) => {
  res.sendFile(path.join(__dirname, "img", "classroom.512.png"));
});


app.get("/manifest.json", (_req, res) => {
  res.sendFile(path.join(__dirname, "manifest.json"));
});

app.get("/sw.js", (_req, res) => {
  res.sendFile(path.join(__dirname, "sw.js"));
});

app.get("/wool", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "wista.html"));
});

app.get("/api/channel", async (req, res) => {
  const channelName = req.query.name || req.query.id;
  const page = parseInt(req.query.page) || 0;
  if (!channelName) return res.status(400).json({ error: "name required" });
  try {
    // 取得件数を20に設定（ブロック環境では従来経路を呼ばない）
    const videos = await legacySearch(channelName, 20, page);
    res.json({ channelName, videos, nextPage: page + 1 });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// チャンネル情報（ページは authorThumbnails / description / subCount を読む）
// 以前は Invidious の1インスタンス直依存で、そこが落ちるとチャンネルアイコンが
// 永久に表示されなかった。InnerTube を本線にし、Invidious は保険に回す。
const INVIDIOUS_CHANNEL = process.env.INVIDIOUS_CHANNEL_API ||
  'https://yt.chocolatemoo53.com/api/v1/search';

/** 「12.3万人の登録者」→「12.3万」（ページ側が " 人の登録者" を足すため） */
function subCountForPage(text) {
  const m = String(text || '').match(/([\d.,]+\s*[万億KMB]?)/);
  return m ? m[1].replace(/\s+/g, '') : '';
}

app.get('/api/inv/channel/:name', async (req, res) => {
  const channelName = req.params.name;
  if (!channelName) return res.status(400).json({ error: 'name required' });

  // 1) 本線: InnerTube（検索・メタデータ専用。ストリームは触らない）
  try {
    const data = await ytMeta.channel(channelName, { limit: 20 });
    if (data && data.channelName) {
      const mapped = {
        author: data.channelName,
        authorId: data.id || '',
        authorThumbnails: data.channelImage ? [{ url: data.channelImage, width: 176, height: 176 }] : [],
        description: data.description || '',
        subCount: subCountForPage(data.subscriberText),
        videoCount: data.videoCountText || '',
        _source: 'innertube',
      };
      if (mapped.authorThumbnails.length || mapped.subCount) {
        return res.json([mapped]);
      }
      // アイコンも登録者数も取れなければ保険に流す
    }
  } catch (err) {
    if (process.env.YT_META_DEBUG) console.warn('[inv/channel] innertube failed:', err.message);
  }

  // 2) 保険: Invidious
  const url = `${INVIDIOUS_CHANNEL}?q=${encodeURIComponent(channelName)}&type=channel`;

  try {
    const response = await fetchWithTimeout(url, {}, 4000, streamFetch);

    if (!response.ok) {
      return res
        .status(response.status)
        .json({ error: `Upstream error: ${response.statusText}` });
    }

    const data = await response.json();

    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get("/channel/:channelName", (req, res) => {
  // Express は既にパスパラメータをデコードして渡す。もう一度 decode すると
  // "100%" のような名前で URIError になり 500 になるため、デコードしない。
  // 万一エンコードされたまま渡ってきた場合用に安全デコードだけ試す。
  let channelName = String(req.params.channelName || '');
  try {
    if (/%[0-9A-Fa-f]{2}/.test(channelName)) channelName = decodeURIComponent(channelName);
  } catch (e) {
    // 壊れた % エスケープはそのまま使う
  }
  if (!channelName) return res.status(400).type('text/plain').send('channel name required');
  const initial = channelName.charAt(0).toUpperCase();
  // チャンネル名はユーザー入力由来なので、HTML / JS に埋め込む前に必ず逃がす。
  const safeNameHtml = escapeHtml(channelName);
  const safeNameJs = jsString(channelName);
  const safeInitialHtml = escapeHtml(initial);
  // チャンネルごとにアバター背景色を決定（固定色・フォールバック用）
  const colors = ['#ff0000','#ff6d00','#ffd600','#00c853','#00b0ff','#651fff','#d500f9','#f50057'];
  const colorIndex = channelName.split('').reduce((a, c) => a + c.charCodeAt(0), 0) % colors.length;
  const avatarBg = colors[colorIndex];

  const html = `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeNameHtml} - Min-WLYT-Plus</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Roboto:wght@300;400;500;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg:#0f0f0f; --surface:#212121; --card:#272727; --hover:#3f3f3f;
      --text:#f1f1f1; --text-sub:#aaaaaa; --text-sec:#717171;
      --red:#ff0000; --border:#3f3f3f;
      --avatar-bg: ${avatarBg};
      --nav-h: 56px;
    }
    * { box-sizing:border-box; margin:0; padding:0; }
    body { background:var(--bg); color:var(--text); font-family:'Roboto',Arial,sans-serif; -webkit-font-smoothing:antialiased; }

    /* ===== NAVBAR ===== */
    .navbar {
      position:fixed; top:0; width:100%; height:var(--nav-h);
      background:var(--bg); display:flex; align-items:center;
      padding:0 16px; z-index:1000; gap:8px;
      border-bottom:1px solid transparent;
    }
    .nav-left { display:flex; align-items:center; gap:8px; flex-shrink:0; }
    .icon-btn {
      background:none; border:none; color:var(--text); cursor:pointer;
      width:40px; height:40px; border-radius:50%;
      display:flex; align-items:center; justify-content:center;
      transition:background .15s; flex-shrink:0;
    }
    .icon-btn:hover { background:rgba(255,255,255,0.1); }
    .icon-btn svg { width:24px; height:24px; fill:var(--text); }
    .nav-logo { display:flex; align-items:center; gap:2px; text-decoration:none; color:var(--text); }
    .nav-logo-icon { background:var(--red); border-radius:6px; width:34px; height:24px; display:flex; align-items:center; justify-content:center; flex-shrink:0; }
    .nav-logo-icon svg { width:16px; height:16px; fill:white; }
    .nav-logo-text { font-size:18px; font-weight:700; letter-spacing:-0.5px; margin-left:4px; }
    .nav-logo-sub { font-size:10px; color:var(--text-sub); font-weight:500; margin-left:1px; align-self:flex-end; margin-bottom:4px; }
    .nav-center {
      flex:1; display:flex; align-items:center; justify-content:center;
      max-width:640px; margin:0 auto;
    }
    .search-form {
      display:flex; width:100%; height:40px;
      border:1px solid var(--border); border-radius:0; overflow:hidden;
    }
    .search-form:focus-within { border-color:#1c62b9; }
    .search-form input {
      flex:1; background:var(--bg); border:none; color:var(--text);
      padding:0 16px; outline:none; font-size:16px;
      font-family:'Roboto',Arial,sans-serif;
    }
    .search-btn {
      background:var(--surface); border:none; border-left:1px solid var(--border);
      color:var(--text-sub); width:64px; height:100%;
      display:flex; align-items:center; justify-content:center;
      cursor:pointer; font-size:18px; transition:background .1s;
    }
    .search-btn:hover { background:var(--hover); }
    .search-btn svg { width:20px; height:20px; fill:currentColor; }
    .nav-right { display:flex; align-items:center; gap:4px; margin-left:auto; flex-shrink:0; }

    /* ===== BANNER ===== */
    .channel-banner {
      margin-top:var(--nav-h); width:100%;
      height:clamp(100px, 18vw, 200px);
      background:linear-gradient(135deg, #1c1c2e 0%, #2d1b4e 40%, #1a2a4a 100%);
      position:relative; overflow:hidden;
    }
    .channel-banner::before {
      content:''; position:absolute; inset:0;
      background:radial-gradient(ellipse at 20% 60%, ${avatarBg}44 0%, transparent 60%);
    }
    .channel-banner::after {
      content:''; position:absolute; inset:0;
      background:radial-gradient(ellipse at 80% 30%, rgba(255,255,255,0.05) 0%, transparent 50%);
    }

    /* ===== CHANNEL HEADER ===== */
    .channel-header-wrap {
      max-width:1284px; margin:0 auto; padding:0 24px 0;
    }
    .channel-header {
      display:flex; align-items:center; gap:24px;
      padding:20px 0 16px;
    }
    .channel-avatar {
      width:80px; height:80px; border-radius:50%;
      background:var(--avatar-bg);
      display:flex; align-items:center; justify-content:center;
      font-size:36px; font-weight:700; color:#fff;
      flex-shrink:0; overflow:hidden; position:relative;
      border:3px solid var(--bg);
    }
    @media (min-width:600px) {
      .channel-avatar { width:160px; height:160px; font-size:64px; }
    }
    .channel-avatar img {
      width:100%; height:100%; object-fit:cover;
      display:none; position:absolute; inset:0;
    }
    .channel-avatar img.loaded { display:block; }
    .avatar-initial { position:relative; z-index:1; }

    .channel-info { flex:1; min-width:0; }
    .channel-title-row { display:flex; align-items:center; gap:8px; margin-bottom:6px; }
    .channel-title {
      font-size:clamp(18px, 4vw, 36px); font-weight:700; line-height:1.2;
      white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
    }
    .verified-badge { fill:var(--text-sub); width:16px; height:16px; display:none; flex-shrink:0; }
    .verified-badge.show { display:block; }
    .channel-meta {
      font-size:14px; color:var(--text-sub); line-height:1.6;
      margin-bottom:12px;
    }
    .channel-meta span + span::before { content:' • '; }
    .channel-description {
      font-size:14px; color:var(--text-sub); line-height:1.5;
      display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical;
      overflow:hidden; max-width:600px; margin-bottom:16px;
    }
    .channel-actions { display:flex; align-items:center; gap:8px; }
    .btn-subscribe {
      background:var(--text); color:#0f0f0f;
      border:none; border-radius:20px;
      padding:0 16px; height:36px; font-size:14px; font-weight:500;
      cursor:pointer; transition:opacity .15s;
      font-family:'Roboto',Arial,sans-serif; white-space:nowrap;
      display:flex; align-items:center;
    }
    .btn-subscribe:hover { opacity:0.9; }
    .btn-subscribe.subscribed { background:var(--card); color:var(--text); }
    .btn-subscribe.subscribed:hover { background:var(--hover); }
    .btn-notify {
      background:var(--card); border:none; color:var(--text);
      width:36px; height:36px; border-radius:50%;
      display:none; align-items:center; justify-content:center;
      cursor:pointer; transition:background .15s;
    }
    .btn-notify.show { display:flex; }
    .btn-notify:hover { background:var(--hover); }
    .btn-notify svg { width:20px; height:20px; fill:var(--text); }

    /* ===== TABS ===== */
    .channel-tabs-wrap {
      max-width:1284px; margin:0 auto; padding:0 24px;
      border-bottom:1px solid var(--border);
    }
    .channel-tabs { display:flex; overflow-x:auto; scrollbar-width:none; }
    .channel-tabs::-webkit-scrollbar { display:none; }
    .tab {
      padding:0 16px; height:48px; cursor:pointer;
      font-size:14px; font-weight:500; letter-spacing:0.3px;
      color:var(--text-sub); border-bottom:2px solid transparent;
      transition:color .15s, border-color .15s; white-space:nowrap;
      display:flex; align-items:center;
    }
    .tab:hover { color:var(--text); background:rgba(255,255,255,0.05); }
    .tab.active { color:var(--text); border-bottom-color:var(--text); }

    /* ===== CONTENT ===== */
    .content { max-width:1284px; margin:0 auto; padding:20px 24px 60px; }
    .video-grid {
      display:grid;
      grid-template-columns:repeat(auto-fill, minmax(240px,1fr));
      gap:16px; row-gap:40px;
    }
    .video-card { text-decoration:none; color:inherit; display:flex; flex-direction:column; }
    .thumb {
      width:100%; aspect-ratio:16/9; border-radius:12px;
      overflow:hidden; background:#1a1a1a; position:relative;
      margin-bottom:12px;
    }
    .thumb img { width:100%; height:100%; object-fit:cover; display:block; transition:border-radius .2s; }
    .video-card:hover .thumb img { border-radius:0; }
    .duration-badge {
      position:absolute; bottom:6px; right:6px;
      background:rgba(0,0,0,0.85); color:#fff;
      font-size:12px; font-weight:700; padding:2px 5px; border-radius:4px;
    }
    .card-meta { display:flex; gap:12px; align-items:flex-start; }
    .card-ch-avatar {
      width:36px; height:36px; border-radius:50%;
      background:var(--avatar-bg); flex-shrink:0;
      display:flex; align-items:center; justify-content:center;
      font-size:14px; font-weight:700; color:#fff; overflow:hidden;
    }
    .card-ch-avatar img { width:100%; height:100%; object-fit:cover; display:block; }
    .card-info { flex:1; min-width:0; }
    .video-title {
      font-size:14px; font-weight:500; line-height:1.4;
      display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical;
      overflow:hidden; color:var(--text); margin-bottom:4px;
    }
    .video-ch-name { font-size:13px; color:var(--text-sub); margin-bottom:2px; }
    .video-sub { font-size:13px; color:var(--text-sub); }

    /* ===== LOADING / EMPTY ===== */
    .loading { display:flex; justify-content:center; padding:60px; }
    .spinner {
      border:3px solid #333; border-top-color:var(--red);
      border-radius:50%; width:40px; height:40px;
      animation:spin 0.8s linear infinite;
    }
    @keyframes spin { to { transform:rotate(360deg); } }
    .load-more {
      display:block; margin:32px auto; padding:0 24px; height:36px;
      background:var(--card); border:none; color:var(--text);
      border-radius:18px; font-size:14px; font-weight:500;
      cursor:pointer; transition:background .15s;
      font-family:'Roboto',Arial,sans-serif;
    }
    .load-more:hover { background:var(--hover); }
    .empty { text-align:center; padding:60px; color:var(--text-sub); font-size:15px; }

    /* ===== RESPONSIVE ===== */
    @media (max-width:600px) {
      .channel-header-wrap { padding:0 16px; }
      .channel-header { gap:16px; padding:16px 0 12px; }
      .channel-description { display:none; }
      .content { padding:16px 16px 80px; }
      .video-grid { grid-template-columns:repeat(2,1fr); gap:8px; row-gap:24px; }
      .channel-tabs-wrap { padding:0 16px; }
      .nav-center { display:none; }
    }
  </style>
</head>
<body>

<nav class="navbar">
  <div class="nav-left">
    <button class="icon-btn" onclick="history.back()" aria-label="戻る">
      <svg viewBox="0 0 24 24"><path d="M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z"/></svg>
    </button>
    <a href="/" class="nav-logo">
      <div class="nav-logo-icon">
        <svg viewBox="0 0 68 48"><path d="M66.52 7.74c-.78-2.93-2.49-5.41-5.42-6.19C55.79.13 34 0 34 0S12.21.13 6.9 1.55c-2.93.78-4.63 3.26-5.42 6.19C.06 13.05 0 24 0 24s.06 10.95 1.48 16.26c.78 2.93 2.49 5.41 5.42 6.19C12.21 47.87 34 48 34 48s21.79-.13 27.1-1.55c2.93-.78 4.64-3.26 5.42-6.19C67.94 34.95 68 24 68 24s-.06-10.95-1.48-16.26z" fill="#FF0000"/><path d="M45 24 27 14v20" fill="white"/></svg>
      </div>
      <span class="nav-logo-text">YouTube</span><span class="nav-logo-sub">Pro</span>
    </a>
  </div>
  <div class="nav-center">
    <form class="search-form" action="/nothing/search" onsubmit="event.preventDefault(); const q=this.querySelector('input').value.trim(); if(q) window.location.href='/?q='+encodeURIComponent(q);">
      <input type="text" placeholder="検索" name="q">
      <button type="submit" class="search-btn">
        <svg viewBox="0 0 24 24"><path d="M20.87 20.17l-5.59-5.59C16.35 13.35 17 11.75 17 10c0-3.87-3.13-7-7-7s-7 3.13-7 7 3.13 7 7 7c1.75 0 3.35-.65 4.58-1.71l5.59 5.59.7-.71zM10 16c-3.31 0-6-2.69-6-6s2.69-6 6-6 6 2.69 6 6-2.69 6-6 6z"/></svg>
      </button>
    </form>
  </div>
  <div class="nav-right">
    <a href="/" class="icon-btn" title="ホーム">
      <svg viewBox="0 0 24 24"><path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z"/></svg>
    </a>
  </div>
</nav>

<div class="channel-banner"></div>

<div class="channel-header-wrap">
  <div class="channel-header">
    <div class="channel-avatar" id="channelAvatar">
      <img id="channelAvatarImg" src="" alt="">
      <span class="avatar-initial" id="avatarInitial">${safeInitialHtml}</span>
    </div>
    <div class="channel-info">
      <div class="channel-title-row">
        <div class="channel-title" id="channelTitle">${safeNameHtml}</div>
        <svg class="verified-badge" id="verifiedBadge" viewBox="0 0 24 24"><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10 10-4.5 10-10S17.5 2 12 2zM10 17l-5-5 1.4-1.4 3.6 3.6 7.6-7.6L19 8l-9 9z"/></svg>
      </div>
      <div class="channel-meta">
        <span id="channelHandle">@${escapeHtml(channelName.toLowerCase().replace(/\s+/g, ''))}</span>
        <span id="subCount"></span>
        <span id="videoCountDisplay"></span>
      </div>
      <div class="channel-description" id="channelDescription"></div>
      <div class="channel-actions">
        <button class="btn-subscribe" id="subscribeBtn" onclick="toggleSubscribe()">チャンネル登録</button>
        <button class="btn-notify" id="notifyBtn" aria-label="通知">
          <svg viewBox="0 0 24 24"><path d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"/></svg>
        </button>
      </div>
    </div>
  </div>
</div>

<div class="channel-tabs-wrap">
  <div class="channel-tabs">
    <div class="tab active">動画</div>
    <div class="tab" onclick="alert('近日公開予定')">再生リスト</div>
    <div class="tab" onclick="alert('近日公開予定')">コミュニティ</div>
  </div>
</div>

<div class="content">
  <div id="videoGrid" class="video-grid"></div>
  <div id="loading" class="loading"><div class="spinner"></div></div>
  <button id="loadMoreBtn" class="load-more" style="display:none;" onclick="loadMore()">もっと見る</button>
</div>

<script>
  const CHANNEL_NAME = ${safeNameJs};
  const initial = ${jsString(initial)};
  let currentPage = 0;
  let isLoading = false;
  let isEnd = false;
  let totalLoaded = 0;
  let channelAvatarUrl = ''; // fetchChannelInfo後に設定される

  // 既存：チャンネル登録管理
  const SUB_KEY = 'subscribed_' + CHANNEL_NAME;
  function updateSubscribeUI() {
    const isSub = localStorage.getItem(SUB_KEY) === 'true';
    const btn = document.getElementById('subscribeBtn');
    const notifyBtn = document.getElementById('notifyBtn');
    if (isSub) {
      btn.textContent = '登録済み';
      btn.classList.add('subscribed');
      if(notifyBtn) notifyBtn.classList.add('show');
    } else {
      btn.textContent = 'チャンネル登録';
      btn.classList.remove('subscribed');
      if(notifyBtn) notifyBtn.classList.remove('show');
    }
  }
  function toggleSubscribe() {
    localStorage.setItem(SUB_KEY, localStorage.getItem(SUB_KEY) !== 'true');
    updateSubscribeUI();
  }

  // 既存：フォーマット関数
  function formatViews(v) {
    if (!v) return '';
    return v.replace('views', '回視聴').replace('ago', '前');
  }
  function formatSubscribers(n) {
    if (!n) return 'チャンネル';
    return n;
  }

  // 動画描画
  function renderVideos(videos) {
    const grid = document.getElementById('videoGrid');
    if (videos.length === 0 && totalLoaded === 0) {
      grid.innerHTML = '<div class="empty">動画が見つかりませんでした</div>';
      return;
    }
    const html = videos.map(v => \`
      <a href="/video/\${v.id}" class="video-card">
        <div class="thumb">
          <img src="https://i.ytimg.com/vi/\${v.id}/mqdefault.jpg" loading="lazy">
          \${v.lengthText ? \`<div class="duration-badge">\${v.lengthText}</div>\` : ''}
        </div>
        <div class="card-meta">
          <div class="card-ch-avatar" style="position:relative;overflow:hidden;">
            <span style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:inherit;">\${initial}</span>
            \${channelAvatarUrl ? \`<img src="\${channelAvatarUrl}" alt="\${CHANNEL_NAME}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;border-radius:50%;" onerror="this.remove()">\` : ''}
          </div>
          <div class="card-info">
            <div class="video-title">\${v.title || ''}</div>
            <div class="video-ch-name">\${CHANNEL_NAME}</div>
            <div class="video-sub">\${formatViews(v.viewCountText) || ''}</div>
          </div>
        </div>
      </a>
    \`).join('');
    grid.insertAdjacentHTML('beforeend', html);
    totalLoaded += videos.length;
    const countDisp = document.getElementById('videoCountDisplay');
    if (countDisp) countDisp.textContent = '動画 ' + totalLoaded + ' 本';
  }

  // 動画取得コア関数
  async function loadVideos() {
    if (isLoading || isEnd) return;
    isLoading = true;
    document.getElementById('loading').style.display = 'flex';
    
    try {
      const res = await fetch(\`/api/channel?name=\${encodeURIComponent(CHANNEL_NAME)}&page=\${currentPage}\`);
      const data = await res.json();
      if (!data.videos || data.videos.length === 0) {
        isEnd = true;
        document.getElementById('loading').innerHTML = '<p style="color:var(--text-sub);padding:20px;">すべての動画を読み込みました</p>';
      } else {
        renderVideos(data.videos);
        currentPage = data.nextPage;
      }
    } catch (e) {
      isEnd = true;
    } finally {
      isLoading = false;
      if (!isEnd) document.getElementById('loading').style.display = 'none';
    }
  }

  // 追加：無限スクロール監視 (Intersection Observer)
  function initInfiniteScroll() {
    const observer = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting) loadVideos();
    }, { rootMargin: '400px' });
    observer.observe(document.getElementById('loading'));
  }

  // 既存：チャンネル情報取得
  async function fetchChannelInfo() {
    try {
      const res = await fetch(\`/api/inv/channel/\${encodeURIComponent(CHANNEL_NAME)}\`);
      const data = await res.json();
      const c = Array.isArray(data) ? data[0] : data;
      if (c) {
        if (c.authorThumbnails?.length) {
          const avatarSrc = c.authorThumbnails[c.authorThumbnails.length-1].url;
          channelAvatarUrl = avatarSrc; // renderVideos で使用
          const img = document.getElementById('channelAvatarImg');
          img.src = avatarSrc;
          img.onload = () => { img.classList.add('loaded'); document.getElementById('avatarInitial').style.display='none'; };
        }
        if (c.description) document.getElementById('channelDescription').textContent = c.description;
        if (c.subCount) document.getElementById('subCount').textContent = c.subCount + ' 人の登録者';
      }
    } catch(e) {}
  }

  // 初期化
  async function init() {
    updateSubscribeUI();
    await fetchChannelInfo();
    await loadVideos(); // 初回20件
    initInfiniteScroll(); // 以降自動
  }
  init();
</script>
</body>
</html>`;
  res.send(html);
});


app.get('/stream/inv/:videoId', async (req, res) => {
    const videoId = req.params.videoId;
    const now = Date.now();

    if (videoCache.has(videoId)) {
        const cached = videoCache.get(videoId);
        if (now < cached.expiry) {
            return res.type('text/plain').send(cached.url);
        }
    }

    const randomUA = userAgents[Math.floor(Math.random() * userAgents.length)];
    
    try {
        const configRes = await fetchWithTimeout("https://raw.githubusercontent.com/woolisbest-honke/min-wlyt-plus/refs/heads/main/assist/inv-check.txt", {}, 3000, streamFetch);
        const extraParams = (await configRes.text()).trim();

        const targetUrl = `https://yt-comp5.chocolatemoo53.com/companion/latest_version?id=${videoId}${extraParams}`;

        const response = await fetchWithTimeout(targetUrl, {
            method: 'GET',
            headers: {
                "User-Agent": randomUA,
                "Accept": "*/*"
            },
            redirect: 'follow'
        }, 4000, streamFetch);

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const finalUrl = response.url;


        videoCache.set(videoId, {
            url: finalUrl,
            expiry: now + 60000
        });

        res.type('text/plain').send(finalUrl);

    } catch (error) {
        console.error('Error fetching the URL:', error.message);
        res.status(500).send('Internal Server Error');
    }
});

app.get("/img/:videoId", (req, res) => {
    const { videoId } = req.params;
    // videoId は URL のパスへ埋め込むため、検証せずに使うと
    // "..%2F..%2F" のような値で意図しないパスへ飛ばせてしまう。
    if (!isValidId(videoId)) return res.status(400).send("Invalid video ID");

    const url = `https://i3.ytimg.com/vi/${videoId}/hqdefault.jpg`;

    const upstreamReq = https.get(url, { timeout: 5000 }, (ytRes) => {
        if (ytRes.statusCode !== 200) {
            res.status(ytRes.statusCode).send("Failed to fetch image");
            return;
        }

        res.setHeader("Content-Type", "image/jpeg");

        // サーバー負荷を軽減するためそのままデータを転送してます
        ytRes.pipe(res);

    }).on("error", (err) => {
        console.error("Image proxy error:", err);
        if (!res.headersSent) res.status(500).send("Proxy error");
    }).on("timeout", () => {
        upstreamReq.destroy(new Error("image timeout"));
    });
});

// Elixir-Network は既存の Wisp (/wisp) を使う /proxy/embed.html をそのまま利用する。
app.get('/stream-network/:videoId', (req, res) => sendLegacyPlayback('elixir-network', req, res));
app.get('/elixir-network/:videoId', (req, res) => sendLegacyPlayback('elixir-network', req, res));

// Youtube-Pro の text/plain 版。JSON API を使わない古いクライアント向け。
app.get('/youtube-pro/:videoId', (req, res) => sendLegacyPlayback('youtube-pro', req, res));

app.get("/abyss.png", (req, res) => {
  const filePath = path.join(__dirname, "img", "abyss.png");
  res.sendFile(filePath);
});



app.get('/get-other/:videoId', async (req, res) => {
    const { videoId } = req.params;

    // 取得元は streamLocalHandlers を使う（以前は未定義の apiHandlers / shuffleArray を
    // 参照しており、呼ぶたびに ReferenceError で 500 になっていた）。
    // 応答の形式（streamUrls の整理や audioUrl の補正）は従来どおり維持する。
    const apiHandlers = streamLocalHandlers;
    const apiOrder = shuffle(Object.keys(apiHandlers));

    let result = null;
    let errors = [];

    for (const apiName of apiOrder) {
        try {
            console.log(`Trying API: ${apiName}`);
            result = await apiHandlers[apiName](videoId);
            if (result) {
                result.provider = apiName;
                break;
            }
        } catch (error) {
            console.error(`❌ ${apiName} failed: ${error.message}`);
            errors.push({ api: apiName, error: error.message });
        }
    }

    if (!result) {
        return res.status(500).json({
            success: false,
            message: "えらー",
            details: errors
        });
    }

    try {
        const seenUrls = new Set();
        if (result.stream_url) seenUrls.add(result.stream_url);

        result.streamUrls = (result.streamUrls || []).filter(s => {
            if (!s.url || seenUrls.has(s.url)) return false;
            seenUrls.add(s.url);
            
            if (s.resolution) {
                s.resolution = String(s.resolution).replace(/ \(.+\)/g, '').trim();
                if (s.fps && s.resolution.endsWith(String(s.fps))) {
                    s.resolution = s.resolution.slice(0, -String(s.fps).length).trim();
                }
            }
            
            if (s.url.includes('.m3u8') || s.url.includes('manifest')) {
                s.container = 'm3u8';
            }
            return true;
        });

        const isInvalid = (url) => !url || url.includes('manifest') || url.includes('.m3u8');
        if (isInvalid(result.audioUrl)) {
            result.audioUrl = '';
            result.audioUrls = [];
        } else {
            result.audioUrls = (result.audioUrls || []).filter(s => !isInvalid(s.url));
        }

        return res.json({
            success: true,
            data: result
        });

    } catch (cleanError) {
        return res.json({
            success: true,
            data: result,
            note: "Cleaning process partially failed"
        });
    }
});

const parseVersion = (value) => {
    // version.json は現在 { "min-wlyt-plus": "1.1.0", "min-tube-pro": "1.4.8" } 形式。
    // 旧形式の { "version": "1.4.8" } も受け付けられるよう両方を見る。
    const raw = typeof value === 'string'
        ? value
        : (value && (value.version || value['min-wlyt-plus'] || value['min-tube-pro'])) || '';
    return String(raw || '').trim();
};

const calculateScore = (v) => {
    const [major, minor, patch] = String(v || '0.0.0').split('.').map((n) => Number(n) || 0);
    return (major * 1000) + (minor * 100) + (patch * 10);
};

app.get('/check-version', async (req, res) => {
    const remoteUrl = 'https://raw.githubusercontent.com/woolisbest-honke/min-wlyt-plus/refs/heads/main/public/raw/version.json';
    const localPath = path.join(__dirname, 'public', 'raw', 'version.json');

    try {
        const [remoteRes, localRaw] = await Promise.all([
            fetchWithTimeout(remoteUrl, {}, 5000),
            fs.promises.readFile(localPath, 'utf8')
        ]);

        if (!remoteRes.ok) throw new Error('Could not reach remote version server');
        
        const remoteData = await remoteRes.json();
        const localData = JSON.parse(localRaw);

        const latestVersion = parseVersion(remoteData);
        const currentVersion = parseVersion(localData);
        if (!latestVersion || !currentVersion) {
            throw new Error('version field is missing');
        }

        const latestScore = calculateScore(latestVersion);
        const currentScore = calculateScore(currentVersion);
        

        const updateDiff = Math.max(0, latestScore - currentScore);


        res.json({
            is_latest: currentScore >= latestScore,
            latest_version: latestVersion,
            current_version: currentVersion,
            updates_count: updateDiff,
            status: "success"
        });

    } catch (error) {
        res.status(500).json({
            status: "error",
            message: error.message
        });
    }
});

const memoryCache = new Map();
// 10分。以前は 10 * 60 * 100 で 60秒しかキャッシュが効かなかった（桁の書き間違い）。
const CACHE_TTL = 10 * 60 * 1000;
const MAX_CACHE_SIZE = 50;      


function setCache(key, value) {
  if (memoryCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = memoryCache.keys().next().value;
    memoryCache.delete(oldestKey);
  }
  memoryCache.set(key, { data: value, timestamp: Date.now() });
}

const isValidId = (id) => /^[a-zA-Z0-9_-]{11}$/.test(id); 
const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";


app.get("/short-check/:id", async (req, res) => {
  const videoId = req.params.id;

  if (!isValidId(videoId)) {
    return res.status(400).json({ error: "Invalid video ID format" });
  }

  try {
    const result = await resolveShortStatus(videoId);
    res.setHeader("Cache-Control", "public, max-age=180, s-maxage=300");
    return res.json(result);
  } catch (error) {
    if (error && error.status === 429) {
      return res.status(429).json({ error: "YouTube rate limit exceeded." });
    }
    return res.status(500).json({ error: "Internal Server Error" });
  }
});


app.get("/api/1-search", async (req, res, next) => {
  const query = req.query.q;
  // ページは 0 以上の整数に丸める（負数は上流でエラーや無限ループの原因になる）。
  const rawStart = Number(req.query.page);
  const startPage = Number.isFinite(rawStart) && rawStart > 0 ? Math.floor(rawStart) : 0;

  if (!query) {
    return res.status(400).json({ error: "Query required" });
  }

  try {
    const maxPages = 5;
    let foundVideo = null;

    for (let page = startPage; page < startPage + maxPages; page++) {
      const results = await yts.GetListByKeyword(query, false, 20, page);

      const items = Array.isArray(results?.items) ? results.items : [];

      for (const item of items) {
        const id = String(item?.id || "");

        if (id.startsWith("UC")) continue;

        foundVideo = item;
        break;
      }

      if (foundVideo) break;
    }

    if (!foundVideo) {
      return res.status(404).json({ error: "Video not found" });
    }

    res.json(foundVideo);

  } catch (err) {
    next(err);
  }
});

/**
 * proxy/
 * ├── uv/ (sw.js, uv.bundle.js, etc.)
 * └── prxy/
 *     ├── baremux/ (index.js, worker.js, etc.)
 *     ├── epoxy/ (index.js, etc.)
 *     ├── libcurl/ (index.js, etc.)
 *     └── register-sw.mjs
 */
app.use('/proxy', express.static(PROXY_DIR));
app.use('/uv', express.static(path.join(PROXY_DIR, 'uv')));
app.use('/prxy', express.static(path.join(PROXY_DIR, 'prxy')));

app.use((req, res, next) => {
    if (res.headersSent) return next();

    const targetPath = path.join(PROXY_DIR, req.path);
    const normalizedPath = path.normalize(targetPath);

    if (!normalizedPath.startsWith(PROXY_DIR)) {
        return next();
    }

    if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isFile()) {
        return res.sendFile(targetPath);
    }

    next();
});

app.use((req, res) => res.status(404).sendFile(path.join(__dirname, "public", "error.html")));
app.use((err, req, res, next) => {
  res.status(500).sendFile(path.join(__dirname, "public", "error.html"));
});

// HTTP リクエストの紐付け
server.on('request', (req, res) => {
  app(req, res);
});

// Wisp WebSocket 処理（自前Wispサーバー）
server.on('upgrade', (req, socket, head) => {
  if (req.url.endsWith('/wisp/') || req.url.startsWith('/wisp')) {
    if (wispServer && wispServer.server && typeof wispServer.server.routeRequest === 'function') {
      wispServer.server.routeRequest(req, socket, head);
    } else {
      socket.end();
    }
  } else {
    socket.end();
  }
});

server.listen(port, '0.0.0.0', () => console.log(`Server is running on port ${port}`));
