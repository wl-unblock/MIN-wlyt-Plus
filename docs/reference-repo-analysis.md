# 参考リポジトリ調査と改善一覧

調査日: 2026-12-15
調査対象:
- https://github.com/kuru-bana/Choco-Tube-Plus
- https://github.com/toka-kun/wkt-Plus

現在のプロジェクト（MIN-wlyt-Plus）を両リポジトリの設計・実装から学び、機能面・設計面・使い勝手の面で強化するための調査結果と実施内容をまとめる。

---

## 1. Choco-Tube-Plus の調査

### 1.1 コード構成

| パス | 役割 |
|---|---|
| `main.py` | FastAPI エントリ。ルーター登録、認証ミドルウェア、GZip、静的キャッシュ、SPA フォールバック |
| `core.py` | 共有 HTTP クライアント、keepalive、テンプレート、プロキシ応答キャッシュ、in-flight 重複排除、Invidious 一覧取得、Innertube 補完 |
| `routers/videos/watch.py` | 動画視聴、ストリーム API（rapid / zernio / sia）、edu パラメータ、文字起こし、Piped 動画情報フォールバック |
| `routers/videos/download.py` | 直リンクのストリーミングダウンロード |
| `routers/videos/{search,channel,shorts}.py` | 検索・チャンネル・ショート |
| `routers/proxy/*` | プロキシ・サムネイル |
| `routers/tool/*` | ツール系（YouTube 埋め込み、ゲーム、プロキシ） |
| `templates/*` | Jinja2 テンプレート、静的 CSS/JS |
| `innertube_index.js` | youtubei.js を使う別プロセスの Innertube API サーバー |

### 1.2 アーキテクチャと設計思想

- **ルーター分割**: 機能ごとに FastAPI の `APIRouter` を分け、`main.py` は配線だけを行う。
- **単一の共有 HTTP クライアント**: `httpx.AsyncClient` を lifespan で生成し、タイムアウト・接続プールを統一。keepalive でコールドスタートを防ぐ。
- **取得元の正規化**: 複数の内部 API の応答を、Invidious 互換の `formatStreams` / `adaptiveFormats` 形式に揃えて返す。フロントは取得元を意識しない。
- **キャッシュと重複排除**: プロキシ応答にエンドポイント別 TTL（video 180s、search 60s など）とサイズ上限（150件）を設定。`_proxy_inflight` で同時リクエストを1本に集約。
- **インスタンス一覧の動的取得**: GitHub raw の Invidious 一覧を TTL 付きで取得し、失敗時は期限切れキャッシュを使う。
- **認証と公開範囲**: 認証ミドルウェアで公開パスを明示し、それ以外はログインへリダイレクト。
- **パフォーマンス**: 静的ファイルは内容ハッシュでキャッシュバスト、`GZipMiddleware`、静的アセットに `Cache-Control: public, max-age=86400`。

### 1.3 ストリーム取得の実装

| エンドポイント | 内容 |
|---|---|
| `/api/rapidstream/:id` | RapidAPI のキーを複数持ち、429/5xx で次のキーへローテーション。`_ny()` で formats/adaptiveFormats を正規化。 |
| `/api/zerniostream/:id` | リダイレクト先 URL を取得し 60 秒キャッシュ。`/all` で複数 format を並列取得。 |
| `/api/siastream/:id` | Sia の JSON を `muxed` / `videoOnly` / `audioOnly` / `m3u8` に正規化し 60 秒キャッシュ。 |
| `/api/edu-params` | 複数の edu パラメータ JSON を並列取得し 30 分キャッシュ。 |

- **正規化の工夫**: 取得元ごとにバラバラな形式（RapidAPI / Zernio / Sia）を `formatStreams` / `adaptiveFormats` に統一し、`_source` で取得元を記録。
- **ライブ対応**: Sia の `m3u8.list` を HLS ストリームとして `formatStreams` に追加。
- **エラーハンドリング**: 各取得元で例外を捕まえて `{error}` + 502/500 を返し、上位で次の取得元へフォールバック。
- **Piped フォールバック**: Piped の動画情報を Invidious 形式に変換する `_piped_to_invidious()` を持つ。

---

## 2. wkt-Plus の調査

### 2.1 コード構成

| パス | 役割 |
|---|---|
| `server.js` | Express エントリ。セキュリティミドルウェア、ログインゲート、ルーティング、YouTube クライアントのウォームアップ |
| `server/wakame.js` | ストリーム取得の取得元実装（Invidious / siawaseok / rapidapi / AceThinker / Freemake / Min-Tube2）とインスタンスヘルス管理 |
| `server/youtube.js` | youtubei.js クライアントのシングルトン管理、検索・チャンネル・再生リスト・サムネイルプロキシ変換 |
| `controllers/tube/getvideo.js` | 動画ページ。メモリキャッシュ、同時リクエスト集約、CDN キャッシュヘッダー、エラー画面 |
| `controllers/tube/youtube.js` | edu パラメータの複数定義、Default キー選択、1時間キャッシュ＋失敗時1分キャッシュ |
| `routes/wakametube.js` | `/wkt` 配下のルーティング、検索フォールバック（`/s` → `/ss`）、バージョン確認 |
| `views/*` | EJS テンプレート |

### 2.2 設計思想と実装上の工夫

- **取得元の抽象化**: `getYouTube(videoId, apiType)` が取得元名で分岐し、すべて `{ audioUrls, streamUrls }` に正規化して返す。
- **インスタンスのペナルティ管理**: 10分以内に5回タイムアウトしたインスタンスを30分ブロック。成功で失敗カウントを1つ減らす。取得順はシャッフル。
- **API ごとの TTL**: Invidious / AceThinker / Min-Tube2 は約6時間、Freemake / Sia / Rapid は10分。メモリキャッシュの確認順も定義。
- **同時リクエスト集約**: `activeRequests` に Promise を登録し、F5 連打でも上流へ1回だけ問い合わせる。
- **CDN キャッシュ**: 使用した取得元の TTL に合わせて `Cache-Control: public, s-maxage=..., stale-while-revalidate=30` を設定。
- **エラー画面**: 取得失敗時はサーバー一覧を表示し、ユーザーが別サーバーで再試行できる。
- **youtubei.js クライアント管理**: 準備処理を Promise で共有し、プラットフォーム別の待機上限（Netlify 57s / Vercel 297s / 常駐 20s）を設定。失敗時は次のアクセスで再試行、起動時にウォームアップ。
- **セキュリティ**: `Sec-Fetch-Site` / `Origin` でクロスサイトの非ナビゲーション要求を拒否。未ログインはページ遷移なら302、API なら401。
- **バージョン確認**: リモートの `version.json` と比較して更新通知を表示。

### 2.3 AceThinker の実装（`server/wakame.js`）

- API 一覧を `https://raw.githubusercontent.com/toka-kun/Education/refs/heads/main/apis/AceThinker/yes.json` から1時間キャッシュで取得。
- インスタンスをシャッフルし、`isBlocked()` のものを除外して順に試す。
- `base` を `.../downloader` に正規化。
- `getip.php`（`X-Requested-With: XMLHttpRequest`）を事前に呼ぶ（失敗しても続行）。
- `dlapinewv2.php?url=https://www.youtube.com/watch?v=<id>` をブラウザ相当ヘッダーで GET。
- `res_data.formats` から統合 / 映像のみ / 音声のみを分類。音声は `filesize * 8 / duration` から kbps を算出。
- タイムアウトは `recordTimeout()` に記録し、`MAX_TIME` を超えたら打ち切り。

### 2.4 Freemake の実装（`server/wakame.js`）

- `https://downloader.freemake.com/api/videoinfo/<id>?atn=1` にブラウザ相当のヘッダー（`Origin`, `Referer`, `X-Processing-Id`, `X-User-Id`, `X-Session-Id`, `X-CF-Country` など）を付けてアクセス。
- metrics POST 2回と OPTIONS を送ってから GET する（本プロジェクトでは GET のみで成功することを実測したため省略）。
- `qualities[]` から itag 18 を統合、`audioBitrate === 0` を映像のみ、それ以外を音声のみとして分類。`format` は先頭大文字なので小文字化。

---

## 3. 3者比較

| 観点 | Choco-Tube-Plus | wkt-Plus | MIN-wlyt-Plus（改善前） |
|---|---|---|---|
| 言語 / FW | Python / FastAPI | Node.js / Express + EJS | Node.js / Express |
| 取得元 | Rapid / Zernio / Sia / Piped | Invidious / Sia / Rapid / AceThinker / Freemake / Min-Tube2 | Min-Tube / Sia / Rapid / ai-fetch / Invidious / Piped |
| 取得方式 | エンドポイント単位で選択 | `?server=` で選択、未指定は Invidious | 全取得元を並列レース |
| インスタンス管理 | 一覧を GitHub から取得 | 失敗回数で30分ブロック | 固定一覧を段差付きで発射（ヘルス管理なし） |
| キャッシュ | エンドポイント別 TTL + in-flight 集約 | API 別 TTL + in-flight 集約 + CDN ヘッダー | 10分 TTL + in-flight 集約 |
| 正規化形式 | Invidious 互換 | `{audioUrls, streamUrls}` | 共通 `{stream_url, audioUrl, separateAudio}` |
| エラー時 UI | JSON エラー | サーバー一覧付きエラー画面 | プレースホルダ＋自動再取得のみ |
| その他 | 文字起こし、HLS、ダウンロード | バージョン確認、クロスサイト対策、検索フォールバック | 再生モード切替、Wisp プロキシ、PWA |

---

## 4. 改善点一覧（実施済み）

| # | 分類 | 対象ファイル | 変更内容 | 期待される効果 |
|---|---|---|---|---|
| 1 | ストリーム取得 | `lib/stream-resolver.js`, `index.js` | **AceThinker 取得元を追加**。API 一覧を GitHub raw から1時間キャッシュで取得し、`getip.php` → `dlapinewv2.php` を叩く。`normalizeAceThinkerVideo()` で muxed 優先・映像/音声分離に対応。 | 取得元の多様化。Invidious / Piped が全滅しても直接 URL を得られる可能性が上がる。 |
| 2 | ストリーム取得 | `lib/stream-resolver.js`, `index.js` | **Freemake 取得元を追加**。`/api/videoinfo/:id?atn=1` にブラウザ相当ヘッダーでアクセスし、`normalizeFreemakeVideo()` で itag 18 優先・映像/音声分離・m4a 高ビットレート優先に正規化。 | 高速（実測約0.9〜1.1秒）で安定した direct URL 供給。映像+音声の同期再生にも対応。 |
| 3 | 設計 | `lib/provider-health.js`（新規）, `lib/stream-resolver.js` | **取得元サーキットブレーカー**。10分以内5回失敗で30分ブロック、成功で失敗カウント減算、勝者決定後の abort は失敗扱いしない。 | 落ちている取得元への無駄な待ち時間を削減し、レース全体の応答を安定化。 |
| 4 | 設計 | `lib/stream-resolver.js` | **取得元ごとの TTL 上書き**（`ttlByProvider`）と `status()` を追加。 | 取得元の特性に応じたキャッシュ制御が可能に。 |
| 5 | 機能 | `index.js`, `lib/playback-modes.js` | **再生モードに `acethinker` / `freemake` を追加**。`/api/playback/acethinker/:id`・`/api/playback/freemake/:id`・`/acethinker/:videoId`・`/freemake/:videoId` を追加し、メニューにも表示。 | ユーザーが取得元を明示的に選べる。Youtube-Pro の候補も `googlevideo → dl-pro → acethinker → freemake → edu → nocookie → elixir` に拡張。 |
| 6 | ストリーム取得 | `index.js` | **googlevideo redirector フォールバック**。Range 検証が 403 のとき `redirector.googlevideo.com` にホストを差し替えて再検証し、成功した URL を採用。 | IP バインドで 403 になる URL（AceThinker 等）を救済できる可能性を追加。 |
| 7 | 使い勝手 | `lib/playback-modes.js` | **edu パラメータの失敗時フォールバック**。毎回 `no-store` で取得しつつ、取得失敗時は直近の成功値を使用。 | GitHub raw の一時障害でも教育用埋め込みが止まらない。 |
| 8 | 使い勝手 | `index.js` | **フォールバック UI の改善**。direct URL が取れないとき、プレイヤー内に各埋め込みサーバーへの切替ボタンを表示。 | ユーザーがページを離れずに再生を継続できる（wkt-Plus のエラー画面相当）。 |
| 9 | 機能 | `index.js` | **動画保存 `/download/:videoId`** とページ内「保存」リンクを追加。videoId から解決した直リンクのみをストリーム転送。 | 再生だけでなく保存のニーズに対応（Choco-Tube-Plus の `/download` 相当）。 |
| 10 | 運用 | `index.js` | **`/api/stream-status`** を追加。取得元統計・ヘルス・API 一覧件数を返す。 | どの取得元が生きているか・失敗傾向を運用時に確認できる。 |
| 11 | 品質 | `test/providers-acethinker-freemake.test.js`（新規）, `test/playback-modes.test.js` | 正規化・登録・ヘルス・edu フォールバック・再生モード優先度のテストを追加。 | 回帰防止。 |

---

## 5. 今後の候補（未実施）

| 分類 | 参考元 | 内容 | 期待効果 |
|---|---|---|---|
| 機能 | Choco | 文字起こし API（`/api/transcript-*`）と翻訳 | 字幕・要約機能への拡張 |
| 機能 | Choco | 取得元ごとの形式一覧を返す API と画質選択 UI | ユーザーが画質を選べる |
| 機能 | Choco | ライブ動画の HLS（m3u8）対応 | ライブ配信の再生 |
| 機能 | wkt | 複数 edu パラメータ定義と `defaultKey.json` による既定値切替 | 障害時の切替と選択肢の拡充 |
| 性能 | wkt | 取得元 TTL に応じた `Cache-Control`（CDN キャッシュ） | エッジキャッシュヒット率向上 |
| 使い勝手 | wkt | リモート `version.json` との比較による更新通知 | 更新漏れの防止 |
| セキュリティ | wkt | `Sec-Fetch-Site` / `Origin` によるクロスサイト要求拒否 | CSRF・外部からの API 利用抑止 |
| 品質 | wkt | 取得元ごとのキャッシュ確認順と TTL の細分化 | 再訪時の応答向上 |

---

## 6. AceThinker / Freemake の処理フローと検証結果

### AceThinker

```
GET /api/playback/acethinker/:id  or  StreamResolver のレース（delay 350ms）
  └─ getAceThinkerBases()
       ├─ yes.json を1時間キャッシュで取得
       └─ 失敗時: 期限切れキャッシュ → ACETHINKER_BASES（既定）
  └─ 各ベースをシャッフルして順に試行
       ├─ getip.php（fire-and-forget）
       ├─ dlapinewv2.php?url=https://www.youtube.com/watch?v=<id>
       └─ normalizeAceThinkerVideo(res_data)
            ├─ muxed 優先
            └─ 無ければ videoOnly + audioOnly を分離
  └─ validateStreamData() で Range 検証（必要なら redirector 経由）
```

- 実測: `/acethinker/dQw4w9WgXcQ` は 200 / 約3.6秒で `res_data.formats` 12件を取得。
- 注意: AceThinker が返す googlevideo URL は発行元の状態により Range が 403 になることがある。検証で落とした場合は次の取得元へ進む。2回中1回は検証を通過して 200 になった。

### Freemake

```
GET /api/playback/freemake/:id  or  StreamResolver のレース（delay 400ms）
  └─ downloader.freemake.com/api/videoinfo/<id>?atn=1
       （Origin / Referer / X-Processing-Id / X-User-Id など）
  └─ normalizeFreemakeVideo()
       ├─ itag 18 を統合として優先
       ├─ audioBitrate === 0 → 映像のみ
       └─ それ以外（itag 18 を除く）→ 音声のみ
  └─ validateStreamData() で映像・音声を並列 Range 検証
```

- 実測: `/freemake/dQw4w9WgXcQ` は 200 / 約0.9秒。`qualities` 4件（137/136/134 + 140 128kbps）を取得。
- 映像 URL は `video/mp4`、音声 URL は `audio/mp4` で Range 206 を確認。
- `/api/playback/freemake/dQw4w9WgXcQ` は 200 / `type=video` / `separateAudio=true` / 約1.1秒。

### 残っている課題

- AceThinker の URL は上流の状態に依存して 403 になることがあり、100% の再生保証はできない（検証で弾くため壊れた URL を採用することはない）。
- Freemake の metrics / OPTIONS は省略している（GET のみで成功することを実測済み）。上流の仕様変更で必要になった場合は追加する。
- `/download/:videoId` は分離音声トラックには対応していない（映像トラックのみ保存）。
