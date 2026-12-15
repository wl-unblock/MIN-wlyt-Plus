'use strict';

/**
 * 動画サーバーごとの再生 URL を組み立てる共通モジュール。
 *
 * 役割:
 *   googlevideo        : StreamResolver が解決した direct stream URL
 *   youtube-nocookie   : youtube-nocookie.com の埋め込み
 *   youtubeedu-kahoot  : edu/1.txt のパラメータを毎回取得して youtubeeducation.com に埋め込む
 *   youtubeedu-scratch : edu/2.txt のパラメータを毎回取得して youtubeeducation.com に埋め込む
 *   dl-pro             : getlate.dev リダイレクトから direct stream URL を取得
 *   youtube-pro        : 上記すべて + Elixir を優先度順に評価し、最初に使える方式を採用
 *   elixir-network     : 既存の Wisp (/wisp) 経由の /proxy/embed.html
 *
 * ここでは自己 HTTP 呼び出しをしない。詳細は docs/video-playback-design.md。
 */

const EDU_PARAM_URLS = Object.freeze({
  kahoot: 'https://raw.githubusercontent.com/wista-api-project/auto/refs/heads/main/edu/1.txt',
  scratch: 'https://raw.githubusercontent.com/wista-api-project/auto/refs/heads/main/edu/2.txt',
});

const EDU_EMBED_ORIGIN = 'https://www.youtubeeducation.com/embed/';

/**
 * 直近に取得成功した edu パラメータ（mode -> params）。
 * 仕様どおり毎回 no-store で取得しつつ、GitHub raw が一時的に落ちているときだけ
 * 最後に取れた値で再生を継続するための保険。
 */
const lastEduParams = new Map();

function clearEduParamCache() {
  lastEduParams.clear();
}

/** 埋め込み URL かどうか。URL の見た目で video / iframe を決めるための共通判定。 */
function isEmbedPlaybackUrl(url) {
  return typeof url === 'string' && url.includes('embed');
}

function playbackTypeOf(url) {
  return isEmbedPlaybackUrl(url) ? 'iframe' : 'video';
}

function buildNocookieUrl(videoId) {
  return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?autoplay=1`;
}

function buildElixirUrl(videoId, baseUrl) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  return `${base}/proxy/embed.html#https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}`;
}

/**
 * edu/*.txt の内容を埋め込み用クエリへ正規化する。
 * 現行ファイルは &amp; を含むプレーンテキストだが、旧形式の JSON も受け付ける。
 */
function normalizeEduParams(raw) {
  let text = String(raw == null ? '' : raw).trim();
  if (!text) return '';

  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && typeof parsed.params === 'string') {
      text = parsed.params;
    }
  } catch (e) {
    // プレーンテキストが通常形式
  }

  text = text
    .replace(/&amp;/gi, '&')
    .replace(/&#38;/gi, '&')
    .replace(/&#x26;/gi, '&')
    .trim();

  if (!text) return '';
  return text.startsWith('?') || text.startsWith('&') ? text : `?${text}`;
}

function buildEduUrl(videoId, params) {
  return `${EDU_EMBED_ORIGIN}${encodeURIComponent(videoId)}${normalizeEduParams(params)}`;
}

/**
 * パラメータを毎回取得する。キャッシュはしない（no-store + no-cache ヘッダ付き）。
 */
async function fetchEduEmbedUrl(mode, videoId, { fetchImpl, timeout = 2500 } = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl is required');
  const paramUrl = EDU_PARAM_URLS[mode];
  if (!paramUrl) throw new Error(`Unknown edu mode: ${mode}`);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetchImpl(paramUrl, {
      method: 'GET',
      cache: 'no-store',
      headers: {
        Accept: 'text/plain, application/json',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        'User-Agent': 'Mozilla/5.0',
      },
      signal: controller.signal,
    });
    if (!res || !res.ok) throw new Error(`edu params HTTP ${res ? res.status : 'no response'}`);
    const raw = await res.text();
    const params = normalizeEduParams(raw);
    if (!params) throw new Error('edu params were empty');
    lastEduParams.set(mode, params);
    return buildEduUrl(videoId, params);
  } catch (error) {
    // 取得に失敗しても、直近の成功値があれば再生を止めない（毎回取得の仕様は維持）。
    const cached = lastEduParams.get(mode);
    if (cached) return buildEduUrl(videoId, cached);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function option(mode, source, value) {
  const data = value && typeof value === 'object' ? value : { url: value };
  const url = String(data.url || '').trim();
  if (!url) return null;
  const built = { mode, source, url, type: playbackTypeOf(url) };
  if (data.audioUrl) {
    built.audioUrl = data.audioUrl;
    built.separateAudio = true;
  }
  return built;
}

/**
 * Youtube-Pro 用: 全方式を並列に試し、優先度順で最初に取れたものを返す。
 * 優先度は「余計な埋め込み層が少なく、再生が安定する」順。
 */
async function selectBestPlayback(videoId, {
  baseUrl = '',
  fetchImpl,
  resolveGooglevideo,
  resolveDlPro,
  resolveAceThinker,
  resolveFreemake,
  timeout = 2500,
  deadline = 8000,
} = {}) {
  const candidates = [
    {
      mode: 'googlevideo',
      source: 'googlevideo',
      run: async () => (typeof resolveGooglevideo === 'function' ? resolveGooglevideo() : ''),
    },
    {
      mode: 'dl-pro',
      source: 'dl-pro',
      run: async () => (typeof resolveDlPro === 'function' ? resolveDlPro() : ''),
    },
    {
      mode: 'acethinker',
      source: 'acethinker',
      run: async () => (typeof resolveAceThinker === 'function' ? resolveAceThinker() : ''),
    },
    {
      mode: 'freemake',
      source: 'freemake',
      run: async () => (typeof resolveFreemake === 'function' ? resolveFreemake() : ''),
    },
    {
      mode: 'youtubeedu-kahoot',
      source: 'edu/1.txt',
      run: () => fetchEduEmbedUrl('kahoot', videoId, { fetchImpl, timeout }),
    },
    {
      mode: 'youtubeedu-scratch',
      source: 'edu/2.txt',
      run: () => fetchEduEmbedUrl('scratch', videoId, { fetchImpl, timeout }),
    },
    {
      mode: 'youtube-nocookie',
      source: 'youtube-nocookie',
      run: async () => buildNocookieUrl(videoId),
    },
    {
      mode: 'elixir-network',
      source: 'wisp',
      run: async () => buildElixirUrl(videoId, baseUrl),
    },
  ];

  // 全候補を並列に走らせつつ、締切までに取れた中で優先度の高い方式を返す。
  // serverless (Vercel 等) の関数タイムアウト前に必ず応答を返すための全体締切。
  const results = new Array(candidates.length);
  let pending = candidates.length;
  let notifyDone;
  const allDone = new Promise((resolve) => { notifyDone = resolve; });
  candidates.forEach((candidate, index) => {
    Promise.resolve()
      .then(() => candidate.run())
      .then((value) => { results[index] = { status: 'fulfilled', value }; })
      .catch((error) => { results[index] = { status: 'rejected', reason: error }; })
      .finally(() => {
        pending -= 1;
        if (pending === 0) notifyDone();
      });
  });

  let timer = null;
  try {
    if (pending) {
      await Promise.race([
        allDone,
        new Promise((resolve) => { timer = setTimeout(resolve, deadline); }),
      ]);
    }
  } finally {
    if (timer) clearTimeout(timer);
  }

  for (let i = 0; i < results.length; i += 1) {
    if (!results[i] || results[i].status !== 'fulfilled') continue;
    const built = option(candidates[i].mode, candidates[i].source, results[i].value);
    if (built) return built;
  }
  return null;
}

module.exports = {
  EDU_PARAM_URLS,
  EDU_EMBED_ORIGIN,
  isEmbedPlaybackUrl,
  playbackTypeOf,
  buildNocookieUrl,
  buildElixirUrl,
  buildEduUrl,
  normalizeEduParams,
  fetchEduEmbedUrl,
  clearEduParamCache,
  selectBestPlayback,
};
