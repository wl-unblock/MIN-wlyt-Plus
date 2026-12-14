# ストリーム取得の設計（serverless / IP BAN 環境）

## 対象範囲

| ファイル | 役割 |
|---|---|
| `index.js` | ストリーム取得元の実体を関数化。`StreamResolver` へローカル取得元として渡す。ストリーム用 fetch はメタデータと同じプロキシプールを使用。検索(Wista)のみ直接 fetch を維持。 |
| `lib/stream-resolver.js` | 取得元に `run`（同一プロセス関数）を追加。HTTP の取得元と同じティア／ヘッジ／中断／キャッシュのレースに載せる。 |
| `lib/proxy-tunnel.js` | `http:` 取得元に `http.Agent` を選択。意図的な中断でプロキシを冷却しない。 |
| `test/stream-resolver.test.js` | ローカル取得元・親シグナル中断の回帰テスト。 |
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

3. **既存の性質（維持）**
   - ティア（PRIMARY / SECONDARY / EMBED）、600ms ヘッジ、Rapid の即時フォールバック、敗者の中断、single-flight、TTL キャッシュは変更しない。
   - `http:` の Min-Tube API 一覧は `http.Agent` を使う（`https.Agent` を渡すと node-fetch が即失敗していた）。

## 環境変数

既存の `YT_META_PROXY` / `YT_META_PROXY_AUTO` / `YT_META_PROXY_SOURCES` / `YT_META_TLS_REJECT` をそのままストリームにも利用する。新規変数はなし。

## 検証

```bash
npm ci
npm test
```

`test/stability.test.js` が自己 HTTP の残存、`test/stream-resolver.test.js` がローカル取得元のレース参加、`test/proxy-tunnel.test.js` が中断時の冷却抑止を検証する。
