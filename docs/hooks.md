# hooks（Webhook 送信）とプラグイン仕様

> API 全体の入口は [docs/api.md](api.md)。

Banto のプラグインは「コアの hooks とヘッドレス API だけを接点とする外部サービス」です（ARCHITECTURE.md）。
コアにコードを読み込む方式は採りません。この文書は、送信先（プラグイン）を作る人向けの仕様です。

## 1. イベント

| イベント | 発生タイミング | data の主な項目 |
| --- | --- | --- |
| `order.created` | 決済 Webhook で注文が作られたとき（`order.paid` と同時）。**代金引換（0157）はレジで確定したとき（`order.paid` は出ない）** | `order_id` `shop_id` `subtotal_jpy` `shipping_jpy` `discount_jpy` `fee_jpy`（代引き手数料、0157）`total_jpy` `status` `payment_status`（0157）`payment_provider` `items[]`（`total_jpy` は値引き後・手数料込み。`items[].discount_jpy` は商品ごとの値引き） |
| `order.paid` | お支払いが済んだとき。決済の注文は `order.created` と同時。**未入金の注文（代金引換など、0156）は、運営者が入金を記録したとき**（発送の後のこともある） | 同上。入金の記録のときは、それに `order_number` `payment_status`（`paid`）`paid_at` `recorded_payment: true` `customer_id` が付く |
| `order.shipped` | 管理画面で「発送済み」にしたとき | `order_id` `shop_id` `total_jpy` `status` `shipped_at` `payment_status`（0156。`unpaid` なら代金はまだ） |
| `order.cancelled` | 管理画面で「キャンセル」にしたとき | `order_id` `shop_id` `total_jpy` `status` `refunded` `restocked`（在庫を戻したか。取り込んだ注文は false、0031）`payment_status` `reason`（`refused` = 受け取り拒否、0156） |
| `checkout.abandoned` | 会員の予約が決済されないまま期限切れで解放されたとき（カゴ落ち、0105）。Cron の期限切れと、決済ページの期限切れ（Stripe の `checkout.session.expired`・KOMOJU の `payment.expired`）。**ゲストの予約・支払いの失敗・決済ページを作れなかったときは送らない**。期限切れのあとで決済が済むこともあるので、アプローチの前に注文を確かめ直すこと | `reservation_id` `shop_id` `customer_id` `reason`（`expired`）`items[]`（`sku_id` `product_id` `qty` `unit_price_jpy`）`subtotal_jpy` `started_at` |
| `checkout.payment_pending` | KOMOJU の未払いの予約に、作ってから 24 時間たって 1 回（お支払いのお願い、0181）。ショップの設定 `payment_reminder` が ON のときだけ。同梱の「メール通知」「LINE で購入者に知らせる」が送る。外部プラグインは AI 用 API の `GET /api/v1/reservations/{id}/payment-reminder`（0182）で宛先・品目・リンクを読む。期限の 1 時間前を切った予約・確定した予約には積まない | `reservation_id` `shop_id` `expires_at` `customer_id`（会員の予約だけ） |
| `product.updated` | 商品を保存したとき。SKU（価格・名前・品番など）・商品の画像を足す・変える・消したときと、在庫を人が変えたとき（管理画面・AI 用トークン）と、在庫が「ゼロ ⇄ あり」に切り替わったとき（購入で売り切れた・期限切れの予約が戻って再入荷した）も（0075）。購入で数が減っただけでは送らない（少なくなったことは `inventory.low`）。まだ送っていない同じ商品の知らせがあれば重ねない（まとめて変えても 1 商品 1 通） | `product_id` `shop_id` `slug` `name` `published` |
| `inventory.low` | 注文確定後に在庫が閾値以下になったとき（閾値は `shops.settings.low_stock_threshold`、既定 3。ゼロ = 売り切れも含む。`available` が 0 かで見分ける）。同じ SKU のまだ送っていない知らせがあるあいだは重ねて積まず、その知らせの `available` を最後の数に書き換える（0142。届くのはいつも最後の数）。人が在庫を減らして閾値より多かった数が閾値以下になったとき（商品の画面・在庫の画面の出荷と棚卸し・AI 用トークン・取り込み、0141）も。人の操作では閾値をまたいだときだけで、閾値以下のまま数を直しただけでは送らない（そのときも `product.updated` は届く） | `shop_id` `sku_id` `product_id`（0075 から） `available` `threshold` |
| `tryon.requested` | お店で試着の申し込み（同梱モジュール store_tryon、0025） | `request_id` `number` `shop_id` `store_id` `status` `visit_date` `customer_id` |
| `tryon.updated` | お店で試着の状態が変わった（`sent` 店舗へ発送 / `ready` 取り置き開始 / `purchased` / `not_purchased` / `expired` / `cancelled`） | `request_id` `number` `shop_id` `store_id` `status` `hold_until` `customer_id` |
| `inquiry.created` | お問い合わせが確定したとき（ゲストはメールのリンクでアドレスが確かめられたとき、会員・注文からは送ったとき。同梱モジュール inquiries、0061） | `inquiry_id` `number` `shop_id` `category` `status` `customer_id` `order_id` |
| `inquiry.updated` | やり取りがあった（`change: "message"`、`author`: `customer` / `shop`）・状態が変わった（`change: "status"`）・担当者が変わった（`change: "assignee"`、0068。担当者の id もアドレスも載せない） | `inquiry_id` `number` `shop_id` `status` `change` `author` |
| `favorite.added` / `favorite.removed` | 会員が商品をお気に入りに足した・外した（同梱モジュール favorites、0123、docs/favorites.md）。会員・商品を消したときの連鎖の削除では送らない | `shop_id` `customer_id` `product_id` |
| `customer.created` | 会員の行ができたとき（初回のログイン、取り込み、API での作成。0047） | `customer_id` `shop_id` `external_ref`（外部の顧客マスタでの ID `{provider, id}`、無ければ null）`marketing_consent`（案内メールの同意 true / false / null = 未回答。0050） |
| `customer.updated` | 会員のプロフィール（メールアドレス・氏名・住所・独自項目・外部の ID・案内メールの同意）が変わったとき。ログインの時刻やパスワードの変更では送らない | 同上 |
| `customer.deleted` | 会員が退会した・運営者が削除したとき | 同上 |

`order.created` `order.paid` `order.shipped` `tryon.requested` `tryon.updated` には、お客様が「お知らせを LINE だけで受け取る」を選んでいて、それが効いている（LINE と結びつき、同梱の「LINE で購入者に知らせる」が有効でその出来事を受け取る）ときだけ `notice_line_only: true` が付きます（0176、docs/line.md §2）。外部プラグインで注文のメールを送るときは、これが付いた知らせのお客様あてを送らないでください。決めるのは積んだときの 1 回だけです。

### 注文の状態とお支払いの状態（0156）

注文は 2 つの状態を持ちます。**`order.paid` を「お金を受け取った」の合図として使い、`status` だけで支払いを判断しないでください。**

- `status`（届けの状態）: `pending`（受付・未入金。代金引換など）/ `paid`（お支払い済みで受付）→ `shipped`（発送）。ほかに `cancelled` / `refunded`。
- `payment_status`（お支払いの状態）: `paid` / `unpaid`。今までの決済（Stripe・KOMOJU・Amazon Pay・0 円）の注文はいつも `paid` です。
- 未入金の注文は `pending → shipped` と進み、発送の後に入金されることがあります（`shipped` かつ `unpaid`）。入金が記録されると `payment_status` が `paid` になり、`order.paid` が届きます。受付のまま入金されたときは `status` も `paid` になります。
- 未入金の注文の取り消し（受付のあいだ・受け取り拒否）には返金がありません。

**注文のメールを外部プラグインから送る**ときは、同梱の「メール通知」を ON のまま「注文のメールを送らない（外部プラグインに任せる。運営者への控えも止まります）」に印を付けると、お客様に 2 通届きません（会員のログインなどのメールは送り続けます。お店で試着は「お客様あてのお知らせを送らない」で、店舗あては送り続けます。[docs/plugins.md](plugins.md)「注文のメールを外部プラグインに任せる」）。

**個人情報（氏名・住所・メール・電話）は送りません。** 必要なプラグインは注文 ID・会員 ID を使って AI 用トークンの API（`orders:contact`・`orders:address`・`orders:pii` / `customers:read`、[docs/ai-access.md](ai-access.md)）から取得します。
会員のイベントは、HubSpot などの CRM や自社の顧客マスタに Banto の会員を写すためのものです（向きは Banto → 外部。外部 → Banto は API の `POST /api/v1/customers/upsert`。[docs/knowledge/13-external-customer-master.md](knowledge/13-external-customer-master.md)、実例 [examples/plugin-hubspot](../examples/plugin-hubspot/)）。

## 2. 送信形式

登録した URL に `POST` します。

```
POST https://plugin.example/banto
Content-Type: application/json
User-Agent: banto-hooks
X-Banto-Event: order.paid
X-Banto-Delivery: 7a1c...（配信 ID、再送でも同じ）
X-Banto-Signature: t=1760000000,v1=9f2a...（後述）

{
  "id": "7a1c...",
  "event": "order.paid",
  "created_at": "2026-10-14T12:34:56Z",
  "shop_id": "....",
  "attempt": 1,
  "data": { "order_id": "...", "total_jpy": 6000, "items": [ { "sku_id": "...", "qty": 2, "unit_price_jpy": 3000 } ] }
}
```

- 2xx を返せば配信済みです。10 秒以内に応答してください（処理は非同期で）。
- それ以外の応答・タイムアウト・接続失敗は失敗として扱い、**2, 4, 8, 16 分後**に再送します。5 回失敗で `failed` になり、管理画面の配信履歴に残ります。送る途中で Cron の実行が終わった配信も、取り出した回数が 5 回に達すると `failed`（理由 `interrupted: …`）になります（0160）。1 回に送る数は、Workers のその回の通信の回数の残りで決まります（docs/monitoring.md §4）。
- 再送は同じ `id`（`X-Banto-Delivery`）で届きます。重複処理を避けるなら `id` で冪等化してください。
- 管理画面の「テスト送信」は `banto.ping` イベントを同期で送ります。ボディに `settings`（後述）が含まれます。

## 3. 署名の検証

送信先ごとの **署名シークレット**（64 桁の hex）は管理画面の送信先の画面に表示されます。
値はサイトの秘密（`SESSION_SECRET`、未設定なら `SUPABASE_SERVICE_ROLE_KEY` からの導出値）と送信先 ID から導出され、DB には保存されません。
service_role キーを再発行すると署名シークレットも変わるので、送信先側の設定を更新してください。

```
X-Banto-Signature: t=<送信時刻 epoch 秒>,v1=<hex(HMAC-SHA256(secret, `${t}.${body}`))>
```

検証手順（Stripe と同じ方式）:

1. ヘッダを `,` で分け、`t` と `v1` を取り出す
2. `|now - t| > 300 秒` なら拒否（リプレイ防止）
3. `HMAC-SHA256(secret, t + "." + 生のリクエストボディ)` を hex にし、`v1` と定数時間比較する

参考実装は `src/hooks/signing.ts` の `verifyHookSignature()` です（WebCrypto のみ。Workers / Node / Deno でそのまま動きます）。
動く実例は [examples/plugin-slack](../examples/plugin-slack/)（Slack 通知。マニフェスト・署名検証・冪等化・再送の扱いまで入った最小のプラグイン）を見てください。n8n・Make・Zapier などの自動化ツールで受けるときの手順と見本は [docs/automation.md](automation.md) です。お店の行動（商品を見た・記事を読んだ…）を受けたいプラグインは、マニフェストの `storefront_events` で求めます（[docs/event-relay.md](event-relay.md)。イベント名は `storefront.events`、運営者が連携ごとに許します）。

```ts
import { verifyHookSignature } from "./signing";
export default {
  async fetch(req: Request, env: { BANTO_HOOK_SECRET: string }) {
    const body = await req.text();
    if (!(await verifyHookSignature(env.BANTO_HOOK_SECRET, body, req.headers.get("X-Banto-Signature") ?? undefined))) {
      return new Response("bad signature", { status: 400 });
    }
    const { event, data } = JSON.parse(body);
    // ... 処理
    return new Response("ok");
  },
};
```

## 4. マニフェスト（任意）

送信先 URL に `GET`（`Accept: application/json`）すると JSON を返す場合、管理画面はそれをマニフェストとして読み、
名前・購読イベント・設定項目のフォームを自動で描画します。無くても登録できます。

```json
{
  "name": "LINE 通知",
  "version": "1.0.0",
  "description": "注文が入ったら LINE に通知します",
  "events": ["order.paid", "inventory.low"],
  "settings": [
    { "key": "to", "label": "送信先ユーザー ID", "type": "text", "required": true },
    { "key": "verbose", "label": "明細も送る", "type": "boolean" },
    { "key": "lang", "label": "言語", "type": "select", "options": [{ "value": "ja", "label": "日本語" }] }
  ],
  "admin_url": "https://plugin.example/admin",
  "app": "line-notify",
  "blocks": [{ "id": "notice", "label": "お知らせ", "kind": "custom.v1", "fields": [] }],
  "more": { "reviews.v1": "https://plugin.example/api/reviews" }
}
```

| 項目 | 内容 |
| --- | --- |
| `name` | 必須。200 文字まで |
| `events` | 購読したいイベント。登録画面で変更可 |
| `settings[]` | `key` は `^[a-z][a-z0-9_]{0,63}$`。`type` は `text` / `boolean` / `select`。**`secret` 型は受け付けません**（API キー等はプラグイン側の環境変数に置く。CLAUDE.md §1-5） |
| `admin_url` | `https://` のみ。管理画面に iframe で埋め込み、`?shop_id=&endpoint_id=` を付けて開きます |
| `more` | 任意。レビューの「もっと見る」で、お客様のブラウザが取りに行く公開 API（`reviews.v1` → `https://` の URL）。形は docs/app-data.md §7 |
| `blocks` | 任意。ページ・記事の本文に置けるブロックの提案（名前・データの種類・設定の欄だけ。見た目は渡せない）。形は docs/app-data.md §6 |
| `app` | 任意。商品に付くデータ（レビューなど）を Banto に置くプラグインの、名前の空間の候補（`^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$`）。登録の画面の初めの値になるだけで、決めるのは運営者です（0084、docs/app-data.md） |

設定値は `hook_endpoints.settings` に保存され、テスト送信（`banto.ping`）のボディに `settings` として含まれます。
通常のイベントには含まれないので、必要なら `banto.ping` 受信時に保存するか、プラグイン側で保持してください。

### マニフェストの取り直し（0096）

Banto は登録したときに取ったマニフェストを覚えておき、次の時機に取り直します（プラグインを上げたら、Banto 側も追いつくように）。

- 連携の画面で**保存したとき**（今までどおり）
- **1 日 1 回、Cron で**（有効な外部の連携を数件ずつ。0096 を当てたあと）
- ショップの設定で「画像を変換できるプラグインがつながっていません」を出しそうなとき、知らせる前に（数件・短い待ち時間）

取れなかったとき（落ちている・形が違う）は、覚えているマニフェストをそのまま使います。取り直しても**権限（AI 用トークンのスコープ）は変わりません**。マニフェストの `scopes` を広げても、運営者がつなぎ直すまで前の権限のままです（§6）。

## 5. 配信の仕組み（運用者向け）

- キューは `hook_deliveries` テーブル。`enqueue_hook()` が積み（管理画面からは `catalog` の項目で `product.updated`、`orders` の項目で `order.shipped` だけ。注文の確定・試着などは DB の中の service_role だけが積む。0028）、Cron（`*/5 * * * *`、`deliver_hooks` ジョブ）が `claim_hook_deliveries()` で取り出して送ります。
- 取り出した行には 10 分のリースが張られ、Cron が重なっても二重配信しません。
- 配信履歴は管理画面「連携」ページに最新 50 件。古い履歴の掃除は今後のマイグレーションで追加予定です。
- 送信先を無効にすると、以後のイベントは積まれず、積まれていた分も配信されません。
- 送信先は公開のアドレスだけです。私設の IP（10/8・172.16/12・192.168/16 など）・localhost・社内でしか引けない名前（`.internal`・`.local` など）は、登録でも更新でも受け付けず、配信・テスト送信・マニフェストの取得も送る直前に行き先を確かめて送りません（配信は失敗として履歴に残ります）。同梱プラグインの内部 URL（`https://banto.invalid/plugins/<id>`）は外部の送信先としては登録できません。
- ポートは指定なし（http は 80・https は 443）か、80・443・8080・8443 だけです（画像の取り込みと同じ）。ほかのポートは登録・更新を受け付けず、前から登録してある送信先への配信・テスト送信・マニフェストの取得・行動の中継も送りません（連携の一覧と詳細に「この URL には送れません」と出ます。URL を直してください。「つないだ」連携は URL を変えられないので、外して新しくつなぎ直します。外すとその連携のトークン・拡張データも消えます）。

### 配信の分け方（1 件の失敗がほかを止めない）

1 回の Cron で取り出した配信は、1 件ずつ独立に扱います。

- **同梱プラグイン（注文のメール・LINE などの取引の知らせ）は外部プラグインを待たずに**並べて送ります。外部プラグインへは同時に 4 件まで（`EXTERNAL_CONCURRENCY`）送ります。Workers は同時に開ける接続が 6 本なので、外部の送信先が遅くても（打ち切りは 10 秒）、取引の知らせと結果の書き込みのための枠が残ります。
- 同梱プラグインの通信（メール・LINE の API など）にも 1 回 20 秒の打ち切りがあります（`BUNDLED_FETCH_TIMEOUT_MS`）。止まった API でその回が終わらなくなることはなく、打ち切った知らせは失敗として再送されます。
- 外部の応答の本文は、2xx なら読まずに閉じます（読まれない本文は接続を開いたままにします）。失敗の応答は 4KB まで読み、500 文字を記録します（制御文字は外します）。打ち切りは `timeout after 10000ms` と記録されます。
- 「送る」と「結果を書く（`finish_hook_delivery`）」は分けています。送る前後の不調（署名・通信・プラグインの例外）はその配信の失敗にとどめ、ほかの配信は最後まで進めます。
- **送れたのに結果の書き込みが落ちても「失敗」とは書きません**（書き直すと再送で二重に届くため）。書けなかった結果は回の最後にもう 1 回だけ書き直します。それでも書けなければ、ログに `could not record delivery <配信 ID>` と原因を出し、その回の `deliver_hooks` を失敗にします（ほかの配信を全部進めた後で。ハートビートが進まないので、続けば `/health` が気づかせます。docs/monitoring.md）。その配信は 10 分の貸し出しが切れたら取り出し直され、**もう一度届くことがあります**。外部プラグインは `X-Banto-Delivery`（`id`）で重複を外してください（§3）。
- **失敗した配信を送り直す**（0186、メンテナの決定 2026-11-30）: 5 回失敗して `failed` になった配信は、連携の画面（管理画面「連携」→ 連携を開く →「最近の配信」）で選んで、またはまとめて（新しいものから 100 件）送り直せます。送り直すと回数が 0 に戻り、次の配信の回（Workers は 5 分ごとの Cron、Node は `CRON_INTERVAL_SECONDS`）からもう一度 5 回まで送ります（前の結果の文は消えます）。扱えるのは連携の項目（integrations）を持つ人だけで、送り直したことは監査ログに残ります（連携ごとの件数）。中身は失敗したときのままです。止めている連携の配信は送り直せません（先に有効にしてください）。「LINE だけで受け取る」知らせで、もうメールへ配り直した配信・LINE のプラグインを止めたときに失敗にした配信（有効に戻しても古い LINE を遅れて送らない）・今はその出来事を受け取らない配信は送り直しません。外部プラグインは、送り直しでも同じ `X-Banto-Delivery`（`id`）で届くので、重複を外せます。
- 通信の回数の上限（`Too many subrequests`）に当たった回・予算の残りがハートビートの分しかない回は、書き直しません。上限に当たった後の外部の配信は送らずに返し（回数を戻す）、次の回で送ります（送っても結果を書けず、貸し出しの後でもう一度届くため）。
- 記録の文の中身で書き込みが断られたとき（PostgREST の 4xx）は、文を `(the error text could not be recorded)` に差し替えて書き直します。

## 6. つなぐ（0088）

マニフェストに `connect_url` があるプラグインは、**運営者が秘密を手で写さずに**つなげます。署名シークレットと AI 用トークンは、Banto からプラグインへ裏で 1 回だけ渡ります。

### 流れ

1. 運営者が「連携」で受け口の URL を入れる → Banto がマニフェストを読み、**求めるスコープ・受け取るイベント・ページのブロック・移る先**を出す。
2. 運営者がスコープを選んで「許してつなぐ」 → Banto が連携を作り、**2 分・1 回だけ使える券**を付けて `connect_url` へ移す:
   `https://vendor.example/banto/connect?ticket=<券>&banto=<Banto の URL>&shop_id=<ショップ>&endpoint_id=<連携>`
3. プラグインのサーバーが、裏で券を引き換える:

```
POST <Banto の URL>/api/connect/exchange
Content-Type: application/json

{ "ticket": "<券>" }
```

```json
{
  "token": "banto_…",
  "signing_secret": "<64 桁の hex>",
  "shop": { "id": "…", "slug": "my-shop", "name": "…" },
  "endpoint_id": "…",
  "app": "reviews",
  "scopes": ["products:read", "app_data:write"],
  "api_base": "https://…/api/v1"
}
```

- `token` は AI 用トークン（docs/ai-access.md）。**運営者が許したスコープだけ**で、許した人の権限の項目までしか効きません。連携に結ばれています。
- `signing_secret` は**この接続だけの**署名シークレットです。以後の配信（`X-Banto-Signature`、§3）はこれで署名されます。サイトの秘密から作る値ではないので、Banto 側でサイトの秘密を変えても、つなぎ直すまでは前の値のままです（Banto が開けなくなった配信は失敗として止まります）。
- 券は 1 回だけです。2 回目・期限切れ・形の違う券は 400 `invalid_ticket`。許した人の権限の項目が外れていれば 409 `scope_not_permitted`。
- 応答は `Cache-Control: no-store`。ブラウザから呼ぶものではないので CORS は付きません。

### マニフェスト

| 項目 | 内容 |
| --- | --- |
| `connect_url` | `https://` のみ。許したあと券を付けて移す先 |
| `scopes` | 求める AI 用トークンのスコープ（語彙に無いものは無視）。運営者は画面で外せます |
| `capabilities` | できること（任意、0092）。`["images"]` = 商品画像の段を作って差し替える。ショップの設定「商品画像の変換」を「外部の変換プラグインに任せる」にしたとき、管理画面はこれを宣言した連携がつながっているかを見て、無ければ知らせます（docs/images.md） |
| `events`・`app`・`blocks`・`more` | §4 と同じ。`app` は連携の名前の初めの値（`app_data:write` を求めるなら要る） |

### つなぎ直す・外す

- **つなぎ直す**（連携の画面）: 新しい券で同じ流れをもう一度。引き換えると、新しいトークンと署名シークレットが渡り、**前のトークンは取り消し**です。シークレットを作り直したいとき・サイトの秘密を変えたときに使います。
- **外す**: 連携を消します。トークン・接続・署名シークレット・置いた拡張データがまとめて消え、監査ログに「プラグインを外した」と残ります。つないだときも「プラグインにつないだ」と残ります。

### プラグインの画面の券

`admin_url`（§4）を開くとき、Banto は `banto_ticket` を付けます（つないでいない連携でも、サイトの秘密から作る署名シークレットで付けます）。

- 形: `<base64url(JSON)>.<hex(HMAC-SHA256(署名シークレット, "banto-plugin-ticket." + base64url 部分))>`
- JSON: `{ "shop_id", "endpoint_id", "user_id", "exp" }`（`exp` は 5 分後の UNIX 秒）
- プラグインは署名と `exp` を確かめれば、**どのショップの・どの運営者が開いたか**を自前のログインなしで知れます。`shop_id` と `endpoint_id` の生の値だけを信じてはいけません。

### 秘密の扱い（CLAUDE.md §1-5 の例外 (c)）

接続ごとの署名シークレットは乱数で、Worker がサイトの秘密から作った鍵で AES-GCM で暗号化して置きます（追加認証データはショップと `hook:<連携>`）。暗号文の列は運営者にも読ませず、使うのは配信・テスト送信・プラグインの画面の券を作る Worker だけです。券は SHA-256 の値だけを置き、引き換えたら消します。
