/** supabase/migrations/ のテーブルに対応する行の型（アプリ層で使う列だけ） */

export interface ShopRow {
  id: string;
  owner_id: string;
  slug: string;
  name: string;
  published: boolean;
  legal_notice: string | null;
  privacy_policy: string | null;
  return_policy: string | null;
  stripe_account_id: string | null;
  settings: Record<string, unknown>;
  /** 0015_shop_domain。独自ドメイン（ホスト名）。null ならパス（/<スラッグ>）で公開 */
  domain?: string | null;
  /** 0024_organizations。ショップの持ち主の組織 */
  org_id?: string | null;
  /** 0062_legal_links。法務のページの外の URL を確かめた結果（legal_links_record だけが書く） */
  legal_links_state?: Record<string, unknown>;
  /** 0065。SKU を分ける軸のショップの既定（ひな形）。src/products/option-axes.ts */
  option_axes?: unknown;
  /** 0094。SKU の選択肢の key → 表示名（src/products/option-names.ts）。0094 の前は無い */
  option_names?: unknown;
  /** 0115。選択肢の値ごとの見本（src/products/option-swatches.ts） */
  option_swatches?: unknown;
  /** 0127。洗濯表示の記号の絵（記号番号 → 置き場の画像。運営者が持ち込む。src/care-labels/care.ts） */
  care_symbols?: unknown;
  created_at: string;
  updated_at: string;
}

export interface ProductRow {
  id: string;
  shop_id: string;
  slug: string;
  name: string;
  description: string | null;
  /** 0007_tags.sql。src/products/tags.ts で正規化する */
  tags: string[];
  /** 0008_catalog.sql。主カテゴリー（1 つ）。null なら未分類 */
  category_id?: string | null;
  /** 0042。追加カテゴリー（売り場の棚、20 個まで）。絞り込みとクーポンの条件で主カテゴリーと同じに扱う。src/products/categories.ts の productCategoryIds */
  extra_category_ids?: string[];
  brand?: string | null;
  /** カスタム項目の値（定義は shops.settings.product_fields。src/products/fields.ts） */
  attributes?: Record<string, string | number>;
  /** 0084。外部プラグインの拡張データ（product_public_get が公開の分だけ返す。src/apps/app-data.ts） */
  app_data?: unknown;
  /** 0095。採寸表（同梱モジュール size_charts。product_public_get がモジュールが ON のときだけ、上の段を含めて決めたものを返す。src/size-charts/chart.ts） */
  size_chart?: unknown;
  /** 0127。洗濯表示（同梱モジュール care_labels。{ symbols: 記号番号[], notes } か null = カテゴリーのものを使う。src/care-labels/care.ts） */
  care?: unknown;
  /** 0017_tax。税の区分（standard 標準 / reduced 軽減 / exempt 非課税）。src/commerce/tax.ts */
  tax_class?: "standard" | "reduced" | "exempt";
  /** 0065。SKU を分ける軸（null = 決めていない）と、商品で上書きしたか。src/products/option-axes.ts */
  option_axes?: unknown;
  option_axes_custom?: boolean;
  /** 0098。会員の条件（null = だれでも）と扱い（hide 見せない / buy 見せるが買えない）、存在も隠すか */
  audience_id?: string | null;
  audience_mode?: "hide" | "buy";
  /** 0146。発売日（任意）。新着順とテーマの「新しい商品」はこの日、無ければ created_at */
  released_at?: string | null;
  /** 0148。公開日（非公開の商品をこの日時に公開する予約。公開している商品には残らない） */
  publish_at?: string | null;
  /** 0149。店頭のみ（ネットでは買えない。お店で試着が ON ならカートに入れて試着を申し込める） */
  store_only?: boolean;
  /** 検索用のキーワード（0163。お客様には見せない） */
  search_keywords?: string | null;
  audience_hide?: boolean;
  published: boolean;
  created_at: string;
  updated_at: string;
}

export interface SkuRow {
  id: string;
  shop_id: string;
  product_id: string;
  code: string;
  name: string | null;
  price_jpy: number;
  /** 0008_catalog.sql。選択肢（例: {"サイズ": "M"}） */
  options?: Record<string, string | number>;
  /** JAN / GTIN */
  gtin?: string | null;
  /** 通常価格（セール表示用）。price_jpy より高いときだけ */
  compare_at_price_jpy?: number | null;
  created_at: string;
}

/** 0008_catalog.sql。3 段まで */
export interface CategoryRow {
  id: string;
  shop_id: string;
  parent_id: string | null;
  slug: string;
  name: string;
  sort_order: number;
  /** 0065。SKU を分ける軸のひな形（null = 親・ショップを引き継ぐ） */
  option_axes?: unknown;
  /** 0113。説明（文字だけ、2,000 字まで）と画像（置き場の categories/<ショップ>/） */
  description?: string | null;
  image?: CategoryImage | null;
  /** 0127。洗濯表示（同梱モジュール care_labels。この段で決めていなければ null） */
  care?: unknown;
  created_at: string;
}

export interface CategoryImage {
  key: string;
  width: number;
  height: number;
}

export interface InventoryRow {
  sku_id: string;
  shop_id: string;
  available: number;
  updated_at: string;
}

export interface ProductImageRow {
  id: string;
  shop_id: string;
  product_id: string;
  storage_key: string;
  /** サムネイル（長辺 400px）のキー。管理画面からのアップロードだけが持つ。null なら本画像を使う */
  thumb_key: string | null;
  width: number | null;
  height: number | null;
  sort_order: number;
  /** 0091。サムネイルと本画像のあいだに作った段の横幅（800 / 1600 / 2048 / 2560）。キーは src/media/variants.ts の variantKey。0091 の前と前からある画像は無いか空 */
  variants?: number[];
  /** 0091。サムネイルの横幅。null・無しは長辺 400 で作ったもの（0091 より前・AI 用 API） */
  thumb_width?: number | null;
  /** 0063。どの SKU の画像か（SKU の options の一部。{} なら商品全体）。src/products/images.ts */
  options?: Record<string, string>;
  created_at: string;
}

export interface OrderRow {
  id: string;
  shop_id: string;
  reservation_id: string | null;
  /** pending（受付・未入金、0156）→ shipped。paid は「お支払い済みで受付」 */
  status: "pending" | "paid" | "shipped" | "cancelled" | "refunded";
  /** お支払いの状態（0156。それより前の DB の行には無い = 入金済み） */
  payment_status?: "paid" | "unpaid";
  paid_at?: string | null;
  /** 取り消しの理由（refused = 受け取り拒否、0156） */
  cancel_reason?: string | null;
  total_jpy: number;
  customer_email: string | null;
  customer_name: string | null;
  shipping_address: Record<string, unknown> | null;
  payment_provider: string | null;
  payment_ref: string | null;
  shipped_at: string | null;
  created_at: string;
  updated_at: string;
  customer_id?: string | null;
  /** 値引きの合計とスナップショット（0010_coupons） */
  discount_jpy?: number;
  discounts?: { code?: string; name?: string; amount_jpy?: number }[] | null;
  /** 決済事業者が受け取った額（照合用） */
  amount_paid_jpy?: number | null;
}

export interface OrderItemRow {
  id: string;
  shop_id: string;
  order_id: string;
  /** 取り込んだ過去の注文で、Banto に無い商品の明細は null（0023） */
  sku_id: string | null;
  qty: number;
  unit_price_jpy: number;
  /** 取り込んだ時点の品名・バリエーション（0023。通常の注文では null） */
  item_name?: string | null;
  item_variant?: string | null;
  /** この明細の値引き（0010） */
  discount_jpy?: number | null;
  /** 確定した時点の税率（0017） */
  tax_rate?: number | string | null;
}

/** クーポンのキャンペーン（0010_coupons.sql） */
export interface CouponCampaignRow {
  id: string;
  shop_id: string;
  name: string;
  code: string | null;
  kind: "percent" | "fixed" | "free_shipping";
  value: number;
  starts_at: string | null;
  ends_at: string | null;
  usage_limit: number | null;
  per_customer_limit: number | null;
  combinable: boolean;
  audience: "public" | "members";
  conditions: Record<string, unknown>;
  active: boolean;
  /** 0019。発行したクーポンの有効日数（受け取ってから。null ならキャンペーンの期間だけ） */
  grant_valid_days?: number | null;
  /** 0020。自動で配る（会員の初回ログイン / 注文の確定）と、先着の獲得ページ */
  auto_grant?: "first_login" | "after_purchase" | null;
  claimable?: boolean;
  created_at: string;
  updated_at: string;
}
