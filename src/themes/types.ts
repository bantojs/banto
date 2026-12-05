import type { HtmlEscapedString } from "hono/utils/html";

/** JSX 要素（c.html() にそのまま渡せる型） */
export type Rendered = HtmlEscapedString | Promise<HtmlEscapedString>;
import type { ProductDetail, ProductSummary, PublicShop, SkuWithStock, ProductSort } from "../storefront/data";
import type { CategoryImage, ProductRow } from "../db/types";
import type { Confirmation } from "../commerce/checkout";
import type { CategoryNode } from "../products/categories";
import type { PageRow } from "../pages";
import type { ArticleRow, BlogRow } from "../blog";

/**
 * テーマ = SSR テンプレートの集合。src/themes/<name>/ に置き、storefront ルートが呼ぶ。
 * テーマはデータ取得をしない（引数で受け取る）。拡張スロット（プラグイン HTML 断片）は後で足す。
 */
export interface ThemeContext {
  shop: PublicShop;
  /** 例: "/my-shop" */
  shopPath: string;
  mediaBaseUrl: string;
  cartCount: number;
  /** 会員機能が有効で、ログイン中なら入る */
  member?: { email: string; attrs?: Record<string, unknown> } | null;
  /** 会員機能が有効か（ヘッダにログイン導線を出す） */
  membersEnabled?: boolean;
  /** 開いているページのお店の中のパス（GET のときだけ）。ログインのリンクに ?return_to= で付ける（loginUrlFor、src/members/return-path.ts） */
  currentPath?: string;
  /** 外から見た URL（canonical / OG 用） */
  publicBaseUrl?: string;
  /** テーマ設定（shops.settings.theme_settings）。テーマが解釈する */
  themeSettings?: Record<string, unknown>;
  /** お問い合わせ（同梱モジュール inquiries）が使える。フッター・ログイン画面に GET `${shopPath}/inquiries/new` へのリンクを出す */
  inquiries?: boolean;
}

export interface PaymentOptions {
  stripe: boolean;
  komoju: boolean;
  /** 同梱プラグイン Amazon Pay（0130） */
  amazon_pay: boolean;
  /** 同梱モジュール 代金引換（0157） */
  cod?: boolean;
  /**
   * KOMOJU を種類ごとに並べる（0170、支払い方法の手数料）。あれば「KOMOJU」1 つの代わりに種類ごとのボタンを置き、
   * provider に komoju:<type> を送る。fee は一律の手数料（段は null、手数料なしは 0）
   */
  komoju_methods?: { type: string; name: string; fee: number | null }[];
}

export interface ShippingInfo {
  summary: string;
  freeOver: number | null;
  table: { prefecture: string; fee: number }[] | null;
  /** 会員の条件ごとの送料無料（0171）。運営者が名前を付けた決まりだけ（会員の条件の名前・中身は出さない） */
  memberFree?: { label: string; freeOver: number; excludeSale?: boolean }[];
  /** 離島などの地域（郵便番号、2026-12-05）: 追加料金（null = お届けできない）。郵便番号の一覧は出さない */
  remote?: { label: string; surcharge: number | null }[];
  /** 見る人の送料無料の金額（0171、表示の目安）: ショップ全体と、ログイン中の会員が当てはまる会員の条件の低い方。無ければ null */
  viewerFreeOver?: number | null;
  /** viewerFreeOver が会員の条件のもの（会員特典）か */
  viewerFreeMember?: boolean;
  /** 0183: ショップ全体の送料無料の金額にセール商品を含まない */
  freeOverExcludesSale?: boolean;
  /**
   * 0183: カートの送料無料までの目安（セール商品を含まない決まりも数えた。表示だけ、確認画面の送料が正）。
   * over = いちばん近い決まりの金額、left = あといくら（届いていれば 0）、member = 会員の決まりか。渡されないときは viewerFreeOver と小計で
   */
  progress?: { over: number; left: number; applied: boolean; member: boolean; excludeSale?: boolean } | null;
  taxRate: number;
}

export interface AddressFormValues {
  customer_name?: string;
  customer_email?: string;
  phone?: string;
  postal_code?: string;
  state?: string;
  city?: string;
  line1?: string;
  line2?: string;
  /** お届け希望日（YYYY-MM-DD）と時間帯（同梱モジュール delivery_time。空なら指定なし） */
  delivery_date?: string;
  delivery_slot?: string;
  /** 「お得な情報やセールの案内を受け取る」（0050。チェックされていれば "1"、それ以外は ""。欄を出すショップだけ） */
  marketing_consent?: string;
  /** 会員の「この住所を次回も使う」（0159）。"1" なら既定の住所を上書きする */
  save_address?: string;
}

export interface CartLine {
  sku: SkuWithStock;
  product: ProductRow;
  qty: number;
  /** 在庫不足 */
  short: boolean;
  /** 店頭のみの商品（0149）。カートには入るが購入手続きには進めない（小計に入れない、お店で試着で申し込む） */
  storeOnly?: boolean;
}

/** カート画面のクーポン欄（同梱モジュール coupons が ON のときだけ渡る）。discount は商品の値引き（送料無料は確認画面で反映） */
export interface CartCoupons {
  applied: { code: string; name: string; amount_jpy: number; free_shipping: boolean }[];
  rejected: { code: string; reason: string; message: string }[];
  discount: number;
}

export interface Theme {
  ShopIndex(props: { shops: PublicShop[] }): Rendered;
  /** 商品一覧（お店のトップ・/products・/categories/<カテゴリー>）。tag は ?tag= で絞ったときのタグ、tags はショップ全体のタグと件数 */
  ShopHome(props: {
    ctx: ThemeContext;
    products: ProductSummary[];
    tag?: string;
    tags?: { tag: string; count: number }[];
    /** 選んでいる絞り込み（0150。タグはすべてを持つ商品、価格は一覧の価格の円）。tag は tags[0] */
    filter?: { tags: string[]; priceMin?: number; priceMax?: number; options?: Record<string, string[]>; vendor?: string; sale?: boolean; attrs?: Record<string, string[]> };
    /** 選択肢の絞り込みの候補（0153。鍵ごとに在庫のある値と商品の数、label は表示名）。無ければ欄を出さない */
    optionFacets?: { key: string; label: string; values: { value: string; count: number }[] }[];
    /** ブランドの絞り込みの候補（0162。ブランドと公開の商品の数、多い順）。無ければ欄を出さない */
    vendors?: { brand: string; count: number }[];
    /** 独自項目の絞り込みの候補（0187。絞り込みに使う項目ごとに値と商品の数、label は項目の表示名）。無ければ欄を出さない */
    attrFacets?: { key: string; label: string; values: { value: string; count: number }[] }[];
    /** セール中の公開の商品の数（0184）。無ければセール中の欄を出さない */
    saleCount?: number;
    /** 価格の欄の上限（公開の一覧のいちばん高い一覧の価格）。無ければ価格の欄を出さない（0150 の前） */
    priceRange?: { max: number | null };
    /** カテゴリーの木（ナビゲーション用）と、カテゴリーの一覧（/categories/<カテゴリー>）のときのカテゴリー */
    categories?: CategoryNode[];
    /** description・image は 0113（カテゴリーの説明と画像）。無ければ出さない */
    category?: { slug: string; name: string; description?: string | null; image?: CategoryImage | null };
    /** ページ送りの URL（0058）。next は次のページ、first は 2 ページ目以降のときの最初のページ。2 ページ目以降は検索エンジンに載せない */
    pagination?: { next?: string; first?: string };
    /** 検索の語（?q=）。あれば検索の結果として描く */
    q?: string;
    /** 並べ方（?sort=、src/storefront/list-sort.ts。既定の新しい順なら無し） */
    sort?: ProductSort;
    /** お店のトップ（トップのひな形が無いときに、すべての商品をトップとして出す）。トップだけショップの名前と紹介文を見出しに出す */
    top?: boolean;
    /** この一覧のパス（canonical。トップは shopPath か /、一覧は /products?… / /categories/<カテゴリー>?…） */
    path?: string;
    /** 検索の案内（語が短すぎる・見つからない）。あれば商品が無いときの文言の代わりに出す */
    notice?: string;
    /** 商品一覧のひな形（0103）。部品（title・products・filters・subcategories・breadcrumb）の HTML を渡し、返った HTML を本文として描く */
    layout?: (parts: Record<string, string>) => string;
  }): Rendered;
  /** categoryPath は最上位から主カテゴリーまで（パンくず）、attributes は公開するカスタム項目 */
  /** detail.purchasable が false なら（会員限定の商品、0098）、カートに入れるボタンの代わりに「会員の方だけ購入できます」（ゲストはログインへのリンク）を出す */
  /**
   * layout: 商品詳細のひな形（0102）。テーマは商品の部品を HTML にして渡し、返った HTML を本文として描く（SEO・構造化データはいつもどおり）。
   * 部品の名前は title・image・price・buy・content・tags・attributes・breadcrumb・size-chart・reviews・member-note・reviews-summary（無いものは ""）
   */
  ProductPage(props: { ctx: ThemeContext; detail: ProductDetail; added?: boolean; selectedSku?: string | null; categoryPath?: { slug: string; name: string }[]; attributes?: { key: string; label: string; type?: string; value: string | number }[]; layout?: (parts: Record<string, string>) => string }): Rendered;
  /** 会員限定の商品にゲストが URL で来たとき（0098）。商品の中身は渡さない。無ければ LegalPage で文だけ */
  MembersOnlyPage?(props: { ctx: ThemeContext; loginUrl: string }): Rendered;
  /** coupons が null / 省略なら、クーポン欄を出さない。入力は `${ctx.shopPath}/cart/coupon` に code、外すときは remove を POST する */
  /** tryon が true なら（同梱モジュール store_tryon）、GET `${ctx.shopPath}/tryon` への「お店で試着を申し込む」を出す */
  CartPage(props: { ctx: ThemeContext; lines: CartLine[]; total: number; payments: PaymentOptions; shipping: ShippingInfo; coupons?: CartCoupons | null; error?: string; tryon?: boolean; /** 注文は会員だけのショップでゲストのとき、ログイン（その場で会員登録）の URL（0165） */ loginRequired?: string }): Rendered;
  /** 決済ページへ行く前の配送先入力（全決済手段で共通）。prefectures は都道府県の選択肢 */
  /**
   * delivery があれば（同梱モジュール delivery_time）、delivery_date・delivery_slot の選択欄を出す（value が "" なら指定なし）
   */
  AddressPage(props: { ctx: ThemeContext; provider: string; /** KOMOJU の種類（0170。隠しの値 method で次の段へ送る） */ method?: string; values: AddressFormValues; prefectures: readonly string[]; shipping: ShippingInfo; subtotal: number; error?: string; delivery?: { dates: { value: string; label: string }[]; slots: { value: string; label: string }[] } | null; /** 「お得な情報やセールの案内を受け取る」の欄を出す（ショップの設定、0050） */ consent?: boolean; /** ログイン中の会員（0159）: "auto" = 既定の住所が無いので注文の住所を保存する（お知らせだけ）、"ask" = 既定の住所があるので「この住所を次回も使う」の欄を出す。ゲストは null */ saveAddress?: "auto" | "ask" | null }): Rendered;
  /**
   * 最終確認画面（特商法の「申込みの最終確認画面」）。confirmation の全項目を表示し、
   * quote を hidden で `${ctx.shopPath}/checkout/${confirmation.payment.provider}` に POST するボタンを置く。
   * 「修正する」は住所の項目と provider を `${ctx.shopPath}/checkout` に POST する。
   */
  ConfirmPage(props: { ctx: ThemeContext; confirmation: Confirmation; quote: string; error?: string }): Rendered;
  /** 送料・支払い方法の案内ページ */
  ShippingPage(props: { ctx: ThemeContext; shipping: ShippingInfo; payments: PaymentOptions }): Rendered;
  /** 会員: ログイン / 登録 */
  /**
   * 会員（パスワードなし。docs/members.md）:
   *   login  メールアドレスを入れる（初回はそのまま会員登録）。POST `${shopPath}/account/login`（email）
   *   code   メールのコードを入れる。POST `${shopPath}/account/code`（code）
   *   verify メールのリンクを開いた先の確認画面。GET では使わず、ボタンで POST `${shopPath}/account/verify`（c, t）
   *   passkey ヘッドレスの連携サイトから来た、パスキーだけでログインする画面（同梱モジュール passkey）。押すと returnTo へ戻る
   * email は code では送り先、verify では伏せ字（t***@example.com）。
   *
   * パスキー（options.passkey、同梱モジュール passkey、0046）: `<script src="${shopPath}/account/passkey.js" defer>` を読み、
   * 押すボタンに data-banto-passkey="login"（passkey の画面では data-return-to={returnTo} も）を付ける。失敗の文言を入れる要素に
   * data-banto-passkey-error（data-msg-failed / data-msg-cancelled）、パスキーの使えないブラウザで隠す範囲に data-banto-passkey-block を付ける
   */
  MemberAuthPage(props: {
    ctx: ThemeContext;
    /**
     * passkey_add: ヘッドレスの会員がパスキーを追加する確かめの画面（0070）。ticket を POST `${shopPath}/account/passkey/add`（t, return_to）で送るボタン。
     * passkey_register: 券を使った後の、この端末のパスキーを追加するボタン（data-banto-passkey="register" と data-return-to）
     */
    mode: "login" | "code" | "verify" | "passkey" | "passkey_add" | "passkey_register";
    ticket?: string;
    error?: string;
    info?: string;
    email?: string;
    challenge?: string;
    token?: string;
    /**
     * login で出すほかの方法: password = POST `${shopPath}/account/password-login`（email, password）、
     * providers = 外部のアカウント（GET `${shopPath}/account/oauth/<line|google>`）
     */
    options?: { password?: boolean; providers?: ("line" | "google")[]; passkey?: boolean };
    /** passkey の画面だけ: ログインしたら戻る連携サイトの URL（Banto が許可リストで確かめたもの） */
    returnTo?: string;
  }): Rendered;
  /** 会員: 注文履歴・既定の住所 */
  AccountPage(props: {
    ctx: ThemeContext;
    customer: { email: string | null; name: string | null; default_address: Record<string, unknown> | null; marketing_consent?: boolean | null } | null;
    orders: Record<string, unknown>[];
    /**
     * お支払いが済んでいないお申し込み（0180、KOMOJU）。null・空なら欄を出さない。
     * 「お支払いに進む」「取りやめる」は POST `${shopPath}/checkout/payment` に r = reservation_id と action = pay / cancel
     */
    pendingPayments?: { reservation_id: string; created_at: string; expires_at: string; total_jpy: number; items: { name: string; qty: number }[] }[] | null;
    /** 「お支払いに進む」「取りやめる」を押した結果の文（?pay=） */
    paymentNotice?: string | null;
    /** 「お得な情報やセールの案内を受け取る」の欄を出す（ショップの設定、0050） */
    consent?: boolean;
    /**
     * お知らせの受け取り方（0176）: all = メールと LINE、line = LINE だけ、mail = メールだけ（0194）。
     * LINE と結びつきショップが LINE で知らせているときだけ。null は欄を出さない。mail は noticeMailAvailable のときだけ選べる
     */
    noticeChannel?: "all" | "line" | "mail" | null;
    noticeMailAvailable?: boolean;
    /**
     * LINE と結びついた会員だけ（0194。ほかは null）。friend は公式アカウントの友だちか（null = 分からない）、
     * marketing は LINE で宣伝を受け取るか（null = 決めていない → 受け取る扱い）。変えるのは POST `${shopPath}/account/line-marketing-consent`（line_marketing_consent=1）
     */
    line?: { friend: boolean | null; marketing: boolean } | null;
    prefectures: readonly string[];
    flash?: string;
    error?: string;
    /**
     * ログインの方法。password なら POST `${shopPath}/account/password`（password）でパスワードを決める・変える。
     * providers は外部のアカウント。未連携は POST `${shopPath}/account/oauth/<id>/link`、連携済みは POST `${shopPath}/account/oauth/<id>/unlink`
     */
    security?: { password: boolean; hasPassword: boolean; providers: { id: "line" | "google"; linked: boolean }[] };
    /**
     * メールアドレスの変更（0166）。null・省略なら欄を出さない。
     * step が "email" なら POST `${shopPath}/account/email`（email）で新しいアドレスにコードを送る。
     * "code" なら POST `${shopPath}/account/email/verify`（code）でコードを確かめて変える（入れ直しは "email" のフォームをもう一度出す）
     */
    emailChange?: { step: "email" | "code" } | null;
    /** 領収書を出せる（同梱モジュール receipt）。支払い済みの注文に GET `${shopPath}/account/orders/<番号>/receipt` へのリンクを出す */
    receipt?: boolean;
    /**
     * マイクーポン（同梱モジュール coupons、0019）。null ならクーポンの欄を出さない。
     * 「カートで使う」は POST `${shopPath}/cart/coupon`（code）
     */
    coupons?: { code: string; name: string; kind: "percent" | "fixed" | "free_shipping"; value: number; expires_at: string | null }[] | null;
    /**
     * お店で試着の申し込み（同梱モジュール store_tryon、0026）。null なら欄を出さない。
     * cancellable なら「取り消す」は POST `${shopPath}/account/tryon/<番号>/cancel`
     */
    tryon?: {
      number: number;
      status: string;
      store_name: string;
      /** 表示用の日付（「10月24日（土）」） */
      visit_label: string | null;
      hold_label: string | null;
      created_at: string;
      items: { name: string | null; sku: string | null; qty: number }[];
      cancellable: boolean;
      /** 取り置きを延ばせる（0151）なら「延長する」は POST `${shopPath}/account/tryon/<番号>/extend`。extend_left は残りの回数 */
      extendable?: boolean;
      extend_left?: number;
      /** 今の取り置きの期限（YYYY-MM-DD）。延長のフォームに hold_until として添えると、二度押しで 2 回延ばさない */
      hold_until?: string | null;
    }[] | null;
    /**
     * お気に入り（同梱モジュール favorites、0123）。null なら欄を出さない。新しい順。
     * 「外す」は POST `${shopPath}/account/favorites/remove`（product_id）
     */
    favorites?: ProductSummary[] | null;
    /**
     * 会員へのお知らせ（同梱モジュール member_news、0155）。null なら欄を出さない。新しい順・50 件まで。
     * 「すべて既読にする」は POST `${shopPath}/account/news/read`。url は https か、お店の中のパス（memberNewsHref で組む）
     */
    news?: { items: { id: string; title: string; body: string; url: string | null; starts_at: string; read: boolean }[]; unread: number } | null;
    /** ログイン中の端末の画面がある（0045）。true なら GET `${shopPath}/account/sessions` へのリンクを出す */
    sessions?: boolean;
    /** パスキーの画面がある（同梱モジュール passkey、0046）。true なら GET `${shopPath}/account/passkeys` へのリンクを出す */
    passkeys?: boolean;
  }): Rendered;
  /**
   * 会員: パスキー（同梱モジュール passkey、0046）。省略したテーマでは、このページは出ない。
   * canAdd なら「この端末のパスキーを追加」のボタン（data-banto-passkey="register"、MemberAuthPage と同じスクリプト）。
   * canAdd でない（ログインしてから時間が経った）なら、確認のコードを送るフォーム: POST `${shopPath}/account/login`（email、next=passkeys）。
   * 消すのは POST `${shopPath}/account/passkeys/<id>/delete`。usable でないものは、ショップのドメインが変わって使えなくなったもの
   */
  MemberPasskeysPage?(props: {
    ctx: ThemeContext;
    passkeys: { id: string; label: string | null; created_at: string; last_used_at: string | null; backed_up: boolean; usable: boolean }[];
    canAdd: boolean;
    email: string | null;
    flash?: string;
    error?: string;
  }): Rendered;
  /**
   * 会員: ログイン中の端末（0045）。省略したテーマでは、このページは出ない。
   * 「ログアウトさせる」は POST `${shopPath}/account/sessions/<id>/revoke`（current の行ならこの端末のログアウト）
   */
  MemberSessionsPage?(props: {
    ctx: ThemeContext;
    sessions: { id: string; kind: "web" | "api"; /** 端末の目安（「Chrome / macOS」）。無ければ null */ label: string | null; created_at: string; last_seen_at: string; current: boolean }[];
    flash?: string;
  }): Rendered;
  /**
   * 先着の「クーポンを獲得する」ページ（同梱モジュール coupons、0020）。省略したテーマでは、このページは出ない。
   * 獲得は POST `${shopPath}/coupons/<id>/claim`（ログイン中の会員だけ）
   */
  CouponClaimPage?(props: { ctx: ThemeContext; coupon: { id: string; name: string; label: string; ends_at: string | null; min_subtotal_jpy: number | null; remaining: number | null; live: boolean }; loggedIn: boolean; error?: string }): Rendered;
  /** 実店舗の一覧と営業時間（同梱モジュール store_tryon、GET `${shopPath}/stores`）。省略したテーマでは、このページは出ない */
  StoresPage?(props: { ctx: ThemeContext; stores: StoreView[] }): Rendered;
  /**
   * お店で試着の申し込み（同梱モジュール store_tryon、決済なし）。省略したテーマでは出ない。step:
   *   store   試着する店舗を選ぶ（GET `${shopPath}/tryon?store=<id>` へのリンク）
   *   details 来店日（settings.mode が visit のとき dates から）と連絡先 → POST `${shopPath}/tryon/confirm`
   *           （store・visit_date・customer_name・customer_email・customer_phone・note）
   *   confirm 内容の確認 → 同じ項目を hidden で POST `${shopPath}/tryon/submit`。「修正する」は GET `${shopPath}/tryon?store=<id>`
   *   done    受け付けた（number）
   */
  TryonPage?(props: {
    ctx: ThemeContext;
    step: "store" | "details" | "confirm" | "done";
    lines: CartLine[];
    stores: StoreView[];
    store?: StoreView | null;
    dates?: { value: string; label: string }[];
    settings: { mode: "shop" | "visit"; hold_days: number; max_items: number; notice: string };
    values: TryonFormValues;
    visitLabel?: string | null;
    error?: string;
    number?: number;
  }): Rendered;
  /**
   * お問い合わせ（同梱モジュール inquiries、0061）。省略したテーマでは出ない。メールにはリンクだけが届き、やり取りはこの画面でする。step:
   *   form    種類・本文・お名前（askEmail ならメールアドレス）・注文番号（order が決まっていなければ。orders があれば会員の注文から選ぶ）
   *           → POST `${shopPath}/inquiries/confirm`（category・body・name・email・order_number と hidden の値）
   *   confirm 内容の確認（order があれば結ぶ注文の要約。orderUnmatched なら「番号は合いませんでしたが、そのまま書き添えて送ります」）
   *           → 同じ値を hidden で POST `${shopPath}/inquiries/submit`。「修正する」は同じ値を POST `${shopPath}/inquiries/new`
   *   sent    受け付けた（sent.verified でなければ「届いたメールのリンクを開いてください」。mailSent でなければ送り直しの案内）
   *   open    メールのリンクを開いた先の確認画面（sent.number が受付番号）。GET では使わず、ボタンで POST `${shopPath}/inquiries/open`（t = token）
   *   thread  やり取り（inquiry）。inquiry.canReply なら本文を POST `${shopPath}/inquiries/reply`（body と hidden の値。inquiry.canAttach なら
   *           enctype="multipart/form-data" で files も）。添付は messages[].attachments の href（GET）
   *   resend  リンクを送り直す: POST `${shopPath}/inquiries/resend`（number・email）
   *   list    会員の問い合わせの一覧（list）。それぞれ GET `${shopPath}/inquiries/thread?n=<番号>`
   * 本文はテキストとして出す（改行だけ活かす。HTML として描画しない）
   */
  InquiryPage?(props: {
    ctx: ThemeContext;
    step: "form" | "confirm" | "sent" | "open" | "thread" | "resend" | "list";
    categories: { value: string; label: string }[];
    values: InquiryFormValues;
    hidden?: Record<string, string>;
    askEmail?: boolean;
    order?: InquiryOrderView | null;
    orders?: { number: number; label: string }[] | null;
    orderUnmatched?: boolean;
    /** number は受付番号。未確認の枠を超えて受け付けだけ返したときは null（番号を出さず、同じ画面にする） */
    sent?: { number: number | null; verified: boolean; mailSent: boolean };
    token?: string;
    inquiry?: InquiryThreadView | null;
    list?: { number: number; status: string; statusLabel: string; categoryLabel: string; created_at: string; last_message_at: string; order_number: number | null }[];
    error?: string;
    info?: string;
  }): Rendered;
  /** 注文照会（番号 + メール） */
  /** receipt: 領収書を出せる（同梱モジュール receipt）。支払い済みなら POST `${shopPath}/orders/receipt`（number・email・name）のフォームを出す */
  /** inquiry: 同梱モジュール inquiries が ON なら、結果の注文について問い合わせるフォーム（POST `${shopPath}/inquiries/new`、hidden の o = inquiry.token） */
  /**
   * 注文照会。member: ログイン中の会員の自分の注文（注文メールのリンクから、0066）。そのときは番号とメールアドレスの欄を出さず、
   * 領収書（receiptUrl、GET）とお問い合わせ（inquiryUrl、GET）はリンクで出す
   */
  OrderLookupPage(props: { ctx: ThemeContext; result?: Record<string, unknown> | null; error?: string; values: { number?: string; email?: string }; receipt?: boolean; inquiry?: { token: string } | null; member?: { receiptUrl: string | null; inquiryUrl: string | null } }): Rendered;
  /** layout: 法務のページのひな形（0104）。返った HTML を本文として描く（文面はひな形の中の Banto の部品が出す） */
  LegalPage(props: { ctx: ThemeContext; title: string; body: string; layout?: () => string }): Rendered;
  /**
   * ショップのページ（同梱モジュール pages、0079、/pages/<handle>）。html は本文を src/pages/markdown.ts で HTML にしたもの
   * （決まった形のタグだけで、そのまま出してよい）。無いテーマではページを出さない
   */
  /**
   * bare: ひな形に割り当てたページ（0101）。テーマは見出し・アイキャッチを出さず、本文（html）だけを描く（並びはひな形が決める）。
   * path: canonical のパス（お店のトップのひな形は ""。無ければ /pages/<handle>）
   */
  ContentPage?(props: { ctx: ThemeContext; page: PageRow; html: string; bare?: boolean; path?: string }): Rendered;
  /**
   * ブログの記事の一覧（同梱モジュール blog、0081、/blogs/<handle>）。articles は公開した日時の新しい順の 1 ページ分、
   * summary は記事ごとの短い紹介（抜粋か本文の頭の文字）。tag で絞っていればその名前。newer / older はページ送りの URL
   */
  /** layout: ブログの一覧のひな形（0114）。部品（title・content・articles・filters・breadcrumb）の HTML を渡し、返った HTML を本文として描く */
  BlogPage?(props: { ctx: ThemeContext; blog: BlogRow; articles: { article: ArticleRow; summary: string }[]; tag: string | null; tags: string[]; newer: string | null; older: string | null; /** フィードを出さないブログ（0116）は null */ feedUrl: string | null; layout?: (parts: Record<string, string>) => string }): Rendered;
  /** ブログの記事（/blogs/<ブログ>/<handle>）。html は本文を HTML にしたもの（ページと同じ。そのまま出してよい） */
  /** bare: 記事のひな形（0101）で描いた本文。テーマは記事の見出し・日付・アイキャッチ・タグを出さず、本文（html）だけを描く */
  ArticlePage?(props: { ctx: ThemeContext; blog: BlogRow; article: ArticleRow; html: string; feedUrl: string | null; bare?: boolean }): Rendered;
  /**
   * 決済ページから戻ってきた直後。注文確定は Webhook で行うので、status が無ければ「受付済み」の表示に留める。
   * status（0035、照会トークン付きで開いたとき）: confirmed なら orderNumber を出す、pending なら「確認中」（refresh が true なら数秒後に自動で再読み込み）、
   * released なら「成立しなかった」。free: 0 円の注文で、この時点で確定している
   */
  /** inquiryUrl: 同梱モジュール inquiries が ON で注文が確定していれば、この注文について問い合わせる GET の URL */
  CheckoutDone(props: { ctx: ThemeContext; free?: boolean; status?: "pending" | "confirmed" | "released" | "not_found"; orderNumber?: number | null; refresh?: boolean; /** 読み込み直す先（# の無い URL） */ refreshUrl?: string; inquiryUrl?: string | null; /** お支払いに戻る・取りやめる（0180、KOMOJU） */ payment?: DonePayment }): Rendered;
  NotFound(props: { ctx?: ThemeContext }): Rendered;
}

/** 実店舗の表示用（ルートが営業時間を計算して渡す。テーマは計算しない） */
export interface StoreView {
  id: string;
  name: string;
  postal_code: string | null;
  address: string | null;
  phone: string | null;
  note: string | null;
  /** 試着を受け付ける店舗か */
  tryon: boolean;
  /** 曜日ごとの営業時間（月曜から） */
  week: { day: string; text: string }[];
  /** 今日の営業（「本日 10:00〜20:00」「本日は休業日です」） */
  today: string;
  /** 近い臨時休業・臨時営業（日付の表示・内容） */
  specials: { date: string; text: string }[];
  /** 公開の独自項目（0126。表示名つき、定義の順。private は入らない） */
  fields?: { key: string; label: string; type: string; value: string | number }[];
}

export interface TryonFormValues {
  store?: string;
  visit_date?: string;
  customer_name?: string;
  customer_email?: string;
  customer_phone?: string;
  note?: string;
}

export interface InquiryFormValues {
  category?: string;
  body?: string;
  name?: string;
  email?: string;
  order_number?: string;
}

/** 問い合わせに結ぶ注文の要約（住所・連絡先は入らない） */
export interface InquiryOrderView {
  number: number;
  status: string;
  created_at: string;
  total_jpy: number;
  items: { name: string | null; qty: number }[];
}

export interface InquiryThreadView {
  number: number;
  status: string;
  statusLabel: string;
  categoryLabel: string;
  created_at: string;
  order: { number: number } | null;
  claimed_order_number: number | null;
  messages: { author: "customer" | "shop"; body: string; created_at: string; attachments: { href: string; filename: string; content_type: string; size: number }[] }[];
  canReply: boolean;
  /** 返事のフォームでファイルを添付できる（公開しない置き場があるとき）。フォームは multipart/form-data、入力は files（複数、accept は attachAccept） */
  canAttach: boolean;
  attachAccept: string;
  /** 返事のフォームに hidden で入れる値（会員は受付番号 n） */
  replyHidden: Record<string, string>;
}

/** 会員ページの値（既定のテーマの AccountPage と、Liquid のテーマの {% banto_account %} が受け取る） */
export type AccountPageProps = Parameters<Theme["AccountPage"]>[0];

/**
 * 完了画面の「お支払いに戻る・取りやめる」（0180、KOMOJU）。action へ s（照会トークン）と action=pay / cancel を POST する。
 * resumable は戻れる予約か（ボタンを出す）、notice は押した結果の文
 */
export interface DonePayment {
  action: string;
  token: string;
  /** 券を送る欄の名前（完了画面は s = 照会トークン、お支払いのお願いのリンクは t = 予約の券、0181）。無ければ s */
  field?: "s" | "t";
  resumable: boolean;
  notice: string | null;
}
