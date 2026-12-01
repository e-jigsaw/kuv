# Picsur 全面書き直し設計 (DB 引き継ぎ / Hono + Drizzle + Vike)

- 日付: 2026-06-03
- 対象 repo: `e-jigsaw/Picsur`（据え置き、旧コードは `archive/` へ退避）
- ステータス: 設計承認済み → 実装計画(writing-plans)へ
- 注記: この文書の API key の記述 (`?key=` での認証、key の平文保存と表示) は古い。現行の仕様は AGENTS.md に従う。新しい設計は rill の `kuv` / `2026-12-02-apikey-hardening`。

## 背景と目的

Picsur は jigsaw の**自家用**（self-hosted, 個人利用）image host。約3年放置され Node18 / Angular15 / NestJS9 / Fastify4 / TypeORM / yarn が軒並み EOL もしくはメジャー数世代落ち。部分アップグレードを積むより、**Postgres のスキーマとデータだけ引き継いで新スタックで全面書き直す**方が総コスト・保守性で勝ると判断した。

ゴール: 既存のアップ済み画像・管理者アカウント・ShareX 用 apikey を**生かしたまま**、モダンで軽量な自家用プライベート image store に作り替える。

## スコープ方針（自家用最小限）

公開サービス前提の機能を大幅にトリムする。

**残す**: 画像アップロード / exif strip / オンデマンド形式変換 + derivative キャッシュ / 画像配信 / 自分の画像一覧 / 管理者ログイン / ShareX 用 apikey 発行・失効 / `keep_original` 設定 / パスワード変更。

**撤去**: RBAC（role / permission）/ 複数ユーザー / 匿名ユーザという概念そのもの / 匿名登録 / demo モード / guest 権限制御 / `delete_key` / expiry（期限切れ）/ telemetry（phone-home と Ackee proxy の両系統）/ rate limiting / `system_state` / QOI・TIFF・BMP 対応 / 画像編集（resize/rotate/flip/negative/greyscale）。

**プライバシーモデル（重要）**: public ルートは存在しない。`/i/*`（画像配信）を含め**全ルートが認証必須**。未認証アクセスは 401 で、画像も一切見えない。「匿名ユーザ」をエンティティとしてモデル化しない（admin 1人のみ、未認証＝拒否）。

> 注: 全ルート認証必須のため、チャット unfurl 用の og:image SSR は原理的に成立しない（外部 bot は認証不可）。よってフロントは SSR 不要・全ページ SPA とする。

## スタック

| レイヤー | 採用 | 備考 |
|---|---|---|
| runtime | Node 24 (mise 管理) | `.nvmrc` 廃止、`mise.toml` |
| パッケージ管理 | pnpm (workspace) | yarn / `.yarn` / `.yarnrc.yml` 廃止 |
| api | Hono | エラーは `app.onError` に集約 |
| ORM | Drizzle | 既存 v2 スキーマを introspect→prune、DTO は `drizzle-zod` |
| web | Vike (SPA モード, ssr 全オフ) + React | Tailwind でスタイル |
| 前段 | Caddy | リバプロで単一オリジン化 |
| テスト | Vitest | 画像は characterization、API は `app.request()` |

## モノレポ構成

```
Picsur/ (pnpm workspace, Node24/mise)
├─ packages/
│   ├─ shared/   … Drizzle schema + drizzle-zod DTO + 共有型・定数
│   ├─ api/      … Hono サーバ。/api/* (JSON) + /i/* (画像 bytea 配信)
│   │              src/{routes,services,db,middleware}/
│   └─ web/      … Vike(SPA) + React + Tailwind。ビルド成果物は静的 dist
├─ archive/      … 旧 backend/frontend/shared/support を退避（参照用）
├─ docs/superpowers/specs/
├─ docker-compose.yml      … caddy + api + postgres
├─ Caddyfile
├─ packages/api/Dockerfile
├─ drizzle.config.ts
└─ mise.toml
```

- `shared` の Drizzle schema を api（クエリ）と web（フォーム検証・レスポンス型）の両方が import する。
- `web` は静的 SPA なので runtime プロセスを持たない。Caddy が `web/dist` を直接配信する。

## アーキテクチャ / データフロー

```
ブラウザ ──▶ Caddy ──┬─ /api/*, /i/*  ──▶ api (Hono) ──▶ Drizzle ──▶ Postgres
                     └─ それ以外       ──▶ web/dist 静的配信 (SPA fallback)
```

- front/back を分離（pnpm 3パッケージ）するが、前段 Caddy が `/api/*` `/i/*` を api に、それ以外を web 静的配信に振るため、**ブラウザからは単一オリジンに見え CORS が不要**。
- 画像 bytea は api が Postgres から直接ストリームする。

## データモデル（Drizzle schema）

既存 prod DB を `drizzle-kit introspect` で取り込み、スコープ外をプルーニングした最終形。

| テーブル | 旧名 | カラム（最終形） |
|---|---|---|
| `image` | `e_image_backend_v2` | `id`(sha256), `user_id`, `created`, `file_name` |
| `image_file` | `e_image_file_backend_v2` | `id`, `image_id`, `variant`(master/original), `filetype`, `data`(bytea) |
| `image_derivative` | `e_image_derivative_backend_v2` | `id`, `image_id`, `key`(=sha256(形式)), `filetype`, `last_read`, `data`(bytea) |
| `user` | users 系 | `id`, `username`, `password`(bcrypt)。1行=admin |
| `apikey` | apikey 系 | `id`, `user_id`, `name`, `key` |
| `settings` | sys/usr preferences 統合 | `keep_original`(bool) 等の単一行 |

- `image` から `expires_at` / `delete_key` は撤去。`user` から role 参照は撤去。`roles` / `permissions` / `system_state` テーブルは DROP。
- 定数（content-hash-id 規約 / variant enum / 対応 mime 一覧）は `shared` に置く。
- TypeORM の migration 履歴は捨て、Drizzle で「現状の最終形」をスナップショットした初期 migration 群に一本化する。

## 認証・認可

- **認可は二値**: 認証済み（admin の JWT or 有効な apikey）/ それ以外（401）。RBAC は無い。
- **Web ログイン**: `POST /api/auth/login` で username/password → bcrypt 照合（user 1行）→ JWT を httpOnly cookie で発行。
- **apikey**: ShareX 等が Authorization ヘッダ、または画像直リン用に `?key=` で送る。api middleware が `apikey` テーブルを照合し admin として認可。
- **JWT secret**: env `PICSUR_JWT_SECRET`（必須）。旧実装は `system_state` に保存していたが撤去したため env 一本化。
- **middleware**: `authMiddleware` が JWT cookie か apikey を解決して `c.set('user', …|null)`。各ルートで要否を判定。`/i/*` を含む全ルートで未認証は 401。
- パスワード変更・apikey 発行/失効は settings 画面 + `/api` 経由。

## 画像パイプライン

対応形式: **PNG / JPG / WebP(アニメ含む) / GIF**。

- **アップロード** `POST /api/image`（要認証）:
  1. Hono `c.req.parseBody()` で multipart → Buffer
  2. SHA-256 を算出して `image.id` とする（**content-hash dedupe**: 既存なら既存を返す）
  3. filetype 判定（`file-type` + WebP アニメ判定）
  4. exif strip（sharp。アニメは `{ animated: true }` でフレーム保持）
  5. master を `image_file` に保存（`keep_original` 設定時は original も保存）
  6. links を JSON で返却（ShareX 用に画像 URL を含む。deletion_url は無し）
     - 返す URL も認証必須（完全プライベート方針と整合）。ブラウザでは admin のログインセッションで、プログラム経由では apikey(`?key=`)で閲覧する。匿名閲覧可能な URL は発行しない
- **配信** `GET /i/:id` または `GET /i/:id.:ext`（要認証）:
  - ext 指定かつ master と異なる形式 → derivative を取得、それ以外は master を返す
  - content-type / cache ヘッダ / 埋め込み用に `Cross-Origin-Resource-Policy: cross-origin` を付与
- **オンデマンド変換 / derivative**:
  - `key = sha256(対象形式)`（編集オプションが無くなったので形式のみ）
  - `image_derivative` にキャッシュ、`last_read` を更新
  - 並行する同一変換は `MutexFallBack`（旧 util を移植、framework 非依存）で重複生成を防止
- **削除** `DELETE /api/image/:id`（要認証）のみ。delete_key 方式は撤去。
- expiry・期限切れ掃除ジョブは無し（基本ストアするだけ）。

## フロントエンド（Vike SPA + React + Tailwind）

- ルーティングは旧構成を参考に最低限の4ページ:
  - `/login` — admin ログイン
  - `/` — アップロード + 自分の画像一覧（要認証）
  - `/settings` — `keep_original` / apikey 発行・失効 / パスワード変更（要認証）
  - `/image/:id` — 画像 view ページ（要認証、SPA）。~~`/:id`~~ から変更（2026-06-05）: トップレベル catch-all は `/login`・`/settings` とのルート優先順位に依存して壊れやすく、自家用で URL の短さに価値が無いため明示プレフィックスにする
- Vike は全ページ `ssr: false` の SPA モード。認証ガードは Vike の guard フック（未認証 → `/login` へ）。
- データ取得は `/api` を fetch（SSR データ規約は使わない）。画像は `<img src="/i/...">`（cookie 認証）。
- UI は軽量方針。旧 Angular Material + Bootstrap は踏襲しない。Tailwind + 手書きコンポーネント。

### Phase 4 の決定事項（2026-06-05 追記）

- **dev プロキシ**: `vite.config.ts` の `server.proxy` で `/api` と `/i` → `http://localhost:3001`。開発時は `dev:api` + `dev:web` 並走で単一オリジン同等（本番は Caddy）。
- **API クライアント**: `lib/api.ts` — `apiGet/apiPost/apiPut/apiDelete`（JSON、401 は `UnauthorizedError` throw）+ `uploadImage(file)`（multipart）。レスポンス型は api の snake_case をそのまま interface 化。
- **認証ガード**: `pages/+guard.ts` 1 本（ルート共通）。`/login` 以外で `GET /api/auth/me` → 401 なら `throw redirect("/login")`。ssr:false なのでクライアント実行。
- **アップロード UX**: input[type=file] のみ（主経路は ShareX。D&D / paste は YAGNI）。
- **一覧サムネ**: `<img src={links.view}>` を CSS 縮小（リサイズ derivative は無いので原寸配信、自家用で許容）。
- **view ページ**: 画像 + file_name/created + direct リンクコピー + 削除（確認 → `DELETE` → `/` へ）。
- **settings ページ**: keep_original トグル / apikey 一覧+発行+失効（key クリックでコピー）/ パスワード変更。
- **共通 UI**: ヘッダーに `/`・`/settings` ナビ + logout。dark theme（既存 Layout の neutral-950）踏襲。エラーはフォーム単位のインライン表示のみ（toast は YAGNI）。
- **テスト**: スモーク — `lib/api.ts` ユニット（fetch モック）+ 各 Page のレンダースモーク（@testing-library/react + jsdom）+ `pnpm -r build` 通過。E2E は無し。

## 移行 / データ引き継ぎ

1. `drizzle-kit introspect`（現 prod DB）で baseline を取り込む。
2. プルーニング後の最終 schema を定義し、`drizzle-kit generate` で移行 migration を生成:
   - DROP: `roles`, `permissions`, `system_state`
   - ALTER `image`: `expires_at` / `delete_key` 削除
   - `user`: role 参照削除（admin 1行に縮小）
   - sys/usr preferences → `settings`（`keep_original`）へ統合
   - `e_*_backend_v2` テーブルを `image` / `image_file` / `image_derivative` / `user` / `apikey` に RENAME（データ保持）
3. 既存の `image` / `image_file` の bytea 行は無傷。`user`(admin) + `apikey` を維持 → 既存アカウント・ShareX キー・アップ済み画像が生きる。
4. **derivative キャッシュは migration で TRUNCATE**（旧 key=`sha256(編集オプション込)` と新 key=`sha256(形式)` が非互換。再生成可能なので空にする）。
5. master / original は旧 sharp 処理済みバイトをそのまま配信（valid な画像なので再処理不要）。

**根拠**: 既存 bytea を無傷で運べるため、旧処理との byte 一致は不要。再実装が必要なのは新規アップロードの処理経路と認可のみ。

## テスト戦略（Vitest）

旧コードにはテストが1件も無い（実装コードが唯一の仕様）。`archive/` の旧コードを参照仕様とし、characterization で挙動を固定する。

- **画像パイプライン characterization**: fixture（PNG / JPG / 静止 + アニメ WebP / GIF）を配置。byte 一致は要求せず以下をアサート:
  - sha256 id が安定（同入力 → 同 id, dedupe）
  - master が期待形式の valid 画像
  - exif が除去されている
  - アニメのフレームが保持される
  - 形式変換が valid な対象形式を返す
  - 2回目の derivative 要求は cache hit（再変換しない）
  - 並行変換が `MutexFallBack` で重複しない
- **API**: Hono `app.request()` で — JWT / apikey 認証、**未認証は `/i` 含め 401**、upload→保存→配信 round-trip、削除（要認証のみ）、settings 操作。
- **Drizzle**: dev compose の Postgres（または testcontainers）相手にクエリ / リポジトリ層。
- **web**: スモーク程度（カバレッジは api 中心、YAGNI）。

## デプロイ

- `web` は静的 SPA のため runtime プロセスを持たない。Caddy が `web/dist` を SPA fallback 付きで配信する。
- `docker-compose.yml` の services = **caddy + api + postgres** の3つ:
  - **caddy**: 前段。`/api` `/i` → api、それ以外 → `web/dist` 静的配信
  - **api**: `packages/api/Dockerfile`（node24-alpine、Hono 起動）
  - **postgres**: 既存 DB
- env: `PICSUR_JWT_SECRET` / DB creds 等。dev は `mise.toml`（node24 + pnpm）。
- 旧 2-stage buildx / multi-arch / ghcr push は全廃止。

### Phase 5 の移行戦略（2026-06-07 追記）

**blue-green 方式 — 旧系統は無傷のまま並走させ、前段の nginx proxy manager で切り替える。**

1. 新規 CT を作成し、新スタック（caddy + api + postgres の compose）をデプロイ
2. 旧 CT の postgres から `pg_dump` を取得 → **新 CT の postgres に restore**（旧 DB への書き込みは一切しない。読み取り一度きり）
3. 移行 SQL（`e_*_backend_v2` → 新テーブル RENAME / DROP roles・permissions・system_state / preferences → settings 統合 / derivative TRUNCATE）は**新 CT 側のコピーに対して適用**
4. 新 CT 単体で動作確認（既存画像・admin ログイン・ShareX apikey の生存確認）
5. nginx proxy manager の proxy 先を旧 CT → 新 CT に切り替え
6. しばらく様子を見て問題なければ旧 CT を停止（それまではいつでも NPM の切り戻しでロールバック可能）

この方式により、移行 SQL の失敗・新スタックの不具合のどちらも「NPM を旧に向け直す」だけで復旧できる。旧 DB を直接 ALTER しないので、リハーサルと本番適用の区別も実質不要（新 CT での適用がそのままリハーサルを兼ねる）。

**kuv リネーム後の補足（2026-06-07）:** プロジェクトは kuv に改名済み（`docs/superpowers/specs/2026-06-07-kuv-rename-design.md`）。新 CT は最初から kuv として構築する — env は `KUV_*`、postgres の db/user は `kuv`、`pg_dump` の restore 先も `kuv` データベース。

### Phase 5 の決定事項（2026-06-07 追記）

成果物と配置:

| 成果物 | パス |
|---|---|
| web の self-contained イメージ | `packages/web/Dockerfile`（新規） |
| compose 修正 | `docker-compose.yml`（web bind-mount 削除 → build） |
| 移行 SQL | `deploy/migrate-from-picsur.sql`（新規） |
| CT セットアップ手順書 | `deploy/MIGRATION.md`（新規、機微情報なしのテンプレ） |

- **api Dockerfile の runtime 依存は解決済み**（`2b2fce3`、`pnpm deploy --prod --legacy` で bcrypt/pg/sharp を runtime ステージに同梱）。
- **web self-contained 化**: `packages/web/Dockerfile` — node:24-alpine の build ステージで `pnpm --filter @kuv/web build` → `caddy:2-alpine` に `dist/client` を `/srv/web` へ COPY。compose の caddy は `image:` + bind-mount をやめて `build:` に変更。**Caddyfile の bind-mount は維持**（設定変更でリビルドしない。repo は CT に clone 前提）。CT 側は git clone + `docker compose up -d --build` で完結し node/pnpm のホストインストール不要。
- **移行 SQL は in-place RENAME 方式**（コピー方式でなく）。restore 済み `kuv` DB に psql で適用、**全体 1 トランザクション**（失敗時は全ロールバック）。処理順:
  1. ガード（DO ブロック、違反は RAISE EXCEPTION で中断）: admin 以外のユーザが所有する image が 0 件 / `expires_at IS NOT NULL` の image 件数を RAISE NOTICE（期限機能は移植しない、0 件想定の確認）
  2. `e_user_backend` → `user`: admin 以外の行 DELETE、`roles` DROP、`hashed_password` → `password`
  3. `e_api_key_backend` → `apikey`: `"userId"` → `user_id`（旧 FK カラムは camelCase、V_0_4_0_a migration で確認済み）。**key は平文・無変換**で既存 ShareX キーを生かす
  4. `e_image_backend_v2` → `image`: `expires_at` / `delete_key` DROP
  5. `e_image_file_backend_v2` → `image_file`: `_id` → `id`、variant CHECK 追加
  6. `e_image_derivative_backend_v2` → `image_derivative`: 同様の RENAME 後に **TRUNCATE**（key 規約非互換、再生成可能）
  7. settings: admin の `e_usr_preference_backend` の `keep_original`（value は文字列 `'true'`/`'false'`）を `settings (id=1)` に INSERT、無ければ default false
  8. DROP: `e_role_backend` / `e_sys_preference_backend` / `e_usr_preference_backend` / `e_system_state_backend` / TypeORM `migrations` / v1 残骸（`e_image_backend` 等が残っていれば）
  9. constraint・index・型・default を drizzle ベースライン（`packages/shared/drizzle/0000_*.sql`）に名前まで完全一致させる（`character varying` → `text`、`uuid_generate_v4()` → `gen_random_uuid()`、`now()` default 等）。将来の drizzle migration が衝突しないため
- **検証は CT 適用がリハーサル兼用**（自動テストは書かない）。手順書に「`0000_*.sql` から作った素の DB と移行後 DB の `pg_dump --schema-only` を diff して一致確認」を入れ、in-place 方式の弱点（constraint 名ズレ）を機械的に検出する。
- **`deploy/MIGRATION.md` の構成**: CT 作成（docker + compose、repo clone）→ `.env` 作成（`KUV_JWT_SECRET`）→ `compose up -d --build` + 空 DB へ `0000_*.sql` 適用で正常起動確認 → 旧 CT から `pg_dump`（読み取りのみ）→ 新 CT で `kuv` DB 作り直し + restore → 移行 SQL 適用 + schema diff 検証 → 動作確認チェックリスト（admin ログイン / 既存画像表示 / ShareX apikey でアップロード / keep_original 値）→ NPM proxy 切り替え（新 CT `:8080`）→ 様子見後に旧 CT 停止。
- **やらないこと**: 移行 SQL の自動テスト / derivative 引き継ぎ / expires_at・delete_key 機能の移植 / multi-arch・レジストリ push（compose build でローカル完結）。

## 非対象（このスペックでやらないこと）

- 公開ギャラリー / アルバム / 複数ユーザー / 共有リンクの匿名閲覧
- 画像編集機能、QOI / TIFF / BMP
- telemetry / アナリティクス
- multi-arch ビルド・ghcr 配布パイプライン

## 実装フェーズ（概略、詳細は writing-plans で）

1. 足場: `archive/` 退避、pnpm workspace + mise + Tailwind + Vitest scaffold、Caddy/compose 雛形
2. shared: Drizzle schema（introspect→prune）+ drizzle-zod DTO + 定数、移行 migration
3. api: 認証 middleware / auth ルート / 画像パイプライン（upload・配信・変換・削除）/ settings / apikey、characterization テスト
4. web: Vike SPA 4ページ + 認証ガード + Tailwind UI
5. デプロイ: Dockerfile / Caddyfile / compose 仕上げ、移行を実 DB に適用

## 実装ノート: 画像パイプラインの分割（2026-06-03 追記、Plan 3b）

Phase 3 のうち認証（middleware / auth ルート）は Plan 3a で完了。画像パイプラインは規模が大きいため **ingest 系と serve 系で 2 分割**する。

- **Plan 3b-1（ingest + 削除）**: `POST /api/image` と `DELETE /api/image/:id`。
- **Plan 3b-2（配信 + 変換）**: `GET /i/:id` / `GET /i/:id.:ext` とオンデマンド変換 + derivative キャッシュ + MutexFallBack。
- settings / apikey 発行・失効は別 Plan（3c 想定）。

### Plan 3b-1 の決定事項

- **依存**: `sharp`（native, `onlyBuiltDependencies` に追加）と `file-type`。旧 `webpinfo` の手書き RIFF パーサは**移植しない** — アニメ判定は `sharp().metadata().pages > 1` で代替する。
- **filetype 判定**: 拡張子でなく `file-type` による実バイト検出 → `isSupportedMime` で検証。非対応は **415**。
- **master 形式**: 旧実装の QOI 正規化は撤去。**元形式を維持**し sharp で同形式に再エンコードして exif/metadata を除去（静止画 `sharp(buf)` / アニメ `sharp(buf, { animated: true })` でフレーム保持）。
- **content-hash**: `sha256(アップロード buffer)` = `image.id`。既存 id があれば**再処理せず既存メタを返す（dedupe）**。
- **original**: `settings.keep_original` が ON のときのみ、元 buffer を元 filetype のまま保存。
- **削除**: 要認証 + `image.user_id` 一致を確認。FK cascade で `image_file` / `image_derivative` も削除。不一致・不在は 404。
- **ユニット分割**: `services/filetype.ts`（検出 + アニメ判定）/ `services/image-ingest.ts`（buffer → `{id, master, original?}` の DB 非依存純粋処理）/ `db/image-queries.ts`（insert・dedupe・delete）/ `routes/image.ts`（配線）。
- **テスト**: PNG / JPG / 静止WebP / アニメWebP / GIF の fixture を使い、testcontainers + `app.request` で characterization（sha256 安定・dedupe / master が valid な元形式 / exif 除去 / アニメ pages 保持 / keep_original / 非対応 415 / 未認証 401 / delete）。

### Plan 3b-2 の決定事項（2026-06-04 追記）

- **ルート**: `GET /i/:idWithExt` 1 本で受け、`.` 以降を ext として自前 split（Hono の regex ルートより単純）。ext 無し or ext の mime == master filetype → master をそのまま返す。不明 ext・不在 id は 404。
- **ext → mime**: `png / jpg / jpeg / webp / gif` のみ。
- **derivative**: `key = sha256(対象mime)`。hit で `last_read` 更新、miss は `MutexFallBack`（key = `imageId:対象mime`、旧 `archive/backend/src/util/mutex-fallback.ts` をほぼそのまま `src/util/` に移植）内で sharp 変換 → upsert。
- **変換セマンティクス**: 形式変換のみ（リサイズ等の編集は撤去済み）。アニメ → webp/gif は `{animated:true}` でフレーム保持、アニメ → png/jpg は sharp の自然挙動で 1 フレーム目。
- **レスポンスヘッダ**: `Content-Type` / `Cache-Control: private, max-age=31536000, immutable`（id が content-hash なので不変、認証必須なので private）/ `Cross-Origin-Resource-Policy: cross-origin`。
- **YAGNI で移植しないもの**: 旧 SharpWrapper（worker + time/mem limit）は in-process sharp で代替。derivative の eviction ジョブは作らない（`last_read` は記録のみ）。
- **3b-1 引き継ぎの解消を含む**: `findImageById` を master `filetype` 付きに拡張し POST dedupe 分岐の links を厳密化 / dedupe の owner 未チェックは単一 admin 前提とコメント明記 / keep_original ON の統合テストを 1 本追加。

### Plan 3c の決定事項（2026-06-04 追記）

api の残りルート群（これで Phase 3 完結）。全ルート要認証。

- **`GET /api/image/list`**: 自分の画像一覧（id / file_name / created / master_filetype + links）。**created desc 全件** — 自家用で高々数千行・メタのみなのでページングは YAGNI。master 限定 innerJoin パターンを流用。
- **`GET/PUT /api/settings`**: `{ keep_original }` の読み書き。PUT は id=1 への upsert（onConflictDoUpdate）。
- **apikey**: `GET /api/apikey`（一覧、**key 平文を再表示** — 旧実装が平文保存方式で既存キーも引き継ぐため。ShareX 再設定に便利、認証必須なので許容）/ `POST /api/apikey`（発行。key = **32 文字ランダム英数字**で旧形式互換、`generateRandomString` を旧 shared から `src/util/random.ts` に移植。name 省略時は旧実装と同じ `YYYY-MM-DD_<n>`）/ `DELETE /api/apikey/:id`（owner-scoped、不在 404）。hash 化はしない（旧方式踏襲）。
- **`POST /api/auth/password`**: `{ current, new }` — 現パスワード bcrypt 照合（不一致 401）→ 新 hash で update。
- **EXT マップの重複解消**: `routes/image.ts` の `EXT`（mime→ext）と `routes/i.ts` の `EXT_TO_MIME`（ext→mime）を shared `constants.ts` に `MIME_TO_EXT` / `EXT_TO_MIME` として統合。
- **テスト**: testcontainers + `app.request`。一覧（順序・links・空）/ settings（デフォルト→PUT→GET、upsert 冪等）/ apikey（発行形式・一覧・**発行 key で /api/auth/me が通る**・失効後 401）/ パスワード変更（誤 current 401、変更後の新旧 login）。各ルートの未認証 401。
