# 動画再生方式の構成と処理の流れ

## 目的

動画サーバーごとの役割を 1 か所に集約し、`/video/:id` の初期描画とメニュー切替が同じ再生ロジックを使うようにする。

## 全体構成

| レイヤ | ファイル | 役割 |
|---|---|---|
| 共通ロジック | `lib/playback-modes.js` | 各方式の URL 生成、edu パラメータ取得、Youtube-Pro の最適選択。自己 HTTP は呼ばない。 |
| ストリーム解決 | `lib/stream-resolver.js` | Min-Tube API / sia-dl / Invidious / Piped / Rapid / ai-fetch をレースし、URL 検証を通った direct URL を返す。 |
| 登録・ルート | `index.js` | `/api/playback/:mode/:videoId` と互換ルートを登録。リクエストから base URL を作り、共通ロジックへ渡す。 |
| クライアント | `/video/:id` のインライン JS | 共通 API の `{ url, type }` を受け取り、`type=video` なら `<video>`、`type=iframe` なら `<iframe>` を描画。 |
| Wisp | `server.on('upgrade')` + `/proxy/embed.html` | Elixir-Network の土台。既存の `/wisp` をそのまま利用する。 |

## 動画サーバーの役割

| メニュー名 | mode | 再生内容 | URL / 取得元 |
|---|---|---|---|
| Googlevideo | `googlevideo` | 解決済み direct stream URL | `StreamResolver.resolve()` の `stream_url` |
| Youtube-nocookie | `youtube-nocookie` | nocookie 埋め込み | `https://www.youtube-nocookie.com/embed/<id>?autoplay=1` |
| YoutubeEdu-Kahoot | `youtubeedu-kahoot` | 教育用埋め込み | `edu/1.txt` のパラメータを毎回取得 |
| YoutubeEdu-Scratch | `youtubeedu-scratch` | 教育用埋め込み | `edu/2.txt` のパラメータを毎回取得 |
| DL-Pro | `dl-pro` | direct stream URL 取得 | まず `getlate.dev` のリダイレクト先。403/タイムアウト時は `StreamResolver` の direct URL にフォールバック。`/360/:id` は互換別名 |
| Youtube-Pro | `youtube-pro` | 全方式から最適な 1 つを選択 | 下記「選択順序」を参照 |
| Elixir-Network | `elixir-network` | Wisp 経由の埋め込み | `/proxy/embed.html#https://www.youtube-nocookie.com/embed/<id>` |

## 処理の流れ

### 1. 初期表示

1. `/video/:id` が `StreamResolver.resolve()` で direct stream URL を解決する。候補 URL は Range リクエストで実際に再生可能か検証してから採用する。
2. 保存済み `playbackMode` は使わず、常に `<video src="...">` をサーバー側で描画する。別音声トラックがあれば `data-audio-src` を付けて同期再生する。
3. 初期解決が一時的に失敗してプレースホルダになった場合、クライアントが `/api/playback/googlevideo/:id` を再取得して `<video>` を差し込む。
4. メニュー選択後の切替だけが共通再生 API を呼ぶ。

### 2. メニュー切替

1. `changeServer(serverName, endpointPath)` が `/api/playback/:mode/:id` を `cache: 'no-store'` で fetch する。
2. サーバーは `{ mode, source, url, type, audioUrl?, separateAudio? }` を返す。
3. クライアントは `type` を見て `<video>` か `<iframe>` を組み立てる。
   - `type=video`: direct stream URL。`separateAudio` があれば音声を同期再生する。
   - `type=iframe`: edu / nocookie / Elixir の埋め込み。
4. 旧 `text/plain` ルートを呼ぶ古いクライアントも、URL だけを受け取って従来どおり動く。

### 3. Youtube-Pro の選択順序

`selectBestPlayback()` が全候補を並列に評価し、優先度順で最初に URL が取れた方式を返す。

1. `googlevideo`（余計な埋め込み層なし・最優先）
2. `dl-pro`（direct stream URL）
3. `youtubeedu-kahoot`（`edu/1.txt`）
4. `youtubeedu-scratch`（`edu/2.txt`）
5. `youtube-nocookie`
6. `elixir-network`（Wisp 経由の最終保険）

「最適」は再生品質と依存の少なさを基準にした優先度であり、ブラウザ側の実際のロード成功を保証するものではない。

## edu パラメータ

- 取得元は固定で、環境変数は使わない。
  - Kahoot: `https://raw.githubusercontent.com/wista-api-project/auto/refs/heads/main/edu/1.txt`
  - Scratch: `https://raw.githubusercontent.com/wista-api-project/auto/refs/heads/main/edu/2.txt`
- 毎回 fetch する。`cache: 'no-store'` と `Cache-Control: no-cache` を付与し、アプリ内キャッシュも使わない。
- 現行ファイルは `&amp;` を含むプレーンテキストなので `&` へ復号する。旧形式の `{ "params": "..." }` も受け付ける。
- 生成 URL: `https://www.youtubeeducation.com/embed/<id><params>`

## 互換ルート

新しいクライアントは `/api/playback/:mode/:videoId` を使う。以下は既存利用者向けの別名で、同じ共通ロジックを呼ぶ。

| 互換ルート | mode |
|---|---|
| `/360/:id`, `/dl-pro/:id` | `dl-pro` |
| `/kahoot-edu/:id` | `youtubeedu-kahoot` |
| `/scratch-edu/:id` | `youtubeedu-scratch` |
| `/nocookie/:id` | `youtube-nocookie` |
| `/youtube-pro/:id` | `youtube-pro` |
| `/stream-network/:id`, `/elixir-network/:id` | `elixir-network` |

`/pro-stream/:id` は旧 UI の HTML ページとして残している。メニューからは使わない。

## 検証

```bash
npm test
```

`test/playback-modes.test.js` がパラメータ取得方式と優先選択、`test/video-page.test.js` がメニューの API 接続、`test/stability.test.js` がルート配線を検証する。
