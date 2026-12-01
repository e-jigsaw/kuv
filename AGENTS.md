# AGENTS.md

This file provides guidance to coding agents working in this repository.

## What this is

kuv は self-hosted image host（Imgur/Pastebin のあいのこ）。upstream [Picsur](https://github.com/CaramelFur/Picsur) の fork を Hono + Drizzle + Vike で全面書き直したもの（旧名 Picsur、2026-06 に改名）。設計は `docs/superpowers/specs/2026-06-03-picsur-rewrite-design.md`、リネーム経緯は `docs/superpowers/specs/2026-06-07-kuv-rename-design.md` を参照。旧 NestJS/Angular 実装は削除済み（git 履歴 `779a7e2` 時点の `archive/` にある）。

## Workspace layout

pnpm workspace（Node 24、mise 管理）:

- `packages/shared`（`@kuv/shared`）— Drizzle スキーマ、DTO、定数。drizzle-kit の設定もここ（`drizzle.config.ts`）。
- `packages/api`（`@kuv/api`）— Hono API サーバ。dev は tsx watch、ビルドは tsup。
- `packages/web`（`@kuv/web`）— Vike + React SPA、Tailwind CSS。

## Commands

```bash
pnpm install
pnpm dev:api          # API dev server
pnpm dev:web          # web dev server
pnpm test             # 全 workspace のテスト (pnpm -r)
pnpm typecheck
pnpm build
```

開発用 Postgres と S3 互換サーバ (SeaweedFS) は `docker compose --profile dev up -d postgres s3`。Postgres は db/user/pass すべて `kuv`、port 5432。S3 は :8333 で任意の認証情報を受け付ける (本番は MinIO)。初回は bucket を作る: `curl -X PUT http://localhost:8333/kuv`。

ローカルで compose の api を動かす時は `.env` に次を書く (compose の `KUV_S3_*` は必須で既定値を持たない。`.env` は git 管理外):

```
KUV_S3_ENDPOINT=http://s3:8333
KUV_S3_BUCKET=kuv
KUV_S3_ACCESS_KEY=kuv
KUV_S3_SECRET_KEY=kuv-dev-secret
```

## Environment

env の読み取りは `packages/api/src/env.ts` に集約されている。`KUV_JWT_SECRET`（必須）、`KUV_DB_{HOST,PORT,USER,PASSWORD,DATABASE}`（デフォルト: localhost / 5432 / kuv / kuv / kuv）。`KUV_S3_{ENDPOINT,REGION,BUCKET,ACCESS_KEY,SECRET_KEY}` — 画像バイナリの置き場 (S3 互換、path-style)。REGION は既定 `us-east-1`、他は必須。

## Notes

- 認証は JWT cookie（`kuv_jwt`、`packages/api/src/middleware/auth.ts`）と API key ヘッダ（`Authorization: Api-Key <key>`）。両方あれば cookie を優先する。`?key=` では認証できない（下の署名付き URL は API key を使わない別の仕組み）。
- API key は SHA-256（`key_hash`）と先頭 6 文字（`key_prefix`）だけを DB に保存する。key の全体を返すのは作成時のレスポンスの 1 回だけで、後からは取り出せない。`/api/apikey` の一覧・作成・削除には cookie でのログインが必要で、API key だけだと 403。
- API key のハッシュ化は、`0003_apikey_hash.sql` → 新しいコードをデプロイ → 今ある key と新しく作った key で動作確認 → `0004_drop_apikey_plaintext.sql` の順に適用する。どちらも `psql -1 -v ON_ERROR_STOP=1 -f <file>` で、1 ファイルを 1 トランザクションで流す。
  - `0003` だけなら前のコードも動く。ただし、`0003` の後に前のコードで作った key は、`0004` を適用するまで新しいコードでは使えない。新しいコードで作った key は、前のコードに戻すと使えない。
  - `0003` を適用してから、api と web の両方を切り替えて設定画面を再読み込みするまでの間は、key を作らない。api だけ新しい間や、古い画面を開いたままのタブでは、作成のレスポンスに入った key の全体を画面が捨てるので、作った key を二度と見られない。前のコードが作った key は、`0004` の前は一覧の `key_prefix` が null になる。
  - デプロイは api、web の順。rollback は web、api の順で、`0004` を適用する前だけできる。rollback では、web を戻す前から、api と web の両方が前のバージョンになって設定画面を再読み込みするまでの間、key を作らない。
  - `0004` は平文の `key` 列を消すので、適用した後は前のコードに戻せない。変換できない行があれば失敗し、平文は残る。
- 認証無しで読ませる署名付き URL は `POST /api/image/:id/signed-url`（要認証、所有者は見ない）が発行する。TTL は 600 秒で、通るのは `GET /i/*` だけ。鍵は `KUV_JWT_SECRET` から導出するので、変えると発行済み URL は無効になる。
- `GET /i/*` の変換パラメータは `w`（`320` / `640` / `960`）、`fit`（`square` のみ、`w` と併用）、`q`（`50` / `75` / `90`、出力が JPEG / WebP / AVIF の時だけ）。それ以外の値や `variant` との併用は 400。cookie か API key の認証が必要で、署名付き URL では使えない（署名が有効でも 401）。
- 形式変換とリサイズ後の画像（derivative）はリクエスト時に生成して保存する。生成済みなら master は読まない。無い時の master の読み込みと変換は、プロセス内で同時 2 件まで（`packages/api/src/routes/i.ts`）。
- 画像バイナリは S3 互換ストレージに格納（`packages/api/src/services/blob-store.ts`）。key は `<image_id>/<variant>` と `<image_id>/d/<derivative key>`。DB には実バイトを持たない（旧 bytea 格納と移行 CLI は 2026-10 に削除済み、経緯は git 履歴の `deploy/OBJECT-STORAGE.md`）。
- 最後の利用（`last_read`）から 14 日より長くたった derivative は、Windmill の `f/kuv/vacuum_derivatives` が毎週月曜 4:30 JST に `POST /api/image/derivatives/vacuum`（要認証）を呼んで消す。消しても次のリクエストで作り直される。画像ごとのロックは API のプロセス内でしか効かないので、DB / S3 を外から直接消さない。このジョブは kuv の API key を使っていて、鍵は Windmill の secret `f/kuv/api_key` に入っている。kuv 側でこの key を削除するとジョブが動かなくなる。
- 本番 DB は外部の PostgreSQL（接続先は `.env` の `KUV_DB_*` で指定）。compose の postgres は dev 専用 (`docker compose up -d postgres`)。
- デプロイは docker-compose（Caddy + api + web。DB は外部 PostgreSQL）。稼働中の旧 Picsur CT からの blue-green 移行手順は rewrite-design spec の「Phase 5 の移行戦略」を参照。
