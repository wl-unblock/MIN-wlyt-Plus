# Min-WLYT-Plus

CG / YouTube web app.  
「Min-wlyt-Plus」は、YouTube や動画視聴をより快適にするための Web アプリです。  
ブラウザからすぐにアクセスでき、PC・スマホ問わず軽量に動作することを目指しています。

- 現行バージョン: **v1.1.0**（`package.json` / `public/raw/version.json` の `min-wlyt-plus` と一致）

---

## 特徴

- **軽量:** HTML + JavaScript ベースのシンプル構成
- **ホスティングしやすい:** Vercel / Render などの PaaS に対応しやすい構造（Railway は設定方式の確認が必要）
- **Node.js 対応:** Node.js 24.x を推奨。`index.js` + `Procfile` で起動可能
- **設定ファイル付き:** `render.yaml` / `railway.json` などのデプロイ設定ファイルを同梱

---

## 主な機能

### 動画再生

再生方式は `/api/playback/:mode/:videoId` に集約され、動画ページの初期描画と再生メニューの切り替えが同じロジックを使います。

| メニュー名 | mode | 内容 |
|---|---|---|
| Googlevideo | `googlevideo` | 解決済みの direct stream URL を `<video>` で再生 |
| Youtube-nocookie | `youtube-nocookie` | `youtube-nocookie.com` で埋め込み |
| YoutubeEdu-Kahoot | `youtubeedu-kahoot` | `youtubeeducation.com` 埋め込み（パラメータは毎回 `edu/1.txt` から取得） |
| YoutubeEdu-Scratch | `youtubeedu-scratch` | `youtubeeducation.com` 埋め込み（パラメータは毎回 `edu/2.txt` から取得） |
| DL-Pro | `dl-pro` | direct stream URL を取得（`/360/:id` は互換別名） |
| AceThinker | `acethinker` | AceThinker 内部 API から direct stream URL を取得 |
| Freemake | `freemake` | Freemake 内部 API から direct stream URL を取得 |
| Youtube-Pro | `youtube-pro` | 全方式を並列評価し、優先度順で最適なものを選択 |
| Elixir-Network | `elixir-network` | 既存の Wisp（`/wisp`）を使い `/proxy/embed.html` 経由で再生 |

- **ストリーム取得:** Min-Tube API / sia-dl / Invidious / Piped / Rapid / ai-fetch / AceThinker / Freemake をティア別に並列レース（`lib/stream-resolver.js`）。取得元ごとのサーキットブレーカー（`lib/provider-health.js`）付き。
- **検証:** 採用前に Range リクエストで再生可能かを確認。失敗した URL は落とし、次の取得元へ進む。googlevideo が IP バインドで 403 の場合は `redirector.googlevideo.com` に差し替えて再検証する。
- **分離音声:** 映像と音声が別トラックの場合は `separateAudio` / `audioUrl` を返し、クライアントが同期再生する。
- **プロキシ:** 無料プロキシのリストを自動取得してローテーションし、死んだプロキシは direct 接続へ一度だけ再試行する。
- **復旧:** 取得失敗やタイムアウト時はクライアント側で再取得し、プレイヤー内の切替ボタンから他の方式へフォールバックできる。

### メタデータ・検索

- InnerTube（`youtubei/v1`）直結の高速経路（`lib/yt-innertube.js`）と、従来経路のフォールバック。
- TTL キャッシュ + single-flight（`lib/ttl-cache.js`）。
- 検索の絞り込み（並び順 / 投稿時期 / 長さ / 種類）と、サーバ側の検索候補（`/api/suggest`）。
- チャンネルアイコンのプレースホルダは外部依存なしで描画。

### 配信・運用

- `/healthz` が `status` と `commit`（`VERCEL_GIT_COMMIT_SHA` / `GITHUB_SHA`）を返し、デプロイ済みコミットを確認できる。
- `/check-version` と `public/raw/version.json` によるバージョン確認。ホーム画面のバージョンバッジ（`#appVersion`）に `v1.1.0` を表示。
- PWA（`manifest.json` / `sw.js`）対応。Service Worker のキャッシュ名は `min-wlyt-plus-v4`。

詳細な設計は `docs/video-playback-design.md` と `docs/stream-fetch-design.md` を参照。

---

## デプロイ

デプロイボタンを用意しています。各PaaSの現在の仕様・利用規約を確認してから利用してください。

### Vercel

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/wl-unblock/MIN-wlyt-Plus)

### Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/wl-unblock/MIN-wlyt-Plus)

### Railway

[![Deploy on Railway](https://railway.app/button.svg)](https://railway.app/new/template?templateUrl=https://github.com/wl-unblock/MIN-wlyt-Plus)

---

## リリース手順

1. バージョン記載箇所を揃える: `package.json`、`package-lock.json`（`version` と `packages[""] .version`）、`public/raw/version.json` の `min-wlyt-plus`、README の現行バージョンと更新履歴。
2. `npm test` がすべて成功することを確認する。
3. 変更をコミットして `main` に push する。続けてアノテーション付きタグ `v1.1.0` を作成して push する（`.workbuddy-ai/` など作業用フォルダは含めない）。

```bash
git add -A
git commit -m "chore(release): v1.1.0"
git tag -a v1.1.0 -m "v1.1.0"
git push origin main
git push origin v1.1.0
```

4. 自動デプロイ完了後、`/healthz` の `commit` がタグのコミットと一致することを確認する。`/version` が `{"min-wlyt-plus":"1.1.0", ...}` を返すことも確認する。

既存タグは `1.0` / `1.05` / `1.08` / `1.4.9` 形式ですが、v1.1.0 以降は `v` 付き（`v1.1.0`）を推奨します。

---

## 必要要件

- **Node.js** (推奨: 24.x LTS)
- **npm**（`package-lock.json` を使用）

---

## ローカル開発

```bash
# 依存関係のインストール
npm ci

# 開発サーバー起動
npm start
# または
node index.js
```

### 安定性・デプロイの補足

- `npm ci` はコミット済みの `package-lock.json` に従って依存関係をインストールします。
- `npm test` で、ランタイム指定・ヘルスチェック・PWAの配信パス・ストリーム取得・再生方式・メタデータ高速経路・バグ修正回帰テスト（計228件）を実行できます。
- ホスティングのヘルスチェックには `/healthz` を指定してください。このエンドポイントは外部APIに依存せず、HTTP 200を返します。
- Railwayの `railway.json` は従来のConfig-as-Code方式です。新規サービスでは使用できず、既存設定も2026年12月1日までに移行するよう案内されています。新規デプロイ前に[Railwayの現行設定ガイド](https://docs.railway.com/config-as-code/reference)を確認してください。

---

## 更新履歴(min-wlyt-plus)

### ver1.1.0
- リリースバージョンを 1.1.0 に統一（`package.json` / `package-lock.json` / `public/raw/version.json` の `min-wlyt-plus`）。
- ホーム画面のバージョンバッジが現在の `version.json` 形式（`min-wlyt-plus` キー）を読めるように修正。Service Worker のキャッシュ名を `min-wlyt-plus-v4` に更新。
- 動画再生方式を `/api/playback/:mode/:videoId` に集約（`lib/playback-modes.js`）。Googlevideo / Youtube-nocookie / YoutubeEdu-Kahoot / YoutubeEdu-Scratch / DL-Pro / Youtube-Pro / Elixir-Network に対応。
- Youtube-Pro は全方式を並列評価して優先度順に最適なものを選択（全体締切 8000ms）。
- ストリーム取得をレース化し、Invidious（45件）・Piped（19件）の保険経路を追加。分離音声トラックの同期再生に対応。
- AceThinker / Freemake の内部 API を新しい取得元として追加。取得元ごとのサーキットブレーカーを追加。
- ストリーム取得の射程をサーバレス向けに再設計：同一プロセス内の取得元関数を利用して自己 HTTP を廃止し、プロキシプールを共有。死んだプロキシは direct 接続へ一度だけ再試行（abort 済み signal を再利用しない）。
- 採用前に Range リクエストで再生可能 URL を検証し、googlevideo の 403 は redirector に差し替えて再検証（`withGooglevideoRedirector`）。
- 初期描画の direct URL フォールバック、`/download/:videoId` の直リンクダウンロード、`/api/stream-status` の取得元統計を追加。
- `/games.json` のファイル名誤り、重複していた `/ai` ルート、`/get-other/:videoId`・`/check-version`・`/channel/:channelName` の 500 を修正。チャンネル名の HTML/JS エスケープ（XSS）を修正。
- キャッシュ TTL を 10 分に修正、`fetchWithTimeout` を AbortController 方式に修正、タイマーの `unref()`、人間確認・`/img/:videoId`・`/api/inv/channel` のタイムアウトと入力検証を追加。
- バグ修正の回帰テスト 18 件（`test/bugfix-regressions.test.js`）を追加。`npm test` は 228 件すべて成功。

### ver1.0.8
 - チャンネルアイコンが表示されない不具合を修正（検索結果の新しい形式 `lockupViewModel` に対応、従来経路の項目名を統一、トレンドが0件になる条件を修正、プレースホルダの外部依存を廃止）。
 - InnerTube で取れたアイコンを記憶し、ブロック時や従来経路でも使い回すようにした。
 - 検索の絞り込み（並び順 / 投稿時期 / 長さ / 種類）を追加。条件はURLにも残る。
 - 検索候補（サジェスト）をサーバ側（`/api/suggest`）に移し、ブロック環境では端末の検索履歴から候補を出すようにした。
 - ブロック環境で検索が0件のまま固まる問題を緩和（従来経路の冷却・打ち切り・再挑戦、結果の合流）。
 - プロキシは手動設定不要。無料プロキシのリストを自動取得してローテーションする。
 - 取得元がブロックされたときは外向き通信を止める（拒否／不通を分けて数える）。

### ver1.0.7
 - ストリーム以外のメタデータ（検索 / トレンド / 関連動画 / コメント）に、`youtubei/v1` を直接叩く高速経路を追加（`lib/yt-innertube.js`）。関連動画が最大3往復→1往復。
 - TTL + LRU のキャッシュと single-flight を追加（`lib/ttl-cache.js`）。2回目以降は往復ゼロ。
 - visitorData を待たない設計（初回リクエストを1往復もブロックしない）と、400ms で予備クライアントを並走させる並列ヘッジを追加。
 - コメントの継続トークンを正規化し、二重エンコード由来の 400（続きが読めない）を構造的に防止。
 - 高速経路は「追加」であり、失敗・0件のときは従来の取得処理へフォールバックする。`YT_META=0` で無効化可能。
 - `public/home.html` のカード描画で、外部由来のタイトル・チャンネル名・アバターURLをエスケープ/検証するように修正。
 - `/api/search` が取得失敗時に 500 の HTML を返さず、0件の JSON を返すように修正。
 - メタデータ取得の単体テスト11件と、高速経路が player を叩かない／従来経路が残っていることを確認する静的テストを追加（`npm test`）。

### ver1.0.6
 - ストリーム取得を並列レース化し、最速の取得元が勝つように変更（旧実装の ai-fetch 2秒待ちと rapid の直列フォールバックを廃止）。
 - ストリーム・コメントのメモリキャッシュを追加し、同一動画の再訪問を高速化。
 - プレイヤーをサーバー側で描画する方式に戻し、`window.onload` 待ちと再生前の追加 fetch を廃止。
 - `/video/*` と `/api/*` の人間確認（5秒の認証ページ）を廃止し、動画ページへ直接遷移できるように修正。
 - Service Worker の cache-first を廃止（動画ページ / API / 認証ページは no-store）。認証ページがキャッシュされて遷移できなくなる不具合と、ハブ画面に差し替わる不具合を修正。
 - タイトル・説明・コメントの HTML/JS エスケープを追加し、上流データで動画ページが壊れないように修正。
 - ストリーム取得・動画ページ遷移の回帰テストを追加（`npm test`）。

### ver1.0.5
 - Elixir-network、stream-proxy、nodeproxyを修正。
 - index.jsからwispserverを建て、localhostへのリクエストも可能にする。
 - 依存関係の整理
 - `/healthz` を追加し、Render／Railwayのヘルスチェックを外部サービスに依存しないエンドポイントへ変更。
 - PWAのmanifest・Service Worker・アイコンの配信ルートを修正し、起動先を`/youtube-pro`に統一。オフライン時のフォールバックとキャッシュ更新範囲も見直し。
 - Node.js 24の指定を`package.json`・`.nvmrc`・Render／Railway設定で統一し、デプロイ時の依存関係インストールを`npm ci`に変更。
 - 起動・ヘルスチェック・PWA設定を確認する静的テスト5件を追加。
 - プロキシ／フィルター回避ロジックは変更なし。

### ver1.0.4
 - Elixir-networkでのnode errorを修正。
 - 漫画raw・anime・映画は著作権違反ページ（dmca）に転移するように修正。（これによりrenderやrailwayにデプロイした際にbanされるリスクが低くなります、あとねむいが作ったやつ普通に犯罪だからこっちgithubアカウントとかbanされたらだるい。minoには許可とった。）

### ver1.0.3
- Elixir-networkでの漫画、映画が確実に使えるように調整
- WOOLsite追加
- educationパラメーターの修正
- LICENSEを更新
- package.jsonなどでの名称をmin-wlyt-plusに更新。
- 偽造ページなどのURLをこのリポジトリ内に移動することで、別のリポジトリへの依存をできるだけ減らす。
- 一応typescriptとreactにも対応させた。

## 更新履歴(min-tube-pro)
### ver1.4.9
- Elixir-networkを利用した映画を修正、アプリを使えるように改良
### ver1.4.8
- gameのランキング微調整
- チャットを追加、ぶっ壊れる気しかせんがな(
### ver1.4.7
- webLLMを使用してAIをそのデバイスに建てて使えるように<br>
- ビデオ通話をできるように<br>
- Elixir-Networkを利用した漫画と映画鑑賞<br>
- gameの人気順の可視化
### ver1.4.2
- 人気ホラーゲーム「R.E.P.O」をはじめ、ブロスタ、ダダサバイバー、サンズ戦、ジオメトリーダッシュ、あつ森、クッキークリッカーなどの人気ゲームを追加(「R.E.P.O」が、壊れてるのは気のせい、そうだ気のせいだ）
- クオリティが極限まで高いゲームをその他10個ほど追加
- 動作しなかったゲームの修正
- 動画サーバー Elixir をスマートフォンからでも使えるように強化
- 新しいプロキシ「GUST」を追加

### ver1.4.1
- Claude が無料で使えるように変更（認証が必要です）
- Portable 版のマインクラフトを追加
- ショート動画の埋め込み視聴に対応し、ショートの閲覧が可能に
- 新動画サーバー Elixir-Network を追加。Wisp サーバーの最適化により動画の読み込みを高速化

### ver1.4.0
- Elixir-Network と統合（詳細は[Elixir-Network について](#elixir-network-について)を参照）

### ver1.3.5
- Abyss V5 と統合（詳細は[Abyss V5 について](#abyss-v5-について)を参照）
- アニメ視聴ページへのルートを修正

### ver1.3.0
**新機能**
- ホーム画面で「ホーム画面に追加」することで擬似アプリ化（Apple のみ）
- アニメ視聴ページを追加

**MINTube の変更点**
- サムネイル取得方法の切り替えが可能に
- ショート動画の視聴に対応（失敗することがあります）
- 検索候補を表示

**ゲーム関連の変更点**
- ゲームのサムネイルを追加（順次追加）
- 複数のゲームを追加
- ゲーム一覧の表示方法を切り替え可能に

### ver1.2.4
- ゲームを6つ追加
- ゲームを A〜Z 順で読み込むように変更

### ver1.2.3
**新機能**
- チャンネル登録機能を追加
- チャンネル登録や閲覧履歴からホームの動画が変わるように変更

**バグ修正**
- 設定で GoogleVideo 以外に設定したとき、再生時に一瞬読み込まれてしまう問題を修正
- アカウントページ以外でアカウント画像が表示されない問題を修正
- ホームで下スクロールしても新たなコンテンツが読み込まれない問題を修正

**変更点**
- ゲームを1つ追加

### ver1.2.2
- しあtube を追加
- 公式URL一覧に応答速度を表示

### ver1.2.1
- ゲームを3つ追加
- wista を追加

### ver1.2.0
- 視聴履歴を追加
- 高評価した動画の一覧を表示可能に
- 個人用の再生リストを追加
- デザインを YouTube 風に変更
- モバイル UI に対応（MIN-Tube-Pro のみ）
- チャンネル閲覧を強化
- ゲームを2つ追加

### ver1.1.1
- MIN-Tube-Pro でライト / ダークモードの切り替えが可能に
- 設定から再生方法を変更可能に
- チャンネル閲覧に対応（テスト段階）
- ゲームを6つ追加

### ver1.1.0
- 複数のゲームを追加
- MIN-Tube-Pro のホーム画面を見やすく変更

### ver1.0.4
- コメントが表示されないバグを修正
- Youtube-search-api で動画IDを検索し、タイトルとチャンネル名を取得する方式に変更

### ver1.0.3
- タイトルとチャンネル名の取得を自動化し、読み込みを高速化

### ver1.0.2
- siawaseok 様の API と MIN-Tube2 の API を `Promise.any()` で並列取得する方式に変更
- どちらかの API が落ちていても取得できるため、Invidious 依存を排除し、動画メタデータ取得の成功率が大幅に向上

### ver1.0.1
- YouTubeEducation の埋め込みパラメータを woolisbest 様と siawaseok 様の GitHub リポジトリから自動取得する方式に変更
- 手動管理が不要になり、常に最新の Education 用パラメータを反映可能に

---

## 技術詳細

### Elixir-Network について
rhenryw が作成した embeddr という静的なプロキシです。UV の bare サーバーは使わず、ランマーヘッドや Scamjet に近い Wisp というサーバーを使用しています。多くのサーバーを経由するため、今のところ落ちる心配がありません。

- サーバー: `wss://wisp.rhw.one/` に接続できた場合のみ YouTube 動画を再生可能
- エンドポイント: `/embed.html#URL` （`/proxy/embed.html#URL`）であらゆるウェブサイトの検閲を回避できます

#### 開発者向け 技術的な概要
静的なプロキシは多くの場合、コード内で直接ルートを指定し、そのままのパスでファイルへ接続します。そのため、自分のプロジェクトにプロキシを追加しようとすると `Cannot get error` が発生することがあります。これを回避するには、`index.js` 側でパスを書き換え、正しいディレクトリ内のファイルを返すように指示する必要があります。

MIN-Tube-Pro では以下のような技術を使用しています。

```js
const PROXY_ENDPOINTS = [
  'prxy',
  'baremux',
  'epoxy',
  'libcurl',
  'register-sw.mjs',
  'uv'
];
app.use('/proxy', express.static(PROXY_DIR));

app.use((req, res, next) => {
  const fileName = req.path.replace(/^\//, '');

  if (PROXY_ENDPOINTS.includes(fileName)) {
    const targetPath = path.join(PROXY_DIR, fileName);

    if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isFile()) {
      return res.sendFile(targetPath);
    }
  }

  next();
});
```

エンドポイントを絞って関数を制限することで、サーバー負荷を減らせます。

### Abyss V5 について
もともとは jacksoncraft859 が作成した静的な UV プロキシです。bare サーバーが動かなくなっていたため、dinguschan-owo のサーバーを組み込んで再構成しました。デザインやバグ修正は MIN-Tube-Pro に搭載するために改変されています。  
このプロキシを単体で利用したい場合は、以下のリポジトリを推奨します。  
https://github.com/mino-hobby-pro/UV-Static_Netlify

---
## 開発メンバー

 - <a href="https://github.com/woolisbest-honke">woolisbest</a>  
 - <a href="https://github.com/mino-hobby-pro">mino</a>  
 - <a href="https://github.com/myproxy0108-prog">ねむい</a>  
 - <a href="https://github.com//raku-ringo">raku-ringo</a>  
 - <a href="https://github.com/Sou930">Sou930</a>  
 - <a href="https://github.com/KA1121Studio">KA1121Studio</a>  
 - kaki riki 

---

## 謝辞

以下の開発者・プロジェクトに感謝します。

- mino-hobby-pro
- dinguschan-owo
- jacksoncraft859
- siawaseok
- その他、本プロジェクトを支えてくださったすべての方々

---

<div align="center">

### Min-WLYT-Plus™

© 2026 <a href="https://github.com/woolisbest-honke">woolisbest</a>
All rights reserved.

</div>
