# ストリーム取得の設計（serverless / IP BAN 環境）

## 対象範囲

| ファイル | 役割 |
|---|---|
| `index.js` | ストリーム取得元の実体を関数化。`StreamResolver` へローカル取得元として渡す。ストリーム用 fetch はメタデータと同じプロキシプールを使用。検索(Wista)のみ直接 fetch を維持。Invidious 取得元を追加。 |
| `lib/stream-resolver.js` | 取得元に `run`（同一プロセス関数）を追加。HTTP の取得元と同じティア／ヘッジ／中断／キャッシュのレースに載せる。`normalizeInvidiousVideo()` / `normalizePipedVideo()` / `normalizeAceThinkerVideo()` / `normalizeFreemakeVideo()` で直接 URL を抽出。 |
| `lib/provider-health.js` | 取得元ごとのサーキットブレーカー（10分以内5回失敗で30分ブロック）。 |
| `lib/playback-modes.js` | 再生モードごとの URL 生成、edu パラメータの毎回取得＋失敗時フォールバック、Youtube-Pro の優先度選択。 |
| `lib/proxy-tunnel.js` | `http:` 取得元に `http.Agent` を選択。意図的な中断でプロキシを冷却しない。 |
| `test/stream-resolver.test.js` | ローカル取得元・親シグナル中断・Invidious 正規化の回帰テスト。 |
| `test/providers-acethinker-freemake.test.js` | AceThinker / Freemake 正規化、取得元登録、サーキットブレーカーの回帰テスト。 |
| `test/proxy-tunnel.test.js` | 中断時の冷却抑止・`http:` 取得元の回帰テスト。 |
| `test/stability.test.js` | 自己 HTTP がないこと、プロキシ配線の静的検証。 |

## 背景（コミット履歴）

| コミット | 変更 | 今回の対応との関係 |
|---|---|---|
| `014949d` | InnerTube 直結のメタ高速経路を追加 | ストリームは明示的に対象外。プロキシはメタ専用だった。 |
| `ed0b7c3` | ストリーム取得の並列化 | 取得元を `baseUrl + /sia-dl`, `/rapid`, `/ai-fetch` という **自身への HTTP** として定義。 |
| `f8761fd` | レースのヘッジ／敗者中断を最適化 | 自己 HTTP の往復は残ったまま。 |
| `4b4dbce` / `6278505` | プロキシ経由取得と自動ローテーション | `ytFetch`（メタデータ専用）にのみ配線され、ストリームは素の `fetch` のまま。 |

## 期待する動作

1. **Vercel / Render / Railway のコールドスタート**
   - `/video/:id` は API 一覧の更新を最大 1 秒だけ待ち（`resolveApiList()`）、取得元が空のままレースを始めない。
   - ストリーム取得は同一プロセス内の関数（`sia-dl` / `rapid` / `ai-fetch`）を呼ぶため、自分自身の公開 URL への HTTP 往復が発生しない。Host ヘッダや `x-forwarded-proto` に依存せず、コールドスタート余分なインボケーションも増えない。
   - ショート判定（`/short-check/:id` 相当）も直接関数呼び出し＋プロキシ fetch に変更したため、`/video/:id` から自身の API を叩かない。

2. **IP BAN 環境**
   - `streamFetch` は `ytFetch.pool`（`YT_META_PROXY` / 自動取得リスト / `HTTPS_PROXY`）を共有し、`https:` の外部取得元をプロキシ経由で叩く。
   - 検索（`wistaSearch`）は ban 下でも到達できるため、従来どおり直接 `fetch` を使う（`SEARCH_ONLY_BEGIN` ブロックは変更しない）。
   - レースで負けた取得元の中断（AbortError）はプロキシの故障として数えない。これにより、勝つたびに別プロキシが冷却されて使えるプロキシが枯れる問題を防ぐ。

3. **Invidious / Piped 保険経路**
- Invidious 一覧は `lib/stream-resolver.js` の `INVIDIOUS_BASES` にコード内固定（環境変数なし）。先頭は `https://yt.chocolatemoo53.com/`、2番目は実応答確認済みの `https://invidious.ducks.party/`、以降は既存 `all_instance.txt` 由来の候補を計45件格納。
- Piped 一覧は同じく `PIPED_BASES` に19件固定。先頭は実応答確認済みの `https://pipedapi.ducks.party` と `https://pipedapi.treffler.cloud`。
- 主系（Min-Tube API / sia-dl）が 300ms 以内に答えれば発射しない。主系が失敗した場合、Invidious を300msから50msずつ、Piped を450msから50msずつ発射する。
  - Invidious: `/api/v1/videos/:id` の `formatStreams` または `adaptiveFormats` から直接 URL を取り出す。
  - Piped: `/streams/:id` の `videoStreams`（muxed 優先）と `audioStreams` から直接 URL を取り出す。
  - 映像と音声が別トラックの場合は `separateAudio` と `audioUrl` を返し、クライアント側で `<video>` と音声を同期再生する。
  - 実確認例（2026-12-15）: Invidious は映像・音声とも `*.googlevideo.com` で HTTP 206、Piped は `piped-proxy.ducks.party` / `pipedproxy.treffler.cloud` から MP4 を取得できた。

3.5 **AceThinker / Freemake 内部 API（2026-12-15 追加）**
- **AceThinker**
  - API 一覧は `https://raw.githubusercontent.com/toka-kun/Education/refs/heads/main/apis/AceThinker/yes.json` を1時間キャッシュで取得し、失敗時は期限切れキャッシュ→既定 `https://api.acethinker.ai/downloader` にフォールバックする（1分後に再取得）。
  - 各ベースの `/api/getip.php` を fire-and-forget で叩いた後、`/api/dlapinewv2.php?url=https://www.youtube.com/watch?v=<id>` から `res_data.formats` を取得する。
  - `normalizeAceThinkerVideo()`: `acodec` / `vcodec` が両方 'none' でない muxed を優先し、無ければ映像のみ + 音声のみを `separateAudio` / `audioUrl` として返す。`highstreamUrl` は最高画質の映像 URL。
  - 実測: `formats` 12件（360p 統合 / 144p〜2160p 映像のみ / 140・249・250・251 音声のみ）を確認。URL は発行元の状態により Range が 403 になることがあるため、既存の URL 検証で落として次へ進む。
- **Freemake**
  - `https://downloader.freemake.com/api/videoinfo/<id>?atn=1` にブラウザ相当のヘッダー（`Origin` / `Referer` / `X-Processing-Id` / `X-User-Id` など）を付けて GET する。
  - `normalizeFreemakeVideo()`: `qualities[]` の itag 18 を統合として優先し、無ければ `audioBitrate === 0` を映像のみ、それ以外（itag 18 を除く）を音声のみとして分離。音声は m4a / 高ビットレートを優先。
  - 実測: `qualities` 4件（itag 137/136/134 映像のみ + itag 140 128kbps 音声）で、映像と音声の両方が `googlevideo.com` の Range 206 を返すことを確認。
  - metrics / OPTIONS は付けなくても GET が成功することを確認したため、レイテンシを増やさないよう GET のみ行う。

3.6 **取得元ヘルス（サーキットブレーカー）**
- `lib/provider-health.js` が取得元ごとに「10分以内に5回失敗で30分ブロック」を管理する（wkt-Plus の `server/wakame.js` の方式を移植）。
- `StreamResolver` はブロック中の取得元を発射せず、成功で失敗カウントを1つ下げ、勝者決定後に abort された敗者は失敗として数えない。
- `/api/stream-status` で `stats.byProvider` と `health`（fails / blocked / lastError など、認証情報なし）を確認できる。

3.7 **保存とフォールバック UI**
- `GET /download/:videoId` は videoId から解決した直リンクだけをストリーム転送し、`Content-Disposition: attachment` を付ける（任意 URL を受け取らないので SSRF にならない）。
- 動画ページで direct URL が取れなかった場合、プレイヤー内に `Youtube-Pro` / `YoutubeEdu-Kahoot` / `YoutubeEdu-Scratch` / `Youtube-nocookie` / `Elixir-Network` への切替ボタンを表示する（wkt-Plus のエラー画面のサーバー一覧相当）。
- 再生メニューに `AceThinker` / `Freemake` を追加し、`/api/playback/acethinker/:id` と `/api/playback/freemake/:id` から単体でも選べる。`Youtube-Pro` の候補は `googlevideo → dl-pro → acethinker → freemake → edu(1.txt/2.txt) → nocookie → elixir`。

4. **URL 検証と復旧**
   - `StreamResolver` は候補 URL を採用する前に `probeStreamUrl()` で `Range: bytes=0-1023` を送り、2xx かつ `video/*` / `audio/*` 系の応答であることを確認する。Min-Tube API が返す URL が生成元 IP に紐づいて 403 になるケースを除外するため。
   - 映像と音声が別トラックの場合は両方を並列検証する。検証で落ちた取得元は失敗扱いになり、次の取得元へ進む。
   - 全体締切は 12000ms、取得元タイムアウトは 5000ms。
   - `streamFetch` は死んだプロキシで失敗した場合、同じリクエストを direct 接続で1回再試行する（`createDirectFallbackFetch`）。
   - プロキシが「CONNECT を受け付けるが応答しない」場合、`fetchWithAbort()` がタイムアウトで `signal` を abort してからフォールバックに到達する。abort 済みの signal を再利用すると `The user aborted a request.` になるため、direct 再試行では signal を捨てて新しい `AbortController`（`retryTimeout: 6000`）を作る。レース敗者 (`streamRaceCancel`) とクライアント切断 (`clientDisconnect`) は再試行しない。
   - `youtube-pro` は全候補を並列に走らせつつ全体締切 8000ms で応答を返す。遅い取得元が残っていても Vercel の関数タイムアウト前に、その時点で得られた中で優先度の高い方式を採用する。
   - `/healthz` は `VERCEL_GIT_COMMIT_SHA` を `commit` として返す。push 後の自動デプロイがどのコミットを配信しているか確認できる。
   - googlevideo URL が IP バインドで 403 のときは、ホストを `redirector.googlevideo.com` に差し替えて再検証し、再生できた場合だけその URL を採用する（`withGooglevideoRedirector()`）。
   - 初期描画が一時的に失敗してプレースホルダになった場合、クライアントが `/api/playback/googlevideo/:id` を再取得して `<video>` を差し込む。

5. **既存の性質（維持）**
   - ティア（PRIMARY / INVIDIOUS / SECONDARY / EMBED）、600ms ヘッジ、Rapid の即時フォールバック、敗者の中断、single-flight、TTL キャッシュは維持する。
   - `http:` の Min-Tube API 一覧は `http.Agent` を使う（`https.Agent` を渡すと node-fetch が即失敗していた）。

## 環境変数

- 既存の `YT_META_PROXY` / `YT_META_PROXY_AUTO` / `YT_META_PROXY_SOURCES` / `YT_META_TLS_REJECT` をそのままストリームにも利用する。
- Invidious / Piped インスタンスは環境変数で受け取らず、`INVIDIOUS_BASES` / `PIPED_BASES` に固定する。
- AceThinker の API 一覧 URL は `ACETHINKER_LIST_URL`、既定ベースは `ACETHINKER_BASES`、Freemake は `FREEMAKE_BASE` に固定する。

## 検証

```bash
npm ci
npm test
```

`test/stability.test.js` が自己 HTTP の残存と Invidious / Piped 配線、`test/stream-resolver.test.js` がローカル取得元のレース参加と Invidious / Piped 正規化、`test/providers-acethinker-freemake.test.js` が AceThinker / Freemake 正規化・取得元登録・サーキットブレーカー、`test/proxy-tunnel.test.js` が中断時の冷却抑止を検証する。

実 API 確認（2026-12-15）:
- `GET /api/playback/freemake/dQw4w9WgXcQ` → 200 / `source=freemake` / `separateAudio=true` / 1135ms
- `GET /api/playback/googlevideo/dQw4w9WgXcQ`（Min-Tube API 一覧を空にして主系を落とした条件）→ 200 / 3494ms
- `GET /api/playback/acethinker/dQw4w9WgXcQ` → 上流 URL の状態により 502（検証失敗）または 200（検証成功）を確認
- `GET /download/dQw4w9WgXcQ` → 200 / `video/mp4` / `Content-Disposition: attachment` / 先頭チャンク受信確認
- `GET /api/stream-status` → 200 / 取得元統計とヘルス情報を返却

デッドプロキシ再現検証（2026-12-15）:
- `YT_META_PROXY=http://127.0.0.1:18081`（CONNECT を受け付けるが応答しないプロキシ）でアプリを起動。
- 修正前は `/api/playback/freemake/:id` と `/api/playback/acethinker/:id` が 502 `The user aborted a request.` だった。
- 修正後は同条件で `googlevideo` / `dl-pro` / `youtube-nocookie` / `youtubeedu-kahoot` / `youtubeedu-scratch` / `acethinker` / `freemake` / `youtube-pro` / `elixir-network` の9方式すべてが 200 を返却。
- `test/proxy-tunnel.test.js` に「abort 済み signal を再利用せず新しい signal で direct 再試行する」回帰テストを追加。
