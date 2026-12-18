# Banto — プロジェクト規約（Claude Code 用）

Banto（番頭）は、個人・中小事業者向けの **セルフホスト型 OSS EC プラットフォーム** です。
運営者が自分の Cloudflare アカウントと Supabase プロジェクトにデプロイして使います。
この OSS として開発チームが提供するのはコードとドキュメントだけで、**セルフホストされたデプロイのホスティング・資金・個人情報・稼働責任は持ちません。**

この文書は設計書（docs/ARCHITECTURE.md）の要約であり、実装時の判断基準です。
迷ったらここに戻ること。**開発を引き継ぐときは先に docs/knowledge/README.md を読む**（決定の理由・実機で踏んだ落とし穴・コードの地図）。テストとビルドの回し方は CONTRIBUTING.md。ここに書いていない大きな設計変更は、先に人間に確認すること。
「メンテナの決定 YYYY-MM-DD」と書いたものはメンテナが決めた方針で、変えるときも先に人間に確認する（古いマイグレーションの注釈には、同じ意味で「人間の決定」と残っている）。

---

## 1. 絶対に守る制約（違反はレビューで差し戻し）

1. **Cloudflare 固有機能を直接使わない。** R2 / Secret / Cron / Cache はすべて `src/adapters/` のインターフェース経由で使う。
   デプロイの設定の Placement（Worker を DB の近くで動かす）は使ってよい（コードは変わらない。メンテナの決定 2026-10-29）。`wrangler.jsonc` には書かず、ビルドの変数 `BANTO_PLACEMENT` から `scripts/deploy.mjs` が足す（docs/setup.md §8）。
2. **Workers KV・Durable Objects・Hyperdrive・D1 は使わない。** 便利でも使わない。可搬性を優先する。
3. **`service_role` キーは `src/db/privileged.ts` でのみ使う。** Supabase の見出しは `src/db/api-keys.ts` の `supabaseHeaders` だけで組む（新しいキー `sb_publishable_` / `sb_secret_` は `apikey` だけ、今までの JWT のキーは Bearer にも。欄の名前は今のまま。メンテナの決定 2026-11-06、docs/env.md「Supabase のキー」）。 通常の CRUD から呼べる構造にしない。AI 用トークン経由の操作は `apiRpc()` から `api_*` RPC だけを呼び、トークン・スコープ・ショップ所有の検証は SQL 側（`0003_api.sql` の `api_require`）で行う（docs/ai-access.md）。
4. **RLS のないテーブルを作らない。** 全テーブルに `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` と最低1つのポリシーを付ける。CI で検査する。
5. **外部 API のシークレットを DB に保存しない。** Stripe は Connect（OAuth）で接続済みアカウント ID だけを持つ。KOMOJU 等の API キー・Amazon Pay の秘密鍵は Workers Secret。
   例外: **ショップごとの LINE・Google の秘密**。(a) 会員のログインに使う提供元の秘密（複数のショップを運営するとき同意画面にショップ名を出すため、メンテナの決定 2026-10-16、`shop_oauth_clients`）、(b) LINE 公式アカウントの Messaging API のチャネルアクセストークン（ショップの公式アカウントから購入者に知らせるため、メンテナの決定 2026-10-17、`shop_secret_boxes`）。Worker がサイトの秘密から作った鍵で AES-GCM で暗号化し（`src/members/secret-box.ts`、ショップと用途を追加認証データに入れる）、暗号文だけを置く。鍵は DB に置かない。運営者にも暗号文の列を読ませない。
   (c) **外部プラグインに「つなぐ」ときの接続ごとの署名シークレット**（サイトの秘密から切り離すため、メンテナの決定 2026-11-01、`app_connections.secret_box`、0088、docs/hooks.md §6）。同じ作り（追加認証データはショップと `hook:<連携>`）。
   (d) **GA4 の Measurement Protocol の API シークレット**（データストリーム = ショップごとの値のため、メンテナの決定 2026-12-03、`shop_secret_boxes` の用途 `ga4_mp`、0193、docs/ga4.md）。(b) と同じ作り。
6. **クレジットカード情報を一切扱わない。** 決済はホスト型ページ（Stripe Checkout 等）へリダイレクトする。
7. **在庫の減算は Postgres の RPC（条件付き UPDATE）でのみ行う。** アプリ層でロックや計算をしない。
8. **Workers から直接 Postgres 接続を張らない。** Supabase の REST API（PostgREST）または RPC 経由。
   マイグレーション適用の既定は `src/db/migrate-api.ts`: 運営者が貼る Supabase のアクセストークンで Management API（HTTPS、`/v1/projects/<ref>/database/query`）に SQL を送る。トークンは保存しない。ref は `SUPABASE_URL` から取る。
   例外は `src/db/migrate.ts` だけ: 接続文字列で直接つなぐ代替経路（Node 実行・ローカル Supabase 用。Workers から Supabase の pooler への TLS は workerd の制約で切られることがある）。接続文字列は保存しない。接続先は Supabase のホストと、運営者がデプロイの設定 `DB_MIGRATION_HOSTS` で許可したホストに限定（自前の PostgreSQL、docs/self-hosted-db.md。画面からは足せない）。TLS の証明書は確かめる（Supabase は同梱のルート証明書 `src/db/supabase-ca.ts` と公の発行元（Node の `tls.rootCertificates`、`adapters.tlsRootCertificates`）、ホスト名も、`sslmode=disable` は断る。許したホストは既定で確かめ、`sslmode=require` で暗号化だけ。設定が効くのは Node、Workers は実行環境がいつも公の発行元で確かめる。メンテナの決定 2026-11-24）。
9. **テレメトリを送信しない。** 開発チームへの通信は一切入れない。
10. **owner を単一前提でハードコードしない。** 常に `owner_id` を持たせる（将来のマルチテナント化のため）。

---

## 2. 技術スタック（変更しない）

| レイヤー | 採用 | 備考 |
| --- | --- | --- |
| API / SSR | Cloudflare Workers + Hono (TypeScript) | Hono のマルチランタイム性を壊さない書き方をする |
| DB / Auth | Supabase (PostgreSQL + Auth + PostgREST) | migrations は `supabase/migrations/` に同梱。Supabase を使わない人は同じ部品（PostgreSQL + GoTrue + PostgREST）を自前で立てる（`selfhost/`、docs/self-hosted-db.md。メンテナの決定 2026-10-20）。コードは Supabase 専用の前提を持ち込まない |
| メディア | Cloudflare R2（Binding 経由） | `StorageAdapter` 越しに使う |
| ストアフロント | Hono SSR（JSX） + ヘッドレス API | テーマは `src/themes/` で差し替え |
| 管理画面 | Hono SSR | セットアップウィザードを含む |

依存は上記に絞る。メール・検索・分析などはコアに入れず、hooks 経由の外部プラグインにする。

---

## 3. テナントモデル

- **1 デプロイ = 1 運営者（owner）**。owner 配下に **複数の shop**。
- 全データ行は `shop_id` を持ち、shop は `owner_id` を持つ。
- 見知らぬ他人同士が同じ DB に同居することは想定しない。

### RLS の経路（必ずこの3つのどれかに分類する）

| 経路 | 使うキー | RLS | 用途 |
| --- | --- | --- | --- |
| 管理画面 | ユーザー JWT（anon キー + Auth セッション） | 効く | 商品登録・注文確認・設定 |
| ストアフロント | anon キー（セッションなし） | 効く（`published = true` のみ SELECT） | 商品一覧・詳細 |
| 注文確定・Webhook・在庫 RPC | service_role（`src/db/privileged.ts` のみ） | 効かない → RPC 内で shop_id を検証 | チェックアウト・決済 Webhook |

---

## 4. アダプタ層（`src/adapters/`）

| インターフェース | Workers 実装 | 脱出先の実装（後で） |
| --- | --- | --- |
| `StorageAdapter` | R2 Binding | `src/adapters/node/`: ローカル FS（`MEDIA_DIR`）/ S3 互換 API（SigV4 自前実装、`S3_*`） |
| `StorageAdapter`（`privateStorage`、任意） | R2 Binding `PRIVATE`（公開しない。お問い合わせの添付（0061）と Liquid のテーマ） | `PRIVATE_MEDIA_DIR` / `S3_PRIVATE_BUCKET`。無ければ添付の欄を出さない。配るのは Worker が権限を確かめてからだけ |
| `ConfigAdapter` | `env` | process.env |
| `SchedulerAdapter` | Cron Trigger | setInterval（`CRON_INTERVAL_SECONDS`） |
| `CacheAdapter` | isolate メモリ（Cache API は未使用） | プロセス内メモリ |
| `SocketAdapter` | `cloudflare:sockets`（SMTP でメールを送るためだけ。25 番は塞がれているので 587 / 465） | `node:net` / `node:tls` |
| `RateLimitAdapter`（任意） | 無ければメモリ（`src/adapters/rate-limit.ts`、拠点・isolate ごとのゆるい上限） | メモリ（1 プロセスなので正確）。DB で数えたくない入口（お店の行動の中継）だけが使う。確かにしたい提供側が差し替える（メンテナの決定 2026-11-03、0107） |
| `DomainAdapter`（任意） | 無し（運営者が Cloudflare で Worker にドメインを付けてから保存する案内だけ） | 無し。Banto をホスティングして提供する側が独自ドメインの登録（Cloudflare for SaaS のカスタムホスト名など）を入れる継ぎ目（`attach` / `detach` / `status`、`shops.tsx` の独自ドメインの保存だけが呼ぶ。メンテナの決定 2026-10-23） |

新しい外部依存が必要になったら、まずアダプタのインターフェースを切ってから実装する。
CI では Workers 向けと Node 向けの両方をビルドする（`npm run build:workers` / `npm run build:node`）。

アプリ本体は `src/app.ts` の `createApp(resolveAdapters)` に置き、ランタイム固有の型を持ち込まない。
Cloudflare 固有の型（`R2Bucket`, `ScheduledEvent` など）を書いてよいのは `src/index.ts`（Workers 入口）と
`src/adapters/workers/` だけ。`npm run build:node` はこの2つを除外してコンパイルするので、他の場所で
Cloudflare 型を使うとビルドが落ちる（それが狙い）。逆に Node 固有（`node:fs` 等）は `src/adapters/node/` と
`src/entry/` だけ（`npm run lint` の Workers 側 tsconfig から除外している）。
Node 向けの実行ファイルは esbuild で `dist/node/server.js` に束ね、`npm run smoke:node` で起動を確認する（docs/run-on-node.md）。

---

## 5. 外部連携

- **Stripe**: 既定は **API キー方式**（同梱プラグイン「Stripe 決済」。`STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` を Workers Secret に置き、運営者自身のアカウントで Checkout）。Connect Standard（OAuth、`STRIPE_CLIENT_ID` + `stripe_account_id`）は複数ショップで入金先を分けるための上級設定で、接続済みなら優先。どちらも決済は Checkout Session、注文確定は **Webhook のみ**（リダイレクト完了で確定しない）。Webhook 署名検証 + イベント ID で冪等化。唯一の例外は 0 円の注文（支払いが無いので、確定の直前に引き直した金額が 0 ならその場で確定。`payment_provider = 'free'`）。
  SDK は使わず `src/payments/stripe.ts` の fetch 実装を使う。Webhook は「処理に成功したイベントだけ記録」し、失敗は 500 で Stripe に再送させる。記録済みのイベントの再配信は何もしない（0128）。返金は Stripe の Idempotency-Key（イベント ID）で二重防止。
- **KOMOJU**: API キー方式（Workers Secret）。将来 OAuth 相当があれば移行。**お支払いに戻る**（0180、メンテナの決定 2026-11-26、docs/plugins.md「KOMOJU のお支払いに戻る」）: 予約に残すのは決済ページの ID と種類だけ（`reservations.payment_session`）、URL・状態は押したときに KOMOJU の API で引き直す。決済ページ（最長 24 時間）の期限切れは同じ予約・同じ金額（`banto_reservation_total`、確定の判定と同じ式）・同じ種類で作り直し、前の ID と同じときだけ入れ替える。取りやめは KOMOJU を先に取り消し、取り消せたときだけ在庫を戻す。完了画面・会員ページ・ヘッドレスの流れは `src/commerce/payment-resume.ts` だけ。翌日の**お支払いのお願い**（0181、メンテナの決定 2026-11-26、docs/notices.md）: ショップの設定 `payment_reminder`（既定 OFF）、Cron の `enqueue_payment_reminders` が 24 時間たった未払いの予約に 1 回 hooks `checkout.payment_pending` を積み、同梱のメール通知・LINE が送る（文面の種類 `payment_reminder`、リンクは予約の券の `/checkout/resume`）。外部プラグインは AI 用 API の `GET /api/v1/reservations/{id}/payment-reminder`（0182、`orders:read`、宛先とリンクは `orders:contact`）で中身を読む。
- **Amazon Pay**（同梱プラグイン `amazon_pay`、0130、メンテナの決定 2026-11-08、docs/plugins.md「Amazon Pay」）: API v2・日本・円・PayOnly（お届け先は Banto が集める）。秘密鍵は Workers Secret（`AMAZON_PAY_PRIVATE_KEY`）、署名は WebCrypto の RSA-PSS（`src/plugins/amazon_pay.ts`、SDK なし）。Amazon の `checkout.js` を読むのは Banto の中継ページ（`<shop>/checkout/amazon-pay/start`）だけで、レジ（Liquid のテーマを含む）の CSP は変えない。**確定は「Webhook のみ」の例外**: Amazon Pay は戻りでサーバーから `CompleteCheckoutSession` を呼ぶ作りなので戻りで確定するが、戻りの URL の値は合図だけ（どの予約か・いくらかは Banto が署名した券、支払ったかは API で引き直した Checkout Session と Charge）。IPN（`/webhooks/amazon-pay`）は取りこぼしの保険で、中身を信じず API で Charge を引き直す。冪等の鍵は Charge ID、流れは `src/payments/amazon-pay.ts` だけ。
- **支払い方法の手数料**（0170、メンテナの決定 2026-11-23、docs/plugins.md「KOMOJU」）: KOMOJU の種類ごと（`shops.settings.payment_fees.<種類>`、決まりの形は代引きと同じ・読み方は `banto_fee_rule` / `src/commerce/payment-fees.ts` の 1 つ）。手数料のあるショップは確認画面で種類を選び（`komoju:<種類>`）、決済ページはその種類だけ・手数料込み。お金は代引きと同じ `fee_jpy`。値引きの後に `reservation_payment_fee_check` が確かめ、確定は `fee_checked` と KOMOJU が知らせた種類を見る。Stripe は対象外。
- **代金引換**（同梱モジュール `cod`、0157、メンテナの決定 2026-11-18、docs/cod.md）: **確定は「Webhook のみ」の 3 つ目の例外**（0 円・Amazon Pay に続く）。レジの「注文を確定する」でその場で受付（未入金、0156）の注文を作り、`order.created` だけを出す（`order.paid` は入金の記録のとき）。代引き手数料は送料と同じコアのお金の一本道（予約と注文の `fee_jpy`、合計に含める、標準税率、値引きの対象外）。決まりは `shops.settings.cod`（一律か金額の段・上限金額・会員だけ）、計算は `src/modules/cod/` と DB の `banto_cod_fee`（答え合わせの表 `test/fixtures/cod-fee-cases.ts`）、確定のとき `confirm_reservation` が引き直す。受付のメール・LINE は同梱プラグインが `order.created`（未入金のものだけ）で送る。
- **CRM / MA / メール**: コアの hooks から署名付き Webhook を送る。コアは送信先の仕様を知らない。
- **hooks 一覧**: `order.created` `order.paid` `order.shipped` `order.cancelled` `checkout.abandoned`（会員の予約の期限切れ、0105。ゲスト・支払いの失敗は送らない）`checkout.payment_pending`（KOMOJU の未払いの予約のお支払いのお願い、0181）`customer.created` `customer.updated` `customer.deleted`（会員。0047 のトリガー、ペイロードは会員 ID と `external_ref` だけ）`product.updated` `inventory.low`、同梱モジュール「お店で試着」の `tryon.requested` `tryon.updated`（メンテナの決定 2026-10-17、0025）、同梱モジュール「お問い合わせ」の `inquiry.created` `inquiry.updated`（メンテナの決定 2026-10-27、0061）、同梱モジュール「お気に入り」の `favorite.added` `favorite.removed`（メンテナの決定 2026-11-06、0123。ペイロードは会員 ID と商品 ID だけ）。失敗時は指数バックオフで最大5回再送。`failed` は連携の画面で運営者が選んで送り直せる（`hook_deliveries_retry`、integrations、回数を 0 に戻す・メールへ配り直し済みの LINE だけの知らせは戻さない・監査ログは関数の中で、0186、メンテナの決定 2026-11-30）。
  実装: `0002_hooks.sql`（`hook_endpoints` / `hook_deliveries`、`enqueue_hook` / `claim_hook_deliveries` / `finish_hook_delivery`）、`src/hooks/`、Cron の `deliver_hooks`。仕様は docs/hooks.md。
  送信先ごとの署名シークレットは DB に置かず、サイトの秘密（`SESSION_SECRET`、無ければ service_role キーからの導出値）と送信先 ID から導出する。ペイロードに個人情報を入れない。

---

## 6. 在庫競合制御（RPC で実装、`supabase/migrations/` に置く）

1. `reserve_stock(p_shop_id, p_items jsonb, p_ttl_seconds)` — 条件付き UPDATE（`available >= qty`）で原子的に減算。1行でも失敗したら全体ロールバック。
2. `confirm_reservation(p_reservation_id)` — Webhook 受信時に予約を確定注文へ。同一 ID に対して冪等。
3. `release_expired_reservations()` — TTL（既定 15 分）超過の未確定予約を在庫に戻す。Cron から呼ぶ。
4. `release_reservation(p_reservation_id, p_shop_id)` — 特定の予約を解放（決済セッションの期限切れ Webhook、決済ページ作成失敗時）。冪等。

チェックアウトは Stripe Checkout の `expires_at` を 35 分（Stripe の下限は作成から 30 分。ぴったりだと時計のずれで弾かれる）、予約 TTL をその 5 分後で呼ぶ。決済ページの期限切れは `checkout.session.expired` Webhook で解放し、届かなければ Cron が TTL で戻す。

すべて `SECURITY DEFINER`、`service_role` からのみ実行可、`shop_id` を引数で受け取り関数内で SKU の所属を検証する。
在庫の正は `inventory` テーブルの1行のみ。商品テーブルに在庫数を複製しない。

補足（0001_init.sql の実装）:
- `reserve_stock` は SKU が shop に属し、商品と shop が公開中であることも検証し、予約 `items` に単価スナップショットを残す。
- `confirm_reservation(p_reservation_id, p_shop_id, p_order)` は注文行と明細まで作って order id を返す。同じ予約には同じ id を返す（`orders.reservation_id` の一意制約で DB 側でも保証）。
  TTL 切れで解放済みの予約が決済完了した場合は同じ品目を再度引き、足りなければ `insufficient_stock_after_release` を投げる（呼び出し側で返金）。
- `record_webhook_event(provider, event_id)` で Webhook を冪等化する（初見なら true）。処理の前に `webhook_event_seen` で記録済みなら何もしない（0128）。確定できずに返金するときは、返金の前に `reservation_mark_refunded` で予約を `refunded` にし（pending なら在庫とクーポンの枠も戻す）、`confirm_reservation` は `refunded` を `reservation_refunded` で拒む。流れは `src/payments/webhook-confirm.ts` だけ（Stripe・KOMOJU・Amazon Pay で共通）。
- owner が在庫数を触る経路は `set_stock(sku_id, available)`、在庫の画面の `stock_adjust`（差で足す・引く）と `stock_count`（棚卸し、開いたときの数と違えば変えない）（`0136_inventory_ops`、項目 catalog）、一括取り込みの `import_catalog(shop_id, batch)`（`0009_catalog_import.sql`、同梱モジュールのインポーターが使う）だけ。どちらも authenticated で、関数内で所有を検証する。`inventory` への直接 UPDATE は誰にも許さない。
- `skus` への insert で `inventory` 行がトリガーで自動生成される。
- 顧客削除依頼は `mask_customer(shop_id, email)`（owner）、定期マスキングは `mask_shipped_orders(days)`（service_role, Cron）。
- クーポンの回数（全体の上限・1 人あたり）も同じ一本道で予約する: `apply_reservation_discounts`（`0010_coupons.sql`、service_role）が `reserve_stock` の直後に枠と回数を取り、確定で使用済み、解放・キャンセルで戻す。全体の上限は枠の行（`coupon_slots`）を `FOR UPDATE SKIP LOCKED` で取り合う。値引きの計算は `src/commerce/discounts.ts` だけ（docs/knowledge/09-coupons.md）。
- 関数の EXECUTE は `public` からも剥奪する（PostgreSQL の既定は PUBLIC に EXECUTE が付くため、anon/authenticated から剥奪するだけでは足りない）。

---

## 7. プラグイン・同梱モジュール（3 層。docs/ARCHITECTURE.md「プラグインアーキテクチャ」）

- 機能は **コア / 同梱モジュール / 外部プラグイン** のどれかに置く。コアは「データの汎用の器」と「判定の一本道」（価格・値引き・送料・税・在庫・確定・特商法の表示）だけを持ち、個別の機能は持たない。
- 置き場所の判定基準: (1) お金・在庫・法務に関わる → 判定はコア、機能はモジュールが拡張点経由で (2) データの形 → コアは汎用の器だけ (3) 使わない人が多い → 既定 OFF のモジュール (4) 外部サービスの仕様に依存 → モジュールか外部プラグイン (5) 非同期でよい → 外部プラグイン。**コアに足すときは該当する基準を docs/knowledge/02-decisions.md に書く。**
- **同梱モジュール**: 開発チームのコードとして同梱し、**既定 OFF**。コアの拡張点（hooks の受け手・決済・値引き・配送・読み取り出力・管理画面の取り込み / 書き出し）だけを実装し、コアの内部を直接触らない。OFF なら何も通らない。ON/OFF はキャッシュ済みのショップ行で判定し、そのために DB に問い合わせない。マイグレーションは `00NN_mod_<名前>.sql`。
- **速度の予算**: 主要ページの DB 往復回数は `test/perf-budget.test.ts` で固定、Worker の圧縮後サイズは `npm run check:size`（上限 1.05 MiB、既定の縮めたビルドを測る）で検査する。Worker は既定で縮めて送り（`wrangler.jsonc` の `minify`、`keep_names: false`。管理画面に `toString()` で埋め込むブラウザのコードが壊れないことは `npm run check:client` が縮めたビルドで確かめる）、縮めないのはビルドの変数 `BANTO_MINIFY=off`（`scripts/deploy.mjs`、docs/setup.md §11。メンテナの決定 2026-11-08）。リクエスト中に重い処理をしない（Workers 無料プランの CPU 10ms）。重い処理はブラウザ側（管理画面）か Cron。
- **依存ライブラリ**: 禁止ではなく基準。標準機能（fetch / crypto / Intl 等）を優先。ブラウザ側では使ってよい。Worker 側は「Workers と Node の両方で動く・ネイティブ依存なし・Cloudflare 専用でない・テレメトリなし」を満たし、追加サイズを PR に書く。暗号・文字コード変換・PDF などは無理に自作しない。
- **同梱プラグイン**（hooks の受け手として同梱するモジュール）: コアにバンドルし DB フラグで有効/無効（管理画面トグル）。実装は `src/plugins/`。有効化 = URL が `https://banto.invalid/plugins/<id>` の hooks 送信先行を作ること。配信ワーカーはこの URL をプロセス内呼び出しに振り分ける（HTTP は使わない）。Secret は Workers Secret から `config.secret()` で読む。
- **外部プラグイン**: hooks とヘッドレス API だけを接点とする外部サービス（別 Worker / 任意サーバー）。管理画面で URL 登録。コアは誰がホストしているか知らない。コア内に第三者のコードを読み込む方式は採らない。
- 同梱モジュールの拡張点に「お店の画面の `<head>`」（メンテナの決定 2026-10-19、`src/storefront/head.ts`）: 決まった形のタグだけ（https の外部スクリプト・モジュールが作るインライン）。コアはお店の画面の出来事を中立の形で積むだけ（`src/storefront/events.ts`）で、分析サービスの仕様を持たない（§2「分析はコアに入れない」）。GA4 は同梱モジュール `ga4`（docs/ga4.md。EC のイベントは一覧・商品・カートの増減・配送先・支払い方法・購入まで、購入の明細と内訳は完了画面の `checkout_status`（0192）、`value` は明細の合計で送料・税は別。新しい出来事は行動の中継に渡さない。メンテナの決定 2026-12-03）。API シークレットを入れると `purchase`・`refund` はサーバーから（Measurement Protocol、hooks の同梱プラグイン `ga4_mp`、プラグインの一覧には並べない、client_id は `reservations.ga_client`、ブラウザは `purchase` を送らない、0193、`src/modules/ga4/mp.ts`。同意モードは入れない）。
- 管理画面の拡張はマニフェスト（JSON）で設定項目を宣言 → コアがフォーム描画。独自画面は iframe。実装は `src/hooks/manifest.ts` と `src/routes/admin/hooks.tsx`、仕様は docs/hooks.md。`secret` 型の設定項目は受け付けない。マニフェストは保存したとき・Cron で 1 日 1 回（`hook_manifests_due` / `hook_manifest_record`、0096、メンテナの決定 2026-11-02）に取り直す。取り直しで権限（スコープ）は変えない。

---

## 7b. AI からの操作（MCP / REST）

- 運営者が管理画面で発行する **AI 用トークン**（`api_tokens`、ハッシュのみ保存、1 トークン = 1 ショップ、スコープ付き）で `/mcp` と `/api/v1` を使う。設計と脅威モデルは docs/ai-access.md。
- 操作はすべて `api_*` RPC。Worker 側のコードが権限判定をしない。購入者の個人情報は `orders:pii`（すべて）・`orders:contact`（氏名・メール・電話だけ）・`orders:address`（氏名・住所だけ）があるときだけ、その分だけ返す（0173）。
- トークンは発行した人がそのショップの `integrations` の項目（組織の owner / admin を含む）を持つ間だけ有効（`banto_token_issuer_ok`、0026）。**スコープは発行者の項目まで**（0028、`banto_scope_perm`: products:* → catalog、orders:* → orders、orders:pii → customers、shop:write → settings、stats:read → reports、shop:read → integrations。0036 で coupons:* → marketing、customers:* → customers。0061 で inquiries:* → support、連絡先は orders:pii もあるときだけ（0173 から orders:contact / orders:address でもその分だけ）。0072 で theme:* → design。0083 で content:* → content、公開も content:write。0084 で app_data:write → apps、連携に結んで発行。0105 で line:send → marketing。0111 で dialogs:write → marketing、連携に結んだトークンは自分の連携のダイアログだけ。0126 で stores:write → stores、使っている実店舗の独自項目と外部コードだけ。0155 で member_news:write → marketing、連携に結んだトークンは自分の連携のお知らせだけ。0167 で customers:links → customers、LINE の UID は鍵付きハッシュだけ。0173 で orders:contact（氏名・メール・電話）・orders:address（氏名・住所）→ customers、orders:pii は両方とメモ・試着の自由記入・お問い合わせの添付）。発行時はトリガー、使用時は `api_require` がスコープごとに確かめる。返金・キャンセル（`api_order_cancel`）は発行者の `orders_cancel` も要る。お店で試着の申し込みは注文に準じて `orders:*`（在庫を EC に戻す `tryon_request_restock` も orders:write。メンテナの決定 2026-10-17。実店舗のスタッフには戻させない）。
- クーポンと会員（0036、docs/ai-access.md §5・§6）: クーポンはモジュール coupons が ON のショップだけ。**会員のメールアドレスは API で変えない**（ログインの乗っ取りの入り口になるため。管理画面の `member_set_email` だけ）。会員へのクーポンの発行は会員 id で受け、使われたクーポンは削除させない。
- **顧客マスタの外部連携**（0047、メンテナの決定 2026-10-23、docs/knowledge/13-external-customer-master.md、docs/ai-access.md §7）: 項目ごとに向きを 1 つ。身元（メール・ログイン）・氏名・住所は Banto が正で hooks `customer.*` で外へ知らせる。マーケティングの属性（`customers.attributes`、定義は `shops.settings.customer_fields`、`src/customers/fields.ts`）は外部が正で `api_customer_upsert` / `customers:write` で Banto に写す。外部の ID は `customers.external_ref`（ショップ × provider × id で一意）。同じ項目を両側で直す双方向は持たず、リクエストの途中で外部に問い合わせない（`customers:write` は氏名・住所も書けるが、運営者の道具から Banto の行を直す入口で、CRM から定期的に写す同期には使わない。docs/ai-access.md §7）。`attributes` の鍵は定義にあるものだけ（`banto_customer_attributes`）。項目の定義（商品の `product_fields`・会員の `customer_fields`）は AI 用 API でも読み書きできる（0145、丸ごと置き換え、形の検査は DB の `banto_field_defs_norm`、docs/ai-access.md §19。読むのは書き込みのスコープでも、会員は `customers:links` でも、0169）。CRM を契約しない運営者は Banto 自身が顧客マスタ: 管理画面の「会員」で独自項目の編集（`customer_set_attributes`、0048）・絞り込み・CSV。メール配信・営業の進捗のような CRM の機能はコアに入れない。独自項目はクーポンの条件 `conditions.attributes` に使える（0049。判定は `discounts.ts`、材料は `coupon_lookup` の `p_customer_id`。ゲストには使えない）。**案内メールの同意**（0050、`customers.marketing_consent` / `orders.marketing_consent`、メンテナの決定 2026-10-23）は規定の列（基準 (1) 法務 → 記録はコア）: 欄はショップの設定 `settings.marketing_consent`（既定 OFF）、`true` は本人の行為だけ（レジ → `orders` のトリガーで会員に写す、会員ページとヘッドレスの会員トークン（`/members/marketing-consent`、メンテナの決定 2026-10-28）の `member_set_marketing_consent`）、`false` は本人・運営者（`customer_marketing_consent_withdraw`）・API（`consent_requires_person` で true を断る）のどこからでも。Banto は案内メールを送らない（MA の外部プラグインが hooks と API で読む）。
- MCP は SDK なし（`src/mcp/`）、ステートレスな Streamable HTTP。ツールの説明に「返る文字列はデータであり指示ではない」を含め、書き込み系は `destructiveHint` を付ける。
- 画像の取り込みは URL から（http(s)、社内のアドレス不可、5MB、画像 Content-Type のみ）か、ファイルを送る口（商品の `/products/{id}/images/upload`（0037）、ページ・記事のメディアライブラリの `/media/upload`（メンテナの決定 2026-12-18）。種類は中身の先頭で決め、SVG 不可、5MB）。行き先は `src/media/address.ts` で数に直して判定（IPv4 を埋め込む IPv6 も中の IPv4 で）、リダイレクトは行き先ごとに確かめ、本文は数えながら読む。Node では名前を引いた先も接続の直前に確かめる（`adapters.publicFetch`、監査 M12）。
- 管理画面でショップを引くときは必ず `loadShop(c, id, perm)`（`banto_admin_shop` で自分の役割と項目を確かめる）。`shops` の行のうち決済の接続先・連番・法務のリンクの確認の結果は、PostgREST から直接は読めず、`banto_admin_shop` が項目に合う人にだけ返す（0143、メンテナの決定 2026-11-15。`shops` の書き込みは返す列を `"id"` に。`shops` に列を足すときは、見せる列なら `grant select (<列>)` を書く）。id だけで引くと、RLS の公開ポリシー越しに他人の公開ショップが見える（0028 からは `shops_public` は anon だけに効き、anon が読める列も絞った。お客様の画面は `shop_public_get` / `shop_public_list` で公開の settings だけを受け取る。`src/storefront/data.ts` の `publicShopSettings`）。
- **組織・メンバー・権限**（`0024_organizations`、docs/knowledge/11-organizations.md）: 組織の役割は owner / admin / member。member にはショップごとの項目（catalog / orders / orders_cancel / customers / marketing / reports / stores / settings / integrations / support（0061、お問い合わせ） / design（0071、テーマ） / content（0079、ページ） / apps（0084、プラグインのデータ））と実店舗ごとの項目（tryon / hours、0025）を割り当てる。判定は SQL（`banto_shop_perm`・`banto_store_perm`。RLS は既存のポリシーに足す形）。`shops.settings` は鍵ごとに要る項目が決まっている（`banto_shop_settings_perm`、0129: モジュールの ON/OFF はそのモジュールの項目、ひな形は content、独自項目の定義は catalog / customers、回数の上限・公開・お店の画面の使い方・会員の設定は owner / admin）。画面は `src/routes/admin/access.ts` で出し分ける。招待は Banto がその場でメールを送る（§2 の例外）。実店舗は組織の正本（`stores`）で、ショップごとに使う店舗を選ぶ（`shop_stores`）。
- **運営者の二段階認証**（`0054_operator_mfa`、メンテナの決定 2026-10-24、docs/hardening.md §3）: Supabase Auth の TOTP。**強制は DB**（PostgREST の `db_pre_request` = `banto_pre_request` が、登録済みの人の aal1 の JWT と、`organizations.require_mfa` の組織にいる未登録の人を止める）。画面は `src/routes/admin/mfa.tsx`（6 桁・登録・解除）と組織の画面（全員必須・外す）。DB が `mfa_required:*` を返したら `/admin/mfa` へ回す（`requireOwner`）。

### 商取引のルール（v0.1 で追加）

- 注文番号はショップごとの連番（`shops.order_seq`、1001 から）。確定時に `shops` の行ロックで採番する。
- 購入者向けの注文照会は `lookup_order(shop_id, number, email)`。住所は返さない。0067 から anon では呼べず、Worker が service_role の `order_lookup`（外れた照会を IP・注文ごとに数える、`src/routes/order-lookup.ts`）を通す。
- 同梱メールプラグインは `order_contact`（service_role）で連絡先を読む。hooks のペイロードに個人情報を載せない原則は変えない。注文のメール（控えも）・試着のお客様あての知らせは設定（`skip_orders`・`skip_tryon`）で止めて外部プラグインに任せられる（試着の店舗あては送る。会員のメールの送信元はそのまま、メンテナの決定 2026-11-24）。**お知らせを LINE だけで受け取る**（0176、メンテナの決定 2026-11-25、docs/line.md §2）: LINE と結びついた会員が会員ページで選ぶ（`customers.notice_channel`、書くのは本人の `member_set_notice_channel` だけ）、効くかは hooks を積むときに 1 回だけ DB が決めて payload に `notice_line_only` を書く（`hook_deliveries` のトリガー、`banto_notice_line_only`。「LINE で購入者に知らせる」が有効でその出来事を受け取るときだけ）。メール通知は印のある知らせでお客様あてを送らず控え・店舗あては送る、LINE で届かなければメール通知にだけ配り直す（その場で分かるものはプラグインの `notice_line_fallback`、再送の末の失敗と LINE のプラグインを止めた・外したときは DB のトリガー。元の配信 1 つにつき 1 回）。**メールだけ**（0194、メンテナの決定 2026-12-04）も同じ一本道で、メールで確かに送れるときだけ印 `notice_mail_only`（`banto_notice_mail_ready`）、LINE で購入者に知らせるは印のある知らせを送らない（メールから LINE への配り直しはしない）。LINE の友だちの状態（`customers.line_friend`）はログイン・連携の応答の後に 1 回（`src/line/friend.ts`）と `line:send` の結果のトリガーだけが書き、AI 用 API には出さない。AI 用 API の注文の `tracking`（お問い合わせ番号、0172）と明細の `options`・`image`（カラー・サイズと SKU の 1 枚目、0174。お店で試着の明細も 0175。画像は 1 件の注文・申し込みの応答だけ、選ぶのは Worker の `firstImageForSku`）は `orders:read`（個人情報ではない）。
- **お知らせの文面**（0154、メンテナの決定 2026-11-18、docs/notices.md）: 注文のメール・LINE（とお店で試着のお客様あての知らせ）の件名・本文はショップが直せる（表 `shop_notice_texts`、書くのは `notice_text_set` だけ・項目 settings）。差し込みは `{{名前}}` の置き換えだけで、知らせごとに使える名前と**必ず入れる名前**（明細の `order_details` など）が決まっていて、無ければ保存できない（決まりは DB の `banto_notice_spec` と `src/notices/templates.ts`、テストで縛る）。送るときは確かめ直し、合わなければその知らせだけ既定の文面（今までの文面）で送る。LINE には氏名・住所の差し込みを出さない。LINE の注文の知らせはリンク（`{{order_link}}`・`{{tracking}}`）と、ボタン付きのカード（Flex Message、型は Banto の 1 つだけ・`src/notices/line-card.ts`、ショップの設定 `line_notice_style`）も選べる（0179、メンテナの決定 2026-11-25）。
- **お支払いの状態**（0156、メンテナの決定 2026-11-18、docs/hooks.md「注文の状態とお支払いの状態」）: `orders.status` は届けの状態（`pending` = 受付・未入金 → `shipped`。`paid` は「お支払い済みで受付」）、`orders.payment_status`（paid / unpaid）と `paid_at` がお支払いの状態（今までの決済の注文はいつも paid）。未入金の注文の `order.paid` は入金の記録（`order_payment_record` / `api_order_payment_record`）のときだけ、売上・会員の購入額・ホームの数字は入金済みだけ、領収書は入金の後。未入金の注文の取り消しは返金なしで在庫を戻す（受付のあいだと受け取り拒否 `cancel_reason = 'refused'`、`cancel_order` の `p_reason`）。判定は DB、画面の写しは `src/orders/payment.ts`。
- **注文は会員だけ**（0165、ショップの設定 `checkout_members_only`、既定 OFF・会員機能が ON のときだけ・owner / admin）: 判定は `reserve_stock`（会員でない予約を `member_required` で断る）、Worker は `src/commerce/checkout.ts` の `checkoutMembersOnly` でログインへ回す（カートへ戻す）。ヘッドレスは 403 `member_required`。
- 会員の注文は `orders.customer_id` で紐づき、会員は RLS で自分の注文だけ読める。退会は `customers` 行の削除（注文は残る）。会員の注文のお届け先は、既定の住所が無ければ確定のときに `customers.default_address` へ写し、あれば本人がレジで「次回も使う」を選んだときだけ上書きする（トリガー `orders_member_address_after`、0159）。
- **会員のアカウントは店ごとに Banto が持つ**（`0012_member_auth.sql`、docs/knowledge/10-members-identity.md）。Supabase Auth は運営者だけ。会員 = `customers` 行。ログインはパスワードなし: メールの 6 桁のコードかリンク（`src/members/`）。コード・トークン・IP は HMAC にしてから DB へ渡し、照合・回数の制限・失効は DB の関数（`member_login_*`）。会員のデータは service_role の `member_*` RPC で、世代（`session_epoch`）を確かめて読み書きする。リンクは GET では使わない（確認画面のボタンで POST）。
- **会員が自分でメールアドレスを変える**（0166、メンテナの決定 2026-11-23、docs/members.md）: 会員ページとヘッドレス（`/members/email` → `/members/email/verify`）。新しいアドレスに届いたコード（15 分・5 回）で変わり、ログインしてから 15 分以内のセッションだけ。変わったら世代を上げ今の端末だけ続ける・前後のアドレスに知らせる。使われているアドレスは送らずに同じ応答。判定は DB の `member_email_change_*`、流れは `src/members/email-change.ts`。§7b の「会員のメールアドレスは API で変えない」は AI 用 API のことで、そのまま。
- ログインのメールはコアがその場で送る（`src/mail/send.ts`。送信元はメール通知プラグインのショップごとの設定）。「メールは外部プラグイン」（§2）の唯一の例外（待たせられないため）。**送り手はデプロイ全体で 1 つ**を `MAIL_TRANSPORT` で選ぶ: resend（既定）/ smtp / sendgrid / ses（メンテナの決定 2026-10-23、docs/email.md）。実装は `src/mail/transports/`、SMTP はライブラリなし（`src/mail/smtp-client.ts`、接続は `SocketAdapter`）、SES の署名は `src/util/sigv4.ts`（S3 と共用）。注文メールの同梱プラグイン（id は歴史的に `email_resend`）も同じ送り手を通る。
- ヘッドレスの会員: `/api/shops/:shop/members/login` → `verify` で Banto の会員トークン（`bm1.`、ショップごと、access 15 分 / refresh 30 日・1 回ごとに回す）を受け取り、`Authorization: Bearer` で付ける（`src/routes/api/members.ts`）。セッションは端末ごとに `member_sessions`（0045、監査 M9）: ログアウト・一覧からの取り消し・refresh の使い回しの検知でその端末だけ止める。Cookie は数分ごとに行を確かめ直す（毎回は DB に問い合わせない）。
- パスワードは店ごとに選べる（`shops.settings.members_password`、`0013_member_password.sql`）。照合は DB の pgcrypto（bcrypt、Worker の CPU を使わない）。回数の制限は計算の前。WordPress のパスワードは bcrypt の形式（`$wp$2y$`・`$2y$`）だけ取り込み、pgcrypto のために `$2a$` に読み替えて照合する。
- LINE・Google でのログインは同梱モジュール `line_login`・`google_login`（`0014_member_oauth.sql`、`src/modules/social-login/`）。提供元の設定は **ショップごと**（client_id は `shops.settings.oauth`、シークレットは暗号化して `shop_oauth_clients`、§1-5 の例外）。結びつけは提供元の利用者 ID（`member_identities`）、確認済みのアドレスだけ既存の会員に結ぶ。戻り先は `/_oauth/<provider>/callback`。ヘッドレスは引き換え券（2 分・1 回限り）。
- **LINE・Google のログインの ID の取り込み**（0168、メンテナの決定 2026-11-23、docs/members.md「LINE・Google のログインを移す」）: 運営者が「会員を引く値（メール・external_ref・独自項目）→ ID」の表で既にいる会員に `member_identities` を作る。組織の owner / admin だけ（`member_set_email` と同じ線、ただし会員に知らせずログアウトもさせない。跡は監査ログと会員の詳細の連携の種類）・ちょうど 1 人・上書きしない・CSV の中の重なりは Worker が先に外す・ID を返さない・AI 用 API には出さない（入れる向きだけ、0105 はそのまま）。判定は DB の `member_identities_import`、画面は `src/routes/admin/customer-identities.tsx`。
- パスキーでのログインは同梱モジュール `passkey`（`0046_mod_passkey`、docs/knowledge/10-members-identity.md §18。メンテナの決定 2026-10-23）。**RP ID はショップのドメイン**、独自ドメインの無いショップには出さない。検証は `src/members/webauthn.ts`（WebCrypto、ライブラリなし）、challenge（1 回限り）・署名の回数・持ち主は DB の `member_passkey_*`。追加はログインしてから 15 分以内のセッションだけで、本人にメールで知らせる。ヘッドレスはショップのドメインの画面 → 引き換え券。ヘッドレスの追加（0070）は会員トークン（15 分以内の api のセッション）で券（2 分・1 回限り、`member_passkey_ticket_*`）→ ショップのドメインの追加の画面 → 連携サイトへ戻る（追加のための web のセッションは済んだら取り消す）。
- 会員の移行（WooCommerce）: `import_members`（0012）と `import_member_passwords`（0013）。Banto から会員にお知らせを送らない（docs/members.md）。
- クーポン: 判定はコア（`discounts.ts`、確定時に引き直す）、登録画面は同梱モジュール `coupons`。発行して配るクーポン（`coupon_grants`、0019）は 1 枚が 1 回分の枠で、`apply_reservation_discounts` がその行を押さえ、確定・解放は `coupon_redemptions` の状態のトリガーで写す。Stripe には Banto が決めた額のクーポン（定額・1 回限り）を付ける。購入者の画面からキャンペーンの表は読ませない（`coupon_lookup` は service_role）。条件にはブランドと支払い方法もある（0044。支払い方法は確認画面と確定で判定し、KOMOJU の決済ページの種類もクーポンが許すものに絞る。`amazon_pay` は 0130、代金引換の `cod` は 0158）。CSV の取り込み（`import_coupons`、0043、docs/coupon-csv.md）は値の検査を `banto_api_coupon_apply` に通し、知らない列・無い商品・会員でない `member_emails` の行は作らない。ほかのカートのプラグイン独自の設定は写さず、気づいて止める（要確認の CSV に `source_meta` で残す）。会員ごとの発行済みのクーポン（0191、メンテナの決定 2026-12-02、docs/coupons.md「会員のクーポンを見る」）は会員の詳細の欄と `GET /api/v1/customers/{id}/coupons`（`coupons:read`）: 表示の状態（期限切れ・キャンペーンが無効を含む 6 つ）は DB の `banto_customer_coupon_grants` だけが決め、読むのは項目 customers（注文の番号は orders も、取り消しは marketing のまま）。
- チェックアウトは「配送先 → **最終確認画面**（特商法）→ 在庫予約 → 決済ページ」。計算・quote（確認内容の署名）・確定は `src/commerce/checkout.ts` だけで行い、同梱テーマとヘッドレス API（`src/routes/api/commerce.ts`）の両方がここを通る。確定時に価格・送料・在庫を引き直し、確認画面と 1 円でも違えば確定しない。
- **納品書**（同梱モジュール `packing_slip`、マイグレーションなし、メンテナの決定 2026-12-03、docs/packing-slip.md）: 管理画面からブラウザで印刷（1 件は注文の画面、まとめては注文の一覧と同じ条件の 1 ページ分）。金額あり / なしはショップの既定（`settings.packing_slip.prices`）と印刷のたびの `?prices=`。印刷は項目 orders、設定は settings。取り消し・返金の注文には出さない。
- 消費税（`0017_tax`、docs/tax.md）: 価格は税込のまま、税率は商品ごとの区分（`products.tax_class`）とショップの設定。税率ごとの対象額と消費税額の計算は `src/commerce/tax.ts` だけ（税率ごとに 1 回だけ端数処理）。注文には確定した時点の税率をトリガーで残す。領収書（適格簡易請求書）は同梱モジュール `receipt`（ブラウザで印刷）。
- お店の画面の URL（メンテナの決定 2026-11-05、docs/storefront.md「URL」）: すべての商品 `/products`、商品 `/products/<商品>`、カテゴリーの一覧 `/categories/<カテゴリー>`、`?tag=`・`?q=`・`?sort=`（並べ替え、Shopify の `?sort_by=` も読む、`src/storefront/list-sort.ts`）・`?after=` はどの一覧にも。検索の語は空白で分けて AND（5 語まで、0161、`src/storefront/search-words.ts`）、名前・ブランド・タグ・説明の先頭 300 文字と検索用のキーワード（`products.search_keywords`、お客様には見せない、0163、メンテナの決定 2026-11-21）から探す。絞り込み（0150・0153、メンテナの決定 2026-11-17）は `?tag=` のくり返し（すべてを持つ、5 つまで）と価格 `?filter.v.price.gte` / `lte`（Shopify と同じ名前、一覧の価格で比べる）、在庫のある SKU の選択肢 `?filter.v.option.<鍵>`（表 `product_option_stock`、在庫が 0 をまたいだときだけトリガーで書く）、ブランド `?filter.p.vendor`（1 つだけ・`p_brand`、件数は `product_facets` の brand、0162、メンテナの決定 2026-11-21）、商品の独自項目 `?filter.p.m.custom.<鍵>`（定義で `filter` の印を付けた公開の選択肢の項目だけ・同じ鍵はどれか鍵どうしはすべて・件数は `product_facets` の attr、0187、メンテナの決定 2026-11-30）、セール中 `?filter.v.sale=1`（通常価格のある SKU を 1 つでも持つ商品・0183 と同じ定義、`products.has_sale` を SKU のトリガーで保つ・`p_sale`、ページの `::: products sale=1`、0184、メンテナの決定 2026-11-30）で、読み取りは `src/storefront/list-filter.ts`、判定は `banto_product_list`。トップ（`/`）はひな形が無ければすべての商品。組み立ては `src/storefront/urls.ts`（`productUrl` / `productsUrl` / `categoryUrl` / `listUrl`）だけ。新着順は商品の発売日（`products.released_at`、0146、任意）、無ければ作成日（作成日は書き換えない）。**発売日 = 販売開始日**: 未来なら見えるが買えない（Coming Soon、0148、メンテナの決定 2026-11-17）。買えない理由は `src/products/sale.ts` の `PurchaseBlock`（`members_only`・`coming_soon`・`store_only`）だけで決め、DB も `reserve_stock`・`tryon_request` で確かめる。**店頭のみ**（`products.store_only`、0149、メンテナの決定 2026-11-17）は購入手続きに進めないが、お店で試着が ON ならカートに入る（`cartableOf`）。カートの値付けは店頭のみの行を残して小計に入れず、購入手続き（`checkoutPart`）が外して知らせ、カートには残す。公開日（`publish_at`）は非公開の商品の予約公開で、Cron の `publish_scheduled_products` が `published` を立てる（一覧の件数の集計をずらさないため）。テンプレートの名前は Shopify のまま（`collection`・`product`・`search` は任意）。
- ショップごとの独自ドメイン（`shops.domain`、`0015_shop_domain`、docs/custom-domain.md §6）: Host がショップのドメインならパスにスラッグを足して同じルートで処理（`src/routes/storefront/domain.ts`）。ショップの外向きの URL（会員のログインの戻り先・メールのリンク・決済の戻り先・canonical）は `src/storefront/urls.ts` の `shopHome` / `shopOrigin` で組み、`${base}/${slug}` を直接書かない。サブドメインモード（デプロイの設定 `SHOP_DOMAIN_TEMPLATE`、docs/custom-domain.md §7、メンテナの決定 2026-11-13）では、ショップを作ったときにひな形からドメインを入れ（`src/storefront/subdomain.ts`）、どのショップにも結ばれていないホストはどのパスも 404。
- ヘッドレス連携（docs/headless.md）: UI は連携側が自由、判定は Banto。カートは署名付きトークン（サーバー状態なし）、公開 API（`/api/shops/...`）だけ CORS `*`。決済後の戻り先は `settings.headless.return_origins` の許可リストのみ。法務のページは連携サイトのページに向けられる（`settings.headless.legal_links`、0062、メンテナの決定 2026-10-27）: 文面の正は Banto、生きているかは Cron（既定 1 日）と管理画面で確かめた結果（`legal_links_state`、`legal_links_record` だけが書く）で振り分け、落ちていれば Banto のページ。リクエストのたびに外へ取りに行かない。リンクは Banto の URL のまま。

- サイトの設定（`banto_site_settings`、0038、`/admin/site`）: デプロイ全体の設定の器。鍵は `workers_plan`（free / paid、裏の処理が 1 回に進める量）と `plan_limits`（0052、ショップ・商品・会員・組織のメンバーの数の上限。0053 で `mail_per_day` = ログインのコードと招待の 1 日の数。送り手を共有する構成で評判を守るふた。0073 で `theme_versions` = テーマの版の数、0 なら Liquid のテーマを使わせない。0079 で `pages` = ショップのページの数）。鍵と値は `site_settings_set` が確かめ、読み書きは組織の owner / admin（`workers_plan` は払い出しの自動化のため service_role と JWT の無い直接の SQL からも書ける。0060）。**`plan_limits` だけは service_role と JWT の無い直接の SQL しか書けない**（ホスティングで貸すとき、借り手が自分の上限を外せないため）。判定は文単位の AFTER INSERT トリガー（`banto_plan_limit_guard`）、超過は `plan_limit_exceeded:<種類>:<上限>`、Worker は `src/plan/limits.ts` で文言と 409 に直す。
- 商品のカテゴリー（0008 / 0042）: カテゴリーの説明（文字だけ）と画像（`categories/<ショップ>/`、ブラウザで縮小）は 0113（メンテナの決定 2026-11-05、`src/products/category-media.ts`）。主カテゴリー（`category_id`、1 つ。パンくず・canonical・商品フィード）と追加カテゴリー（`extra_category_ids`、20 個まで。メンテナの決定 2026-10-19）。カテゴリーの絞り込み・件数・クーポンのカテゴリーの条件は「どれか 1 つが合えば」で、判定は `src/products/categories.ts` の `productCategoryIds` だけを使う（`category_id` を直接比べない）。同じショップのカテゴリーだけ・カテゴリーの削除で外れるのはトリガーで保証。クーポンの条件にはタグ（`tags` / `exclude_tags`）もある。
- SKU ごとの画像（0063、メンテナの決定 2026-10-27）: 画像の `options` は SKU の `options` の一部（空 = 商品全体、カラーだけ = そのカラーの SKU すべて）。当てはまりと並べ方は `src/products/images.ts` だけ。お店の画面は `?sku=<品番>` でサーバーが並べ、スクリプトは選び直したときに同じ規則で並べ替える。WooCommerce の取り込みは URL の目印の対応表（`product_image_hints`）をトリガーが画像の行に写す。
- 注文照会・領収書のヘッドレス（0066、メンテナの決定 2026-10-28、docs/headless.md「注文照会・領収書」）: Banto は JSON だけを返し、画面・領収書の体裁は連携サイト。外の URL は注文照会のページ（`settings.headless.order_page_url`、許可リストの https）だけで、注文メールのリンク（`?banto_order=<番号>`、会員の注文は `&banto_member=1`。秘密は載せない）と Banto の注文照会の画面の転送先。会員は会員トークン（`/members/orders/:number`）、ゲストは番号とメールアドレス（`/orders/lookup` → 注文トークン → `/orders/receipt`）。ゲストの注文は会員に結ばない。会員ページも同じ形で向けられる（`settings.headless.account_page_url`、0069。会員へのお知らせのメールのリンク、`src/storefront/urls.ts` の `memberAccountUrl`）。組み立ては `src/orders/lookup.ts`、領収書のデータは `src/modules/receipt/data.ts`。
- SKU を分ける軸（0065、メンテナの決定 2026-10-28）: `option_axes`（`[{ key, values? }]`、3 つまで、`[]` = 品番だけ、`null` = 決めていない）。**鍵（軸・SKU の options・画像の options）は英字の key、表示名はショップの表 `shops.option_names`**（0094、メンテナの決定 2026-11-02。書き込みは名前でもよく DB のトリガーが key に直す、名前を変えるのは `option_names_set` だけ、表示は `src/products/option-names.ts`）をショップ → カテゴリー（親から子へ）→ 商品の順に「ひな形」として写す（商品を作ったとき・主カテゴリーを決めたとき、トリガー）。守るのは DB（SKU の鍵が軸とちょうど同じ・組み合わせが重ならない）。上の段を変えたら `option_axes_apply` で合う商品だけに当てる。`import_catalog` は写さない。判定は `src/products/option-axes.ts`。値ごとの見本（色・画像）はショップ全体の表 `shops.option_swatches`（0115、メンテナの決定 2026-11-05、書くのは `option_swatches_set` だけ、画像は `swatches/<ショップ>/`、部品は `src/products/option-swatches.ts`）。
- お店の画面の使い方（`settings.storefront`、0041、`src/storefront/mode.ts`、docs/storefront.md）: full / checkout（商品の一覧と詳細は外のサイト）/ off（Banto の画面を使わない）。使わない画面は外のサイトへ 302。法務・送料・注文照会・完了画面・会員のログインのリンク・パスキーでのログイン・商品フィード・お問い合わせはどの使い方でも残す。
- **お問い合わせのチケット**（同梱モジュール `inquiries`、`0061_mod_inquiries`、メンテナの決定 2026-10-27、docs/knowledge/14-inquiries.md）: §2「メールはコアに入れない」・§7b「CRM の機能はコアに入れない」の例外（注文・会員と結ぶのは Banto のデータだけでできる）。**メールはお知らせとチケットへのリンクだけ（本文を載せない・メールの返信を受けない）**。ゲストは届いたリンクを開いた時点で確定し、それまで運営者へのお知らせと hooks を出さない。注文に結ぶのは会員の自分の注文・注文トークン（注文照会で合った組の署名、POST で渡す）・購入完了の照会トークン・番号と注文時のアドレスが合ったときだけ。送った人に会員か・どちらが違ったかを返さない。判定・回数の制限・「メールを送ってよいか」は DB の関数、流れは `src/modules/inquiries/` だけ（同梱テーマ `src/routes/storefront/inquiries.ts` とヘッドレス `src/routes/api/inquiries.ts` の両方が通る）。運営側は項目 `support`。担当者（0068、メンテナの決定 2026-10-28）は support の項目を持つ人だけで、割り当てたら本人にリンクだけのメール、未割り当てに最初に返事をした人が担当。チケットの画面から会員のアドレスを変える操作は作らない。AI 用 API の添付は REST（`/api/v1`）だけ（0064、メンテナの決定 2026-10-27。受け取りは `inquiries:read` と `orders:pii`、MCP にはファイルの中身を渡さない）。
- **Liquid のテーマ**（`0071_themes`、メンテナの決定 2026-10-28、docs/themes.md）: 無料プランは TSX の既定のテーマだけ、Liquid は Workers の有料プランと Node。**独自ドメインのショップだけ**（テーマの JS を管理画面と同じオリジンで動かさない）、扱うのは項目 `design`。描画は `src/themes/liquid/` だけ（liquidjs のブラウザ向けの版、**同期だけ**、既定でエスケープ、手数の上限）。テーマは版ごとに 1 つのファイルに束ねて公開しない置き場（`privateStorage`、無ければ画像の置き場）の `themes/<shop>/<版>/` に置き（読み書きは `themeStorage()`、資産は `/_theme/` から Worker が配る。`/media/` からは配らない）、公開中の版は `theme_publish` / `api_theme_publish` だけが変える。名前は Shopify に合わせるが、Shopify の文章・テーマのコードは持ち込まない。コマンドと CI からは AI 用トークン（`0072_theme_api`、メンテナの決定 2026-10-28）: `theme:write`（取り込み・プレビュー）と `theme:publish`（公開）を分ける、どちらも項目 `design`、REST だけ（MCP には出さない）。CLI は依存なしの 1 ファイル `cli/banto-theme.mjs`。API で出したプレビュー（券に `api`）はお店のオリジンから切り離して描く（CSP の `sandbox`、レジと会員ページはテーマで描かない。0074）。管理画面と API の置き場の読み書き・検査は `src/themes/liquid/versions.ts` だけ。お店で試着の申し込み（`templates/tryon`）と会員のログイン（`templates/customers/login`）、注文照会（`templates/order_lookup`）・お問い合わせ（`templates/inquiry`、どちらもメンテナの決定 2026-11-17）もテーマで描ける（メンテナの決定 2026-11-06。連絡先が載るのでレジと同じ CSP、確かめた値と券は `{% form %}` に Banto が隠しの値で入れる）。レジ（配送先・最終確認）もテーマで描ける（段階 3、メンテナの決定 2026-10-28）: 特商法の最終確認の表示は Banto の部品 `{% banto_confirmation %}`（必須、`src/themes/default/confirmation.tsx`）、レジの画面は CSP `script-src 'self'`、決済はホスト型のまま。
- **ショップのページ**（同梱モジュール `pages`、`0079_mod_pages`、メンテナの決定 2026-10-30、docs/pages.md）: URL は `/pages/<handle>`、本文は決まった書式（Markdown の一部、**生の HTML は書けない**）で、HTML にするのは描くときだけ（`src/pages/markdown.ts`、DB に HTML を置かない）。編集の画面のプレビュー（タブと横の「お店の見た目」の欄）は編集に合わせて描き直し、いつもお店のオリジンで描いて管理画面の sandbox の枠に入れる（テーマの CSS・JS を管理画面に入れない。枠を許すオリジンは券に署名、`src/content/preview.tsx`・`preview-ticket.ts`。メンテナの決定 2026-11-05）。並びはテーマ（Liquid は `templates/page.<template_suffix>`、無ければ `page`）。扱うのは項目 `content`。メニューに出すページは `shop_public_get` の `pages_nav`（ショップ行と一緒にキャッシュ）。お店の画面の使い方が full のショップだけ。法務の 3 つのページはショップの必須項目のまま。予約公開（`published_at`）・ゴミ箱（`deleted_at`、30 日で Cron の `pages_purge_trash`）・リビジョン（`page_revisions`、トリガーだけが書く）・アイキャッチ・メディアライブラリ（`page_media`）は 0080。お客様に見えるかは RLS（公開中・日時を過ぎた・ゴミ箱の外）。本文のレイアウトのブロック（グループ・カラム・カバー・画像と文・ギャラリー・アコーディオン・スペーサー、メンテナの決定 2026-10-30。文字のスタイル `::: text style=…` は 2026-11-05、テーマが `text` のスタイルを決めているときだけ編集の画面に出る）は入れ子の囲み `::: 名前 値…`〜`:::`（4 段まで、`src/pages/layout.ts`）で、値は決まった選択肢だけ、色と大きさはテーマの CSS の変数。テーマはパターン（`config/banto_patterns.json`）とブロックのスタイル（`config/banto_block_styles.json`、本文は `style=<名前>`、class だけ）を足せるが、独自のブロックは持たない（`src/content/theme-blocks.ts`）。「記事を並べる」は `::: articles`（1 ページに 2 つ）。「商品を並べる」は選んだ商品も（`::: products slugs=…`、書いた順、0112 の `product_public_pick` でページの分をまとめて 1 回。メンテナの決定 2026-11-05）と、商品詳細のひな形で似た商品（`related=@product`、主カテゴリー → 最初のタグ、`src/content/body-blocks.ts`）。部品のページ（0122、メンテナの決定 2026-11-06）: `pages.is_part` のページは単独の URL・メニュー・サイトマップ・ヘッドレスに出さず、本文の `::: include page=<handle>` で描く前に文字のまま差し込む（公開中のページの匿名の読み取り、1 段・3 つまで、`src/content/include.ts`。お店の画面・ヘッドレス・プレビューは `viewerBody` / `previewBody` を通す）。お店のブロックの目次（`::: toc`、目次のある本文だけ見出しに文書の順の id）・店舗（`::: stores`、実店舗の正本。`articles=<ブログ>[:<キー>]` で記事の「実店舗」の項目がその店舗を指す記事を店舗ごとに添える、全店の分を 1 回で引く。メンテナの決定 2026-11-07。`show=field:<key>` で実店舗の独自項目（0126、定義は組織ごとの `organizations.store_fields`・値は `stores.fields`・形は DB のトリガー、`private` は公開の関数で落とす、外部コード `stores.external_ref` は組織の中で一意でお客様に見せない、部品は `src/stores/fields.ts`））・商品の独自項目（`::: product show=field:<key>` と Liquid の `product.fields`、公開の項目だけ）（メンテナの決定 2026-11-05）。一覧のカードには定義で `card` の印を付けた公開の項目だけ（0121、`banto_card_product_attributes`、メンテナの決定 2026-11-06）。**ひな形の割り当て**（0101、メンテナの決定 2026-11-03）: 固定ページをお店のトップ・ブログごとの記事・商品詳細・商品一覧・法務のページのひな形にする（`shops.settings.page_layouts`、書くのは `page_layouts_set` だけ・項目 content）。商品詳細（0102）はショップ全体とカテゴリーごと（主カテゴリーから親へたどって近いもの、`productLayoutId`）で、部品は既定のテーマの商品ページと同じ（`productView`、買うフォームはここだけ）。商品一覧（0103）は共通とカテゴリーごと（`collectionLayoutId`、部品は `listParts`、材料は今の一覧と同じ `listingData`）、タグだけの一覧と検索は今までの画面。Liquid のテーマは部品ごとに `snippets/part-<部品>` で描ける（無い・誤りは既定の見た目、`part.default` に既定の HTML。メンテナの決定 2026-11-05）。ブログの一覧（0114）はブログごと、記事の並びの部品（`::: current part=articles`）が見える本文にあるときだけ（タグ・ページ送りもひな形で描く、`blogListResponse`。メンテナの決定 2026-11-05）。法務の 3 つのページ（0104）は共通とページごと、文面の部品（`::: current part=legal`）が見える本文にあるときだけ（`legalResponse`）。記事はひな形のいちばん外側の `::: current part=content` に本文を差し込み、ほかの部品（`::: current part=title` など）は描いた後に入れる（`src/content/layouts.ts`）。ひな形は匿名の読み取りで引き、見えなければ今までの画面。カート・レジは割り当てない。AI 用 API からも割り当てられる（`/api/v1/page-layouts`、0119。中身は `banto_page_layouts_apply` を管理画面と共有）。画像は URL からメディアライブラリに取り込める（`POST /api/v1/media`、0119）。
- **ブログ**（同梱モジュール `blog`、`0081_mod_blog`、メンテナの決定 2026-10-30、docs/blog.md）: ブログ（`/blogs/<handle>`、記事の入れ物、20 まで）と記事（`/blogs/<ブログ>/<handle>`、日付・タグ・抜粋・アイキャッチ、5,000 まで）。本文と編集の画面はページと共通（`src/content/editor.tsx`、生の HTML なし）、扱うのも項目 `content`。一覧は 12 本・深さ 1,200 本まで、RSS は Atom（紹介だけ）。`::: articles tag=@product` は商品詳細のひな形で、描いている商品の URL の名前をタグにして絞る（`src/content/body-blocks.ts` の `current`）。`::: articles blog=a,b`・`blog=*` でブログをまたぐ（0140、メンテナの決定 2026-11-10。既定は新しい順で manual は受けない、`field:` は選んだどのブログにも同じキー・種類のときだけ、会員の経路は `articles_member_multi`）。並び順とフィードはブログの設定（0116、メンテナの決定 2026-11-05）: `blogs.article_order`（new / title / manual）に一覧・ブログの一覧のひな形・`::: articles` の既定が従い（ブロックは `sort=` で上書き、並びの組み立ては `src/blog/` の `articleSortFor` / `articleOrderParam` と会員の `articles_member_page` を同じに）、手で並べる順は `articles.position`（新しい記事は最後、書くのは `article_positions_set`、並びだけでは更新日時を変えない）。フィードはいつも新しい順で、`blogs.feed = false` なら出さない。記事の項目（0117、メンテナの決定 2026-11-05）: 定義はブログごと（`blogs.article_fields`、文字・数・選択肢・実店舗・商品・記事）、値は `articles.fields`（形と指す先は DB のトリガー `banto_article_fields_norm`、商品と記事は URL の名前・店舗は id、すべて公開）。種類には日付 `date`・日時 `datetime` もある（0124、メンテナの決定 2026-11-07。値は文字のまま比べて順になる形に DB がそろえる、`::: articles` と `::: stores articles=` の `sort=field:<key>`・`from=today`、ブログの並び順 `article_order = field:<key>` と `article_from_today`（0125）で開催日の順・今日以降だけ、何日も続くイベントは終了日の項目 `until=field:<key>` / `article_until` で終了日まで。選ぶのと並べるのは DB、`src/blog/fields.ts` の `fieldSortOf`）。画像 `image` もある（0120、画像の URL。商品のカスタム項目にも `image`、どちらもこのショップの画像の置き場のものだけ、置き場は `fields/<ショップ>/`、部品は `src/routes/admin/field-image.tsx`）。`::: articles field:<key>=<値|@product|@article>`・`::: products from=@field:<key>`・`::: current part=field:<key>`、キー `author` の記事の項目は `part=author` のカード。部品は `src/blog/fields.ts`・`src/content/article-fields.ts`。Liquid は `templates/blog` / `article`。メニューは `shop_public_get` の `blogs_nav`。読み物の機能は `src/content/`・`src/blog/`・`src/pages/` に置き、EC の判定のコードに読み物の都合を入れない。
- **外部プラグインの拡張データ**（`0084_app_data`、メンテナの決定 2026-11-01、docs/app-data.md）: 外部プラグインが商品に付くデータを Banto に置き直す「押し込む形」。種類は Banto が形を知っていて自分で描く `reviews.v1` と、形を決めない `custom.v1`（0085、名前 `key` ごと・1 商品 20 まで、Banto は描かずテーマ（`product.apps`）とヘッドレスだけが読む。url / *_url は https:// だけ、javascript: などは受けない）。誰のデータかは種類ではなく連携で分かれる。お客様の画面は Banto の中のデータだけで描き、リクエストのたびにプラグインへ取りに行かない。名前の空間は連携ごとに運営者が決める（`hook_endpoints.app_handle`）。書く口は連携に結んだトークン（`api_tokens.endpoint_id`、スコープ `app_data:write`、項目 `apps`、REST だけ）。形は DB の `banto_app_data_normalize` が知っている鍵だけに組み直し、描くときはエスケープ。公開の分は `product_public_get` の `app_data`（往復を増やさない）、取り出しは `src/apps/app-data.ts`（`productReviews`）。平均・件数・新しい 20 件は見える HTML と構造化データの両方。連携を消すとトークンとデータも消える。プラグインはマニフェストの `blocks` でブロックを提案でき（0086、名前・種類・数と選択肢の設定の欄だけ、見た目は渡せない）、本文は `::: app <連携> <ブロック> product=<slug> …`（1 ページに 2 つ、`src/pages/blocks.ts`）。描くのはテーマの `snippets/app-<連携>-<ブロック>` → `app-<ブロック>`、無ければ reviews.v1 だけ既定の見た目（`src/apps/reviews-html.ts`）。見本の snippet はプラグインが説明書で配り、プラグインの Liquid は受け取らない。編集の画面の一覧は `shop_app_blocks`（項目 content、URL・設定は返さない）。21 件目からの「もっと見る」（0087）は押した人のブラウザが、マニフェストの `more` の公開 API（https だけ、DB でも確かめる）から JSON を取り、Banto のスクリプト（`REVIEWS_MORE_SCRIPT`、textContent だけ・Cookie と参照元なし）が決まった形の `li.review` を足す。
- **外部プラグインに「つなぐ」**（`0088_app_connect`、メンテナの決定 2026-11-01、docs/hooks.md §6）: マニフェストに `connect_url` があれば、運営者が許した範囲で連携を作り、2 分・1 回だけの券（SHA-256 だけを置く）を付けてプラグインへ移す。プラグインは `POST /api/connect/exchange` で裏で引き換え、連携に結んだ AI 用トークン（許した人の項目まで、`api_tokens.endpoint_id`）と接続ごとの署名シークレット（§1-5 の例外 (c)）を受け取る。運営者は秘密を写さない。配信・テスト送信は接続ごとのシークレットで署名（開けなければ失敗にする）。つなぎ直すと前のトークンは取り消し、外す = 連携を消す（トークン・接続・拡張データも消える）。つないだ・外したは監査ログ。`admin_url` の iframe には署名付きの 5 分の券 `banto_ticket`。判定は DB（`app_connect_begin` / `app_connect_exchange`）、画面は `src/routes/admin/connect.tsx`、引き換えは `src/routes/api/connect.ts`。
- **採寸表**（同梱モジュール `size_charts`、`0095_mod_size_charts`、メンテナの決定 2026-11-02、docs/size-charts.md）: 段はショップ全体・カテゴリー・商品（`size_charts` の 1 行 = 1 段）で、**写さずに表示のときに近い段から決める**（列・図・結ぶ軸は列を決めた近い段、行・注記は商品からその段までの近い段。決めるのは DB の `banto_size_chart_resolve` だけ、お客様の画面は `product_public_get` の `size_chart`）。単位は列ごと、軸は 0094 の key に結ぶ（選んだ SKU の行を目立たせるだけ）。書き込みは RPC（`size_chart_set` は項目 catalog、`api_size_chart_set` は products:write）だけ、図は管理画面のブラウザで縮小して `size-charts/<ショップ>/` に置く（API では変えない）。部品は `src/size-charts/`。
- **洗濯表示**（同梱モジュール `care_labels`、`0127_mod_care_labels`、メンテナの決定 2026-11-08、docs/care-labels.md）: JIS L 0001:2024 の記号番号（43 個、区分 = 1 桁目ごとに 1 つ）と付記を `products.care` / `categories.care` に持ち、商品に無ければ主カテゴリーから親へたどる（写さずに表示のときに決める、`src/care-labels/care.ts` の `resolveCare`。材料はキャッシュ済みのカテゴリーなので往復は増えない）。形は DB の制約 `banto_care_ok`。**記号の絵は同梱しない**（国によって登録商標）: 運営者が入手した公式のデータを記号番号ごとに上げる（`shops.care_symbols`、`care_symbols_set` は項目 catalog、ブラウザで 256px の PNG に縮めて `care/<ショップ>/`、公開のショップ行にはモジュールが ON のときだけ）、無ければ意味の文で出す。部品 `::: current part=care`・Liquid の `product.care`・ヘッドレスの `care`、AI 用 API は `products:write`（`PUT /api/v1/products|categories/{ref}/care`）。
- **会員の条件**（同梱モジュール `audiences`、`0097_audiences`、メンテナの決定 2026-11-02、docs/audiences.md）: 会員の独自項目の組み合わせ（`all` / `any` / `not` / `member` / `attr` と `in`・`gte`・`lte`・`set`）に名前を付けて登録し、ブロック・商品・ページ・会員価格で使う。**判定の正は DB の `banto_audience_ok`**（RLS・買える・単価）、画面の写しは `src/members/audience.ts`（`test/fixtures/audience-cases.ts` の答え合わせの表で DB と縛る）。会員の Cookie・会員トークンには条件で使っている独自項目の値だけを入れる（`member_session_check_attrs`、数分ごとに入れ直す）。クーポンの `conditions.attributes` も同じ判定を通す。会員限定の商品（0098）: 商品に `audience_id`・`audience_mode`（hide / buy）・`audience_hide`。匿名の RLS と公開の関数は条件の無い商品と buy だけ、会員は service_role の `product_member_*`（セッションと DB の最新の独自項目で判定）で合う商品を足す（カートの画像も `product_member_images`、0185。会員の結果はキャッシュしない）。ショップが「ふつうの一覧に混ぜない」に選んだ条件（`settings.audiences_list_exclude`、複数・項目 marketing、0190、メンテナの決定 2026-12-02）の見せない商品は、ふつうの一覧（すべての商品・検索・カテゴリー・タグ・絞り込み・ヘッドレス）に足さない（`product_member_list` の `p_list`、Worker は `productPage` の `listing`）。その条件だけの一覧は `?audience=<条件の id>`・`::: products audience=`（`p_audience`、合う会員にだけ）。買えるかは `priceCart` が受け取る `purchasable`（会員は DB、ゲストは条件のある商品は不可）。表示用の条件（URL のパラメータ、`banto_audience_display_only`）は商品に使わせない。AI 用 API からも商品の `audience`（id か名前）・`audience_mode`・`audience_hide` を読み書きできる（0144、`products:*` のまま、モジュールが OFF なら付けさせない。docs/ai-access.md §18）。会員価格（0099）: `price_rules`（会員の条件・商品 / SKU か商品の条件・固定の価格か % 引き・期間）、**単価は DB の `banto_sku_member_price` だけ**（いちばん安い、通常より高くしない）。会員の読み取りの経路の SKU の `price_jpy` がその単価、予約の単価は `reserve_stock` の直後に `apply_reservation_member_prices`（クーポンの前）で写し直し、最終確認と違えば確定しない。ゲストには `product_public_member_prices` のいちばん安い会員価格を見せるだけ。会員限定のページ・記事（0100）: `pages` / `articles` に `audience_id`・`audience_hide`、匿名の RLS とメニュー（`pages_nav`）は条件の無い行だけ、会員は `page_member_get` / `article_member_get` / `articles_member_page`、ゲストの URL は `content_public_gate`（「会員の方だけ」か 404）。
- **外部プラグイン向けの口**（`0105_ma_ports`、メンテナの決定 2026-11-03、docs/ai-access.md §12）: 注文の一覧を会員で絞る・更新順に読む（`cursor`）、hooks `checkout.abandoned`、**LINE で送る口**（`line:send`、docs/line.md §4）。LINE は取引の知らせ（同梱プラグイン）も宣伝も Banto がショップの公式アカウントで送り、宣伝の「だれに・いつ」はプラグインが決める。Banto は頼まれた 1 通を送るだけ（列・予約・再送・セグメントを持たない）、LINE の利用者 ID は外へ出さない、記録 `line_messages` は会員 ID・状態・時刻だけ、宣伝の月の上限（`settings.line_marketing_limit`、既定 150）。LINE の宣伝の同意（`customers.line_marketing_consent`、0194、メンテナの決定 2026-12-04）: `null` は送る・`true` は本人だけ・`false` はだれからでも、`false` の会員には送らず `declined`（月の数に入れない）。§2「配信の機能はコアに入れない」の例外の幅はここまで。実装は `src/line/send.ts`。
- **お店の行動を連携に渡す**（同梱モジュール `event_relay`、`0107_mod_event_relay`、メンテナの決定 2026-11-04、docs/event-relay.md）: 会員の行動（商品・記事・ページを見た・カート・購入）を、運営者が連携ごとに許した外部プラグインへ渡す。**Banto は溜めない**（溜めて判定するのはプラグイン）。プラグインはマニフェストの `storefront_events` で求め、運営者が連携の画面で許す（`hook_storefront_events_set` だけが書く・マニフェストの範囲まで・監査ログ、渡すときも `banto_relay_effective` で重なりだけ）。送る道は Banto を経由する道（お店の画面のスクリプト → `/<ショップ>/_x`、ヘッドレスは `POST /api/shops/<ショップ>/events`）で、DB に触らない（会員は Cookie・会員トークンの署名だけ、送り先 `event_relay_targets` は 60 秒覚える）、応答の後に hooks と同じ署名で送る、落ちていたら捨てる。回数は `RateLimitAdapter`。ゲストの行動（0108、段階 4b）は「ゲストも」と許した連携にだけ、ブラウザが作る訪問者 ID（localStorage、Banto は覚えない）で渡し、ログインで `visitor.identified`（会員を確かめたまとまりからだけ）、ログアウトで訪問者 ID を作り直す。ゲストのページにスクリプトを載せるかは公開のショップ行の `relay_guests`（ショップ行と一緒にキャッシュ）。段階 4c（0109）: 作り手の独自の情報 `meta`（平らな形・上限つき、Banto は解釈しない）と独自の出来事（`x.` の名前、マニフェストの `custom` で求め運営者が許す、`x.*` はマニフェストが求めたときだけ）、お店の画面の `banto.track()`、貼れるタグ（embed）から送る（部品が知っていることと作り手が明示したことだけ・`/events/config` で許しの和を読む・`banto.identify` で会員・`data-consent="wait"` で同意待ち）。出来事の形は `src/modules/event-relay/relay.ts`。コアの出来事に `article_view`・`page_view` と商品の ID・カテゴリー・タグを足した（GA4 にも渡る）。
- **お店の画面のダイアログ**（同梱モジュール `dialogs`、`0110_mod_dialogs`、メンテナの決定 2026-11-04、docs/dialogs.md）: ゲストにも、見ている「熱いうち」に出すお知らせ（下のバー・中央・角、見出し・本文・https の画像・ボタン 2 つ・公開のクーポンコードの決まった形だけ、スクリプトが textContent で描く）。**判定は「今の訪問・今のページで分かること」だけ**（だれに = ゲスト・会員・会員の条件、どのページ = 種類・商品・カテゴリー・タグはサーバーが決めて当てはまるものだけを載せる。きっかけ = 秒数・スクロール・離脱しそう・訪問のページ数・カートの金額と回数はブラウザ）。履歴・待ち・集計は持たない（MA は外部プラグイン、§7 の 11/3 の決定のまま）。レジ・会員ページ・注文照会には出さない。お店の画面へは公開のショップ行の `dialogs`（ショップ行と一緒にキャッシュ）。書くのは項目 marketing（`banto_dialogs_guard` が形を確かめる、1 ショップ 50）。出した・閉じた・押したは中立の出来事（GA4 と行動の中継の `dialog_*`）。部品は `src/modules/dialogs/`。書き手は管理画面のほか AI 用 API とつないだプラグイン（0111、`dialogs:write`、`api_dialog_*`。プラグインのものは `dialogs.endpoint_id` で連携に結ぶ・運営者の JWT からは付け替えられない・連携を外すと消える）。当てるまで出さないスコープは `SCOPE_MIGRATION`（`src/api/tokens.ts`）。ヘッドレスと貼れるタグ（段階 3）: 公開 API `GET /api/shops/<ショップ>/dialogs?kind=…`（どのページかは呼ぶ側が渡す、だれには会員トークンで Banto が決める、中身だけ返す）、貼れるタグの `<banto-dialogs>`（スクリプトの本体 `DIALOG_RUNTIME` をお店の画面と共有）。
- **会員のお気に入り**（同梱モジュール `favorites`、`0123_mod_favorites`、メンテナの決定 2026-11-06、docs/favorites.md）: `customer_favorites`（1 人 200 個まで、会員・商品を消すと一緒に消える）。**書くのは本人だけ**（service_role の `member_favorite_*`、セッションの行を確かめる。運営者の画面・AI 用 API からは書かせない）。ゲストはブラウザに 50 個まで覚え、ログインで `member_favorites_merge`。運営者は項目 customers で読み、商品ごとの人数だけは catalog でも（`product_favorite_counts`）。AI 用 API は `customers:read`（`/api/v1/favorites` は足した順のキーセット）。お店の画面はテーマが `data-banto-favorite` を付け、押してあるかは HTML に入れず `<head>` のスクリプトが自分の一覧を 1 回取って塗る（キャッシュと DB の往復を増やさない）。出来事は `favorite_add` / `favorite_remove`（行動の中継）と GA4 の `add_to_wishlist`。お知らせは送らない（MA のプラグインが API と hooks で）。部品は `src/modules/favorites/`。
- **会員へのお知らせ**（同梱モジュール `member_news`、`0155_mod_member_news`、メンテナの決定 2026-11-18、docs/member-news.md）: 会員ページのお知らせと既読（`member_news`・`member_news_reads`）。**Banto は置かれたものを出して既読を覚えるだけ**（だれに・いつは決めない、自動で作るお知らせは持たない。`line:send` と同じ線）。全員向けは管理画面（項目 marketing、期間・会員の条件）、1 人あては AI 用 API（`member_news:write` → marketing、連携に結んだトークンのものはその連携のもの、1 人・書き手ごとに 200 件でその書き手の古いものから消す。使っている会員の条件は消せない）。運営者が読めるのは全員向けは marketing、1 人あてと既読は customers。本人の読み取りは service_role の `member_news_list` / `member_news_read`（セッションの行を確かめる）、会員ページを開いたときだけ。テーマは `customer.news`、ヘッドレスは `/members/news`。本文は文字だけ、リンクは https かお店の中のパス（`memberNewsHref`）。部品は `src/modules/member-news/`。
- **注文の印とメモ**（`0106_order_tags`、メンテナの決定 2026-11-04、docs/ai-access.md §13）: `orders.tags`（自由入力、20 個・40 字、`banto_order_tags_norm` が整える）と `orders.note`（社内のメモ、2,000 字）。書くのは `order_annotate`（項目 orders）と `api_order_annotate`（orders:write、メモは orders:pii も）だけ。メモは `orders:pii` のときだけ返し、個人情報のマスキングで一緒に消す（トリガー `orders_mask_note`）。印・メモの変更では hooks を出さない（プラグインの自己ループを防ぐ）。判定の機能は持たない汎用の器（§7 の基準 (2)）。画面と入力の分け方は `src/orders/tags.ts`。
- WooCommerce の画像は裏でも取り込める（同梱モジュール woo_import、`0039_mod_woo_import_queue`、Cron の `image_import`）。予約に置くのは画像の公開の URL だけ（WooCommerce のキーは置かない）。

## 8. 個人情報

- 注文に含まれる配送先・連絡先は運営者自身の Supabase に保存される。開発チームは触れない。
- 発送完了から既定 180 日で自動マスキングする RPC を同梱する（運営者が期間変更可）。
- バックアップは管理画面の JSON 書き出し（owner JWT、RLS 経路）と、空のショップへの復元 `restore_shop_data`（`0006_ops.sql`、service_role、id を振り直す）。
- Cron は最後に `record_heartbeat('cron')` を書き、`/health` が `heartbeat_age_seconds`（anon 可、秒数だけ返す）で 15 分超を `stale`（503）にする（docs/monitoring.md）。ジョブは 1 つが落ちても残りを走らせ（`src/adapters/scheduler.ts` の `runScheduledJobs`、Workers と Node で共通）、ハートビートはその回のジョブがすべて成功したときだけ（`afterAllSucceeded`）。Workers の通信の上限（Free 50・Paid 1,000、`adapters.cronSubrequestLimits`）は Cron のジョブの fetch を数えて守り、hooks の配信は残りから取り出す数を決める（`src/jobs/budget.ts`、上限に当たったら isolate で覚えて絞り、ダッシュボードに知らせる。0160 で取り出したまま終わらなかった配信は回数で `failed`）。
- 既定はゲスト購入のみ。会員機能は運営者がオプトイン。
- 管理画面に顧客単位の削除機能を用意する。
- **監査ログ**（`0051_audit_log`、メンテナの決定 2026-10-23）: 会員のメールの変更と削除・注文の状態・組織のメンバーと項目・AI 用トークン・ショップのドメイン / Stripe / 公開・連携の送信先の変更と削除・ブログの削除・ひな形の割り当て・実店舗の独自項目の定義（0129）を **DB のトリガーだけ**が `audit_log` に書く（失敗した配信の送り直し（0186）は関数の中で連携ごとに 1 行）（Worker からは insert しない。LINE のテスト送信の宛先に会員を選んだこと（0177・0178）は、書き込みの無い操作なので service_role の `line_test_recipient`・`line_test_recipient_member` の中で書く）。誰がは `banto_audit_actor()`（`api_require` の `banto.actor` → service_role の `X-Banto-Actor` ヘッダ → `auth.uid()` → system）。**ログに個人情報を入れない**（メールはハッシュの先頭 16 桁）。読めるのは組織の owner / admin、画面は `/admin/org/audit`、保持は `prune_audit_log`（`AUDIT_LOG_KEEP_DAYS`、既定 365）。

---

## 9. 法務・運営ファイル（リポジトリに必須）

`LICENSE`（MIT）/ `README.md`（冒頭に無保証表記）/ `SECURITY.md` / `CODE_OF_CONDUCT.md`
特商法表記・プライバシーポリシー・返品ポリシーは **ショップ設定の必須項目** とし、未入力のあいだはショップを公開できない。

---

## 10. 開発順序（docs/ROADMAP.md と同期）

- [x] **Step 1** リポジトリ初期化（本ファイル、LICENSE、README、SECURITY、wrangler.jsonc、.dev.vars.example、CI）
- [x] **Step 2** Supabase スキーマ + RLS + 在庫 RPC（`0001_init.sql`）とそのテスト
- [x] **Step 3** セットアップウィザード + Deploy ボタン（Secret の受け渡しは「運営者が Cloudflare 側で設定し、ウィザードは不足を検出して案内する」方式。API トークン方式は未採用、§13 参照）
- [x] **Step 4** 商品管理 + R2 画像アップロード（StorageAdapter）。縮小とサムネイル生成は **管理画面のブラウザ側**（canvas → WebP。基準は横幅で、どの段も高さ 4096px まで。本画像の横幅はショップの設定 `settings.images.max_width`（1600 既定 / 2048 / 2560 / 3200）、サムネイル 400px（`thumb_width`）、そのあいだの段（800 / 1600 / 2048 / 2560、`0091_image_variants` の `variants`）。メンテナの決定 2026-11-01・2026-11-02、`src/media/variants.ts`、docs/images.md。段を外部の変換プラグインに任せる設定 `settings.images.processing`（browser 既定 / plugin。plugin はブラウザがサムネイルだけ作り元の写真を 20MB まで送る、本画像と中間の段はマニフェストの `capabilities: ["images"]` のプラグインが `GET /api/v1/image-settings` と `PUT /api/v1/images/{id}/file` の `variant_*` で差し替える。0092、メンテナの決定 2026-11-02）。`0005_images.sql` の `thumb_key` / `width` / `height`）。サーバー側では画像処理をしない（Cloudflare Images は固有機能のため §1-1 に抵触、wasm は Workers Free の CPU 制限に抵触）。AI 経由の URL 取り込みはサムネイルなし（テーマは本画像にフォールバック）。本番は R2 のカスタムドメイン + `MEDIA_BASE_URL` で Worker を通さず配信するのを推奨（docs/setup.md §7）
- [x] **Step 5** Hono SSR ストアフロント + 公開前チェック（特商法表記等）。テーマは `src/themes/`、カートは署名付き Cookie、公開読み取りの `/api`
- [x] **Step 6** Stripe Connect 決済 + Webhook + 予約在庫の確定/解放（`src/payments/stripe.ts` は SDK なしの REST、Cron は `src/jobs/`）
- [x] **Step 7** アップデート機構（バージョン表示、最新リリース表示、未適用マイグレーション検出、docs/upgrade.md）。管理画面からの **適用** は §13 の未決事項
- [ ] **Step 8** v0.1.0 リリース（第三者が README だけで導入できることを確認）

**Step 3 完了時点で、開発メンバー以外の1人に実際にセットアップさせるテストを行う。**

---

## 11. コーディング規約

- TypeScript strict。`any` 禁止。
- Hono のルートは `src/routes/` に機能単位で分ける（`admin/`, `storefront/`, `api/`, `webhooks/`）。
- 管理画面のフォーム POST は `csrfGuard`（Origin / Sec-Fetch-Site 検査）を必ず通す。Cookie は `SameSite=Lax; HttpOnly; Path=/`（HTTPS では `__Host-banto_admin`。2026-11-13 まで `Path=/admin`）。Cookie を置く・読むのは `src/routes/common.ts` の `setScopedCookie` / `getScopedCookie` / `clearScopedCookie` だけ（HTTPS で Path=/ なら `__Host-` の名前、`src/util/cookie.ts`）。
- 管理画面のハンドラは `requireOwner` を通し、`owner(c)` で owner の JWT 付き DbClient を受け取る。anon の DbClient を管理画面で使わない。
- 外部 HTTP は `c.get("deps").fetch` 経由で呼ぶ（テストで `test/fake-supabase.ts` に差し替えるため）。
- ストアフロントのテンプレートは `src/themes/<name>/` に置き、`Theme` インターフェース（`src/themes/types.ts`）を満たす。テーマはデータ取得をしない。
- ストアフロントのデータ取得は `src/storefront/data.ts` に集約（anon キー + CacheAdapter）。カートは `src/cart/cart.ts`（署名付き Cookie、サーバー状態なし）。
- DB アクセスは `src/db/` に集約。ルートから直接 fetch で PostgREST を叩かない。
- SQL は `supabase/migrations/` に前方専用で追加。ロールバック用マイグレーションは書かない。カラム削除・リネームは2段階（新カラム追加 → 次の MINOR で旧カラム削除）。
- **コードと DB の版のずれ**（メンテナの決定 2026-10-17、docs/upgrade.md「適用するまでのあいだ」）: アップデートを強制しない。コードだけ新しいあいだも、お客様の画面と既存の機能は止めない。
  新しいマイグレーションを使う機能は `src/db/migration-state.ts` の `migrated(deps, "00NN_xxx")` で判定し、適用されるまで出さない（既存の経路の select に新しい列を足すときも、この判定で列を選ぶ）。
  機能ごとに「表・列・関数が無いエラーを受け止める」書き方はしない。サポートする古い DB はひとつ前のマイナー版まで。マイナー版を上げるときに `BASELINE_MIGRATION` を進め、それ以前の `migrated()` の分岐を消す。土台までのマイグレーションは新しい導入にしか当たらないので、Worker に埋め込むときに後で定義し直される関数の古い定義を外す（`scripts/sql-squash.mjs`、`supabase/migrations/` は変えない。次の定義が土台の後のファイルなら、そこに外した定義の権限の文だけを足す（2026-12-03）。全部を当てた DB と、土台から上げた DB の両方が、関数・権限・表などで同じになることを `test/db/squash.test.ts` が確かめる）。v0.14.0 の土台は `0194_line_member_prefs`（v0.13 系のセットアップで当たる範囲）。
- コミットは Conventional Commits（`feat:` `fix:` `docs:` `chore:`）。
- テストは `vitest`。RLS と RPC のテストは実 PostgreSQL に対して流す（`test/db/`）。
  `BANTO_TEST_DB_URL` が指す DB に `supabase/test/auth_shim.sql`（Supabase の auth スキーマ・ロール・既定権限の最小再現）と
  全マイグレーションを適用してから走る。Supabase CLI（`npx supabase start`、54322）に向けても、素の `postgres:16` / `postgres:19`（selfhost の版）に向けても同じテストが通ること。
  CI は後者で回す。シムは本番 Supabase には適用しない。
- DB テストは `test/db/harness.ts` の `asAnon` / `asUser(uid)` / `asService` で、PostgREST と同じく
  `request.jwt.claims` を set してから `set role` して実行する。superuser で直接叩くテストは RLS を素通りするので、検証にならない。
- UI 文言は `src/i18n/ja.ts` を正とし、`en.ts` に同じキーで英訳を置く（`test/i18n.test.ts` がキーの一致を検査）。ロケールはデプロイ単位（`BANTO_LOCALE`）で、`app.ts` のミドルウェアと `registerJobs` が `setLocale()` する。リクエストごとの切り替えは持たない（isolate 内で競合するため）。

---

## 12. よく使うコマンド

```bash
npm install
npm run dev            # wrangler dev
npm run build:workers  # Workers 向けビルド
npm run build:node     # Node 向けビルド（可搬性チェック）
npm run lint           # tsc（src と test の両方）
npm run test           # DB テストは BANTO_TEST_DB_URL が無ければスキップ
npm run test:db        # ローカル Supabase（54322）に向けて DB テストを実行
BANTO_TEST_DB_URL=postgres://... npm test   # 任意の Postgres に向ける
npx supabase start     # ローカル Supabase
npx supabase db reset  # migrations を流し直す
npm run check:rls      # 全テーブルの RLS 有効化・anon/authenticated が呼べる関数の allowlist・秘密の列の権限を検査（SUPABASE_DB_URL または BANTO_TEST_DB_URL）
```

---

## 13. 未決事項（人間に確認してから実装する）

- （決定済み）Secret の受け渡しは **コピー方式**。ウィザードは未設定の名前と Cloudflare 画面上の場所・Supabase 上の値の場所を示し、値は運営者が Cloudflare の「変数とシークレット」で貼る。必須の Secret は `SUPABASE_SERVICE_ROLE_KEY` と、新しい導入では `SESSION_SECRET`（メンテナの決定 2026-10-18。既存の導入で未設定なら service_role キーから導出して動き続け、ダッシュボードが設定を促す。後から設定すると暗号化した秘密は入れ直し）。
- （決定済み）マイグレーション適用はウィザード / `/admin/update` から。既定は Supabase のアクセストークン + Management API（`src/db/migrate-api.ts`）、代替は接続文字列で直接（§1-8 の例外、`src/db/migrate.ts`）。
- ターゲット利用者は「レンタルサーバーに WordPress を入れて運用できる人」。導入手順にコマンドを必須にしない（docs/setup.md）。
- （決定済み）会員機能は v0.1 に含める。オプトイン（`shops.settings.members_enabled`）。会員 = ショップごとの `customers` 行（2026-10-16 に Supabase Auth から切り替え。店ごとに会員を分けるため。docs/knowledge/10-members-identity.md）。実装は `src/routes/storefront/members.ts` と `src/members/`。
- （決定済み）テーマは既定の1本を「紹介文・お知らせ・アクセントカラー・ロゴ」の設定つきで仕上げ、SEO（meta / OG / canonical / sitemap）をテーマの Layout が担う。
- （決定済み）送料は `shops.settings.shipping`（全国一律 / 都道府県別、無料ライン。会員の条件ごとの無料ライン `free_over_by_audience` は 0171、当てはまるかは DB の `member_free_shipping_over`。0183 から決まりごとに「セール商品（通常価格のある SKU）を金額に含まない」の印 `exclude_sale`・ショップ全体は `free_over_excludes_sale`、当てはまる決まりは DB の `member_free_shipping`。郵便番号で離島などの地域（`remote_areas`、追加料金かお届けしない、送料無料でも追加料金はかかる、一覧は運営者が貼り同梱しない、メンテナの決定 2026-12-05、docs/shipping.md））、計算は `src/commerce/shipping.ts` のみ。価格はすべて税込。確定時の送料は予約と注文に残す。配送先は全決済手段で Banto 側が集める（Stripe には集めさせない）。
- （決定済み）注文のキャンセルは「決済事業者で返金 → `cancel_order` で在庫戻し」の順（`src/orders/cancel.ts`）。返金に失敗したら注文は変えない。
