/**
 * ストアフロントのデータ取得（anon キー、RLS により published のものだけ見える）。
 * ショップ行と商品一覧は CacheAdapter で短時間キャッシュする（在庫は常に最新を読む）。
 */
import { publicShipping } from "../commerce/shipping";
import { searchQueryForDb, searchTooShort } from "./search-words";
import { ATTR_FILTER_MIGRATION, LIST_EXCLUDE_MIGRATION, LIST_FILTERS_MIGRATION, LIST_OPTIONS_MIGRATION, LIST_SALE_MIGRATION } from "./list-filter";
import type { CareView } from "../care-labels/care";
import type { CacheAdapter } from "../adapters/types";
import type { DbClient } from "../db/client";
import type { CategoryRow, InventoryRow, ProductImageRow, ProductRow, ShopRow, SkuRow } from "../db/types";
import { BASELINE_MIGRATION, appliedMigrations } from "../db/migration-state";
import type { PublicDialog } from "../modules/dialogs/dialogs";
import { descendantIds } from "../products/categories";
import { ISO_TIMESTAMP, UUID_RE, decodeCursor, encodeCursor } from "../util/cursor";
import { selectIn } from "../db/select-in";
import type { StoreRow } from "../modules/store-tryon";
import { PUBLIC_PAGE_COLUMNS, type PageNavItem, type PageRow } from "../pages";
import type { IncludePart } from "../content/include";
import { fieldSortQuery, type FieldSort } from "../blog/fields";
import { ARTICLE_LIST_COLUMNS, ARTICLES_OFFSET_MAX, articleOrderParam, type ArticleOrder, type ArticleRow, type BlogNavItem, type BlogRow } from "../blog";
import { cartableOf, comingSoon, purchaseBlockOf, type PurchaseBlock } from "../products/sale";
/** 発売前は買えない（0148）。src/products/fields.ts の SALE_DATES_MIGRATION と同じ（循環を避けて文字で持つ） */
const SALE_DATES_MIGRATION = "0148_product_sale_dates";


export const STOREFRONT_CACHE_TTL = 30;
/** デプロイの設定 STOREFRONT_CACHE_TTL_SECONDS の範囲（短すぎると覚えが効かず、長すぎると管理画面の変更が見えるまで待つ） */
export const STOREFRONT_CACHE_TTL_MIN = 5;
export const STOREFRONT_CACHE_TTL_MAX = 300;
/**
 * ショップ行（shop: / domain: / hostslug:）・カテゴリー・実店舗の覚えは設定に関係なく 30 秒。ショップ行には連携サイトの戻り先の許可リスト・会員の
 * ログインの設定・ドメインと、レジが使う送料・税・特商法の表示の設定が乗り、カテゴリーの木はクーポンのカテゴリーの条件、実店舗の営業日は
 * お店で試着の来店日の確かめに使うので、長く覚えると変更が効くまで待たせる（STOREFRONT_CACHE_TTL_SECONDS は表示の材料だけ）
 */
export const SHOP_ROW_CACHE_TTL = STOREFRONT_CACHE_TTL;

/**
 * お店の画面の覚えておく時間（秒）。デプロイの設定 STOREFRONT_CACHE_TTL_SECONDS（5〜300 の整数）、無い・範囲の外なら 30。
 * 覚えるのは商品の一覧・ページ・記事・ブログなど表示の材料（isolate ごと）。ショップ行・カテゴリー・実店舗は 30 秒のまま（SHOP_ROW_CACHE_TTL）、
 * 在庫・カートはいつも引き直す（docs/env.md）
 */
export function storefrontCacheTtl(config: { get(name: string): string | undefined }): number {
  const raw = config.get("STOREFRONT_CACHE_TTL_SECONDS")?.trim();
  if (!raw || !/^\d{1,4}$/.test(raw)) return STOREFRONT_CACHE_TTL;
  const n = Number(raw);
  return n >= STOREFRONT_CACHE_TTL_MIN && n <= STOREFRONT_CACHE_TTL_MAX ? n : STOREFRONT_CACHE_TTL;
}

/** product_public_stock に 1 回で渡せる SKU の数（超えると too_many_skus） */
const PUBLIC_STOCK_MAX_SKUS = 200;


/**
 * 公開中のショップのうち、お客様の画面（anon）に渡してよい部分（0028_security_hardening の shop_public_get / shop_public_list）。
 * Stripe の接続先 ID や settings の内部の鍵（連絡先・在庫僅少の閾値・送り状の設定など）は含めない。
 */
export interface PublicShop {
  id: string;
  slug: string;
  name: string;
  published: boolean;
  legal_notice: string | null;
  privacy_policy: string | null;
  return_policy: string | null;
  domain?: string | null;
  /** Stripe Connect の接続先があるか（ID そのものは service_role だけが読む） */
  stripe_connected: boolean;
  /** 公開の鍵だけ（publicShopSettings） */
  settings: Record<string, unknown>;
  /** 法務のページの外の URL のうち、最後の確認で生きていたものだけ（0062、src/storefront/legal-links.ts）。当たる前は無い */
  legal_links?: Record<string, string>;
  /** 公開中の Liquid のテーマの版（0071。独自ドメインのあるショップだけ。docs/themes.md） */
  theme?: { id: string; storage_key: string; settings: Record<string, unknown> } | null;
  /** メニューに出すページ（0079、同梱モジュール pages が ON のときだけ。src/pages/index.ts の pagesNav）。当たる前は無い */
  pages_nav?: PageNavItem[];
  /** メニューに出すブログ（0081、同梱モジュール blog が ON のときだけ。src/blog/index.ts の blogsNav）。当たる前は無い */
  blogs_nav?: BlogNavItem[];
  /** SKU の選択肢の key → 表示名（0094。src/products/option-names.ts）。当たる前は無い */
  option_names?: Record<string, string>;
  /** 選択肢の値ごとの見本（0115、src/products/option-swatches.ts）。0115 の前の DB では無い */
  option_swatches?: unknown;
  /** 洗濯表示の記号の絵（0127、同梱モジュール care_labels が ON のときだけ。src/care-labels/care.ts）。当たる前は無い */
  care_symbols?: unknown;
  /** ゲストの行動を渡す連携があるか（0108、同梱モジュール event_relay。src/modules/event-relay/relay.ts）。当たる前は無い */
  relay_guests?: boolean;
  /** お店の画面のダイアログ（0110、同梱モジュール dialogs が ON のときだけ。有効で期間内のもの）。当たる前は無い */
  dialogs?: PublicDialog[];
}

/** anon で products を読むときの列（0055 から anon は products.attributes を読めない。商品詳細は product_public_get が公開の項目だけを返す） */
export const PUBLIC_PRODUCT_COLUMNS = "id,shop_id,slug,name,description,published,created_at,updated_at,tags,category_id,brand,tax_class,extra_category_ids";

/** お客様の画面に渡す settings の鍵（0028 の banto_shop_public_settings と同じ。足すときは SQL と test/fake-supabase.ts も揃える） */
export const PUBLIC_SETTINGS_KEYS = ["theme", "theme_settings", "notice", "shipping", "modules", "members_enabled", "members_password", "checkout_terms", "delivery_time", "store_tryon", "receipt", "product_fields", "tax_rate", "tax_rate_reduced", "tax_rounding", "storefront", "analytics", "marketing_consent", "page_layouts", "cod", "checkout_members_only", "payment_fees"] as const;

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

export function publicShopSettings(settings: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const src = isObject(settings) ? settings : {};
  const out: Record<string, unknown> = {};
  for (const k of PUBLIC_SETTINGS_KEYS) if (k in src) out[k] = src[k];
  // 会員の条件ごとの送料無料（0171）は名前を付けた決まりの名前と金額だけ（0171 の banto_public_shipping と同じ）
  if ("shipping" in src) out["shipping"] = publicShipping(src["shipping"]);
  // 非公開の独自項目は定義（表示名）も見せない（0055 の banto_shop_public_settings と同じ）
  if (Array.isArray(src["product_fields"])) out["product_fields"] = src["product_fields"].filter((f) => isObject(f) && f["public"] !== false);
  // relay_ips（中継元の素の IP）は公開しない（0034）。Worker が service_role で読む
  if (isObject(src["headless"])) {
    out["headless"] = { return_origins: src["headless"]["return_origins"] ?? [] };
    // 注文照会のページ（0066）
    if (typeof src["headless"]["order_page_url"] === "string") (out["headless"] as Record<string, unknown>)["order_page_url"] = src["headless"]["order_page_url"];
    // 会員ページ（0069）
    if (typeof src["headless"]["account_page_url"] === "string") (out["headless"] as Record<string, unknown>)["account_page_url"] = src["headless"]["account_page_url"];
  }
  if (isObject(src["oauth"])) {
    const oauth: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(src["oauth"])) {
      if (!isObject(v)) continue;
      const o: Record<string, unknown> = {};
      if ("client_id" in v) o["client_id"] = v["client_id"];
      if ("bot_prompt" in v) o["bot_prompt"] = v["bot_prompt"];
      oauth[k] = o;
    }
    out["oauth"] = oauth;
  }
  return out;
}

/** 管理画面（owner の JWT で読んだ行）から、お客様の画面の形にする */
export function toPublicShop(row: Pick<ShopRow, "id" | "slug" | "name" | "published" | "legal_notice" | "privacy_policy" | "return_policy" | "stripe_account_id" | "settings" | "domain">): PublicShop {
  return {
    id: row.id, slug: row.slug, name: row.name, published: row.published,
    legal_notice: row.legal_notice, privacy_policy: row.privacy_policy, return_policy: row.return_policy,
    domain: row.domain ?? null, stripe_connected: Boolean(row.stripe_account_id), settings: publicShopSettings(row.settings),
  };
}

export interface CouponClaimInfo {
  id: string;
  name: string;
  kind: "percent" | "fixed" | "free_shipping";
  value: number;
  starts_at: string | null;
  ends_at: string | null;
  live: boolean;
  conditions: { min_subtotal_jpy?: number | null };
  /** 残りの枚数（上限なしなら null） */
  remaining: number | null;
}

/** 一覧に出す商品の列（0058 の product_public_list が返すもの。説明・独自項目は含まない） */
export type ProductListRow = Pick<ProductRow, "id" | "slug" | "name" | "tags" | "category_id" | "extra_category_ids" | "brand" | "created_at" | "updated_at" | "released_at">;
export type ProductListImage = Pick<ProductImageRow, "storage_key" | "thumb_key" | "width" | "height" | "variants" | "thumb_width">;

export interface ProductSummary {
  product: ProductListRow;
  image: ProductListImage | null;
  /** 最安 SKU 価格。SKU が無ければ null */
  minPrice: number | null;
  /** 最安 SKU の通常価格（セール中なら minPrice より高い）。無ければ null */
  compareAt?: number | null;
  /** カードに出す独自項目の値（0121。定義で card を付けた公開の項目だけ。当てる前の DB では無い） */
  attributes?: Record<string, unknown>;
  /** 発売日で買えなくする判定が効いているか（0148 が当たっていれば true）。カードの coming_soon はこれが true のときだけ */
  saleDates?: boolean;
}

export interface SkuWithStock extends SkuRow {
  available: number;
  /** 会員価格（0099）。会員の読み取りの経路では price_jpy がこの会員の単価で、regular_price_jpy が通常の価格 */
  regular_price_jpy?: number;
  /** ゲストに見せる「会員価格」（当てはまる決まりのうちいちばん安いもの。無ければ省く） */
  member_price_jpy?: number;
}

export interface ProductDetail {
  product: ProductRow;
  images: ProductImageRow[];
  skus: SkuWithStock[];
  /** 見る人が買えるか（会員限定の商品、0098。会員は DB が判定、ゲストは会員の条件の付いた商品は買えない）。省略は買える */
  purchasable?: boolean;
  /** 買えない理由（0148。src/products/sale.ts、買えれば省く） */
  purchase_block?: PurchaseBlock | null;
  /** カートに入れられるか（0149。買える商品と、お店で試着が ON のショップの店頭のみの商品）。省略は purchasable と同じ */
  cartable?: boolean;
  /** 洗濯表示（同梱モジュール care_labels、0127）。商品ページのルートがカテゴリーまでたどって決めたもの。無ければ出さない */
  care?: CareView | null;
}

/** カートの SKU の行（買えるか・買えない理由つき） */
export interface CartSkuHit {
  sku: SkuWithStock;
  product: ProductRow;
  purchasable: boolean;
  purchase_block?: PurchaseBlock;
  /** カートに入れられるか（店頭のみの商品はお店で試着が ON なら入る。src/products/sale.ts の cartableOf） */
  cartable: boolean;
}

/** 会員の読み取りの経路（service_role の product_member_* / page_member_get など。会員のセッションを DB が確かめ、DB の最新の独自項目で合う条件の行を足す） */
export interface MemberReader {
  member: { cid: string; ep: number; sid: string };
  list(args: Record<string, unknown>): Promise<unknown>;
  /** 0112: 選んだ slug の商品（product_member_pick） */
  pick(slugs: string[]): Promise<unknown>;
  get(slug: string): Promise<unknown>;
  skus(skuIds: string[]): Promise<unknown>;
  /** 0185: カートの行の商品の画像（product_member_images。会員だけに見せる商品も、合う会員なら） */
  images(productIds: string[]): Promise<unknown>;
  page(handle: string): Promise<unknown>;
  article(blogId: string, handle: string): Promise<unknown>;
  articles(blogId: string, offset: number, limit: number, tag: string | null, sort?: ArticleOrder, fields?: Record<string, unknown> | null, fieldSort?: FieldSort | null): Promise<unknown>;
  /** 0140: ブログをまたぐ「記事を並べる」（articles_member_multi） */
  articlesMulti(blogIds: string[], limit: number, tag: string | null, sort?: ArticleOrder, fields?: Record<string, unknown> | null, fieldSort?: FieldSort | null): Promise<unknown>;
}

/** ゲストが会員の条件で弾かれないか（会員の条件の付いた商品は買えない。0098 の前の行は列が無いので買える） */
const guestAudienceOk = (p: ProductRow) => !p.audience_id;
/** 買えるか・買えない理由（会員の条件と発売日。src/products/sale.ts） */
const saleOf = (shop: PublicShop, p: ProductRow, audienceOk: boolean, saleDates: boolean) => {
  const block = purchaseBlockOf(p, audienceOk, { saleDates });
  // お店で試着（同梱モジュール store_tryon）が ON か。キャッシュ済みのショップ行で判定する（DB に問い合わせない）
  const tryonOn = ((shop.settings?.["modules"] ?? {}) as Record<string, unknown>)["store_tryon"] === true;
  return { purchasable: block === null, cartable: cartableOf(block, tryonOn), ...(block ? { purchase_block: block } : {}) };
};

/** 会員のカートの画像を会員の読み取りの経路で読む（product_member_images） */
export const MEMBER_CART_IMAGES_MIGRATION = "0185_member_cart_images";

export class StorefrontData {
  constructor(
    private db: DbClient,
    private cache: CacheAdapter,
    private reader: MemberReader | null = null,
    /** 覚えておく時間（秒、storefrontCacheTtl） */
    private ttl: number = STOREFRONT_CACHE_TTL,
  ) {}

  /** ログイン中の会員として読む（一覧・詳細・カートが会員限定の商品を含む。キャッシュしない） */
  withMember(reader: MemberReader): StorefrontData {
    return new StorefrontData(this.db, this.cache, reader, this.ttl);
  }

  /** ゲストが会員限定のページ・記事の URL で来たとき「会員の方だけ」と出してよいか（0100。存在も隠すもの・無いものは false） */
  async contentGate(shop: PublicShop, kind: "page" | "article", handle: string, blogId: string | null = null): Promise<boolean> {
    return (await this.db.rpc<string | null>("content_public_gate", { p_shop_id: shop.id, p_kind: kind, p_blog_id: blogId, p_handle: handle })) === "members";
  }

  /** ゲストが見せない商品の URL で来たとき「会員の方だけ」と出してよいか（存在も隠す商品・無い商品は false） */
  async productGate(shop: PublicShop, slug: string): Promise<boolean> {
    return (await this.db.rpc<string | null>("product_public_gate", { p_shop_id: shop.id, p_slug: slug })) === "members";
  }

  /** 適用済みの版の一覧（このインスタンスでは 1 回だけ引く。並列の判定が同時にキャッシュを外して二重に問い合わせないように） */
  private applied?: Promise<ReadonlySet<string>>;

  /**
   * 発売前は買えない判定（0148）を効かせるか。発売日が未来の商品が無ければ問い合わせずに false（判定に関わらないので、
   * 主要ページの DB の往復を増やさない）。あれば 0148 が当たっているか
   */
  async saleDatesFor(products: readonly { released_at?: string | null }[]): Promise<boolean> {
    if (!products.some((p) => comingSoon(p))) return false;
    return this.migratedTo(SALE_DATES_MIGRATION);
  }

  /** その版のマイグレーションが当たっていれば true（isolate ごとに 60 秒覚える。docs/upgrade.md「適用するまでのあいだ」） */
  async migratedTo(version: string): Promise<boolean> {
    if (version <= BASELINE_MIGRATION) return true;
    this.applied ??= appliedMigrations({ db: this.db, cache: this.cache });
    return (await this.applied).has(version);
  }

  async listShops(): Promise<PublicShop[]> {
    const rows = await this.db.rpc<PublicShop[] | null>("shop_public_list", {});
    return Array.isArray(rows) ? rows : [];
  }

  private async fetchShop(by: { slug: string } | { domain: string }): Promise<PublicShop | null> {
    const r = await this.db.rpc<PublicShop | null>("shop_public_get", "slug" in by ? { p_slug: by.slug } : { p_domain: by.domain });
    return r && typeof r === "object" ? r : null;
  }

  async shopBySlug(slug: string): Promise<PublicShop | null> {
    const key = `shop:${slug}`;
    const hit = await this.cache.get<PublicShop>(key);
    if (hit) return hit;
    const shop = await this.fetchShop({ slug });
    if (shop) await this.cache.set(key, shop, SHOP_ROW_CACHE_TTL);
    return shop;
  }

  /**
   * サブドメインモードのホストのスラッグ → 公開中のショップ（src/storefront/subdomain.ts）。
   * shopBySlug と違い、無いスラッグも短時間覚える（ワイルドカードの DNS では、知らない名前のホストに毎回 DB を引かない。
   * キャッシュは件数の上限つき）
   */
  async shopByHostSlug(slug: string): Promise<PublicShop | null> {
    const hit = await this.cache.get<PublicShop>(`shop:${slug}`);
    if (hit) return hit;
    const key = `hostslug:${slug}`;
    const miss = await this.cache.get<{ shop: null }>(key);
    if (miss) return null;
    const shop = await this.fetchShop({ slug });
    if (shop) await this.cache.set(`shop:${slug}`, shop, SHOP_ROW_CACHE_TTL);
    else await this.cache.set(key, { shop: null }, SHOP_ROW_CACHE_TTL);
    return shop;
  }

  /**
   * 独自ドメインのホスト名 → 公開中のショップ（0015_shop_domain）。無いホストも短時間覚える（Banto 自身の URL で毎回引かないように）。
   * 見つかったショップ行は shopBySlug のキャッシュにも入れる（続く処理で引き直さない）。
   */
  async shopByDomain(host: string): Promise<PublicShop | null> {
    const key = `domain:${host}`;
    const hit = await this.cache.get<{ shop: PublicShop | null }>(key);
    if (hit) return hit.shop;
    const shop = await this.fetchShop({ domain: host });
    await this.cache.set(key, { shop }, SHOP_ROW_CACHE_TTL);
    if (shop) await this.cache.set(`shop:${shop.slug}`, shop, SHOP_ROW_CACHE_TTL);
    return shop;
  }

  /**
   * 商品の一覧の 1 ページ（お店の画面と公開 API で共通）。DB で絞り込み・並べ替え・キーセットのページ送り
   * （0058 の product_public_list、問い合わせ 1 回）。
   * categories はカテゴリーで絞るときだけ要る（子孫まで広げるため）。cursor は前のページの nextCursor。形が違えば null を返す。
   */
  /**
   * opts.listing: ふつうの一覧（すべての商品・検索・カテゴリー・タグ・絞り込み、ヘッドレスの一覧）として読む。会員の読み取りで、ショップが
   * 「ふつうの一覧に混ぜない」に選んだ会員の条件の商品を足さない（0190）。本文の「商品を並べる」などは渡さない（今までどおり足す）
   */
  async productPage(shop: PublicShop, query: ProductQuery, categories: CategoryRow[], opts: { cursor?: string; count?: boolean; listing?: boolean } = {}): Promise<ProductListPage | null> {
    const sort = query.sort ?? "new";
    const limit = Math.min(PRODUCT_PAGE_MAX, Math.max(1, Math.floor(query.limit ?? PRODUCT_PAGE_MAX)));
    const cursor = opts.cursor ? readCursor(opts.cursor, sort) : undefined;
    if (cursor === null) return null;
    const offset = cursor ? 0 : Math.max(0, Math.floor(query.offset ?? 0));
    // 検索の語があるときの offset は 1,000 まで（深い位置まで読ませて DB を重くさせない。先は cursor で）
    if (offset > (query.q?.trim() ? PRODUCT_SEARCH_OFFSET_MAX : PRODUCT_OFFSET_MAX)) return null;
    const cat = query.category ? categories.find((c) => c.slug === query.category) : undefined;
    // タグ 2 つ以上・価格は 0150 から。当たる前は最初のタグだけで絞る（filtersIgnored。お店の画面は絞らないまま描き、公開 API は 409）
    const tags = [...new Set([...(query.tag ? [query.tag] : []), ...(query.tags ?? [])])];
    const wantsOptions = Boolean(query.options && Object.keys(query.options).length > 0);
    const wantsAttrs = Boolean(query.attrs && Object.keys(query.attrs).length > 0);
    const wants = tags.length > 1 || query.priceMin !== undefined || query.priceMax !== undefined || wantsOptions || wantsAttrs;
    // 選択肢は 0153 から（0150 の上に足した引数）。0153 があれば 0150 もある
    const optionsOk = wantsOptions && (await this.migratedTo(LIST_OPTIONS_MIGRATION));
    const filters = wants && (optionsOk || (await this.migratedTo(LIST_FILTERS_MIGRATION)));
    // セール中は 0184 から（当たる前は絞らずに描き、公開 API は 409）。0184 の引数は 0153 の上に足した
    const saleOk = Boolean(query.sale) && (await this.migratedTo(LIST_SALE_MIGRATION));
    // 独自項目は 0187 から（0184 の上に足した引数。0187 があれば 0184 もある）
    const attrsOk = wantsAttrs && (await this.migratedTo(ATTR_FILTER_MIGRATION));
    // 0184 の前は、セール中で絞ったことにして短い検索の語を DB に渡さない（DB は q_too_short で断る）。絞らない一覧の空のページで返す
    if (query.sale && !saleOk && searchTooShort(query.q) && !(query.tags?.length || query.tag || query.category || query.brand)) {
      return { items: [], total: 0, totalCapped: false, limit, offset, nextOffset: null, nextCursor: null, saleIgnored: true };
    }
    // その会員の条件の商品だけの一覧（0190）: 会員の読み取りの経路だけ（DB が会員がその条件に合うかを確かめる）。ゲスト・0190 の前は空
    const excludeReady = this.reader !== null && (query.audience !== undefined || opts.listing === true) && (await this.migratedTo(LIST_EXCLUDE_MIGRATION));
    if (query.audience !== undefined && !excludeReady) {
      return { items: [], total: 0, totalCapped: false, limit, offset, nextOffset: null, nextCursor: null, ...(this.reader !== null ? { audienceIgnored: true } : {}) };
    }
    const memberArgs = excludeReady ? (query.audience !== undefined ? { p_audience: query.audience } : { p_list: true }) : {};
    const args = {
      p_shop_id: shop.id,
      p_sort: sort,
      p_limit: limit,
      p_after: cursor ? { k: cursor.k, id: cursor.id } : null,
      p_offset: offset,
      p_tag: filters ? null : (tags[0] ?? null),
      ...(filters ? { p_tags: tags, p_price_min: query.priceMin ?? null, p_price_max: query.priceMax ?? null } : {}),
      ...(optionsOk ? { p_options: query.options } : {}),
      ...(saleOk ? { p_sale: true } : {}),
      ...(attrsOk ? { p_attrs: query.attrs } : {}),
      // 無いカテゴリーなら 0 件（全件を返さない）
      p_category_ids: query.category ? (cat ? [...descendantIds(categories, cat.id)] : []) : null,
      p_brand: query.brand ?? null,
      // 分けた語をつないだ形で渡す（Worker の「短すぎる」の判定と DB の分け方をずらさない。0161）
      p_q: searchQueryForDb(query.q),
      p_updated_since: query.updatedSince?.toISOString() ?? null,
      p_count: opts.count ?? false,
    };
    // キャッシュするのは、よく見られる最初のページだけ（検索の語・ページの位置・時刻を変えたリクエストでキャッシュを埋められないように）
    // 会員は会員限定の商品を含むのでキャッシュしない（会員の読み取りの経路は 0098 から）
    const reader = this.reader;
    // 絞り込み（タグ 2 つ以上・価格）を求めた一覧はキャッシュしない（0150 の前は最初のタグだけの一覧と同じ引数になり、filtersIgnored の有無が混ざるため）
    // セール中だけの一覧（メニューから開かれる）は、0184 が当たっていればキャッシュする（当たる前は絞らない一覧と同じ引数になるので外す）
    const cacheable = !reader && !cursor && offset === 0 && !args.p_q && !args.p_updated_since && !wants && (!query.sale || saleOk);
    const key = `plist:${JSON.stringify(args)}`;
    const hit = cacheable ? await this.cache.get<ProductListPage>(key) : null;
    if (hit) return hit;
    type ListResult = { items: ListItem[]; next: { k: string | number; id: string } | null; total?: number; total_capped?: boolean };
    const r = reader ? ((await reader.list({ ...args, ...memberArgs })) as ListResult) : await this.db.rpc<ListResult>("product_public_list", args);
    const saleDates = await this.saleDatesFor(r.items);
    const items = r.items.map((x) => ({ ...summaryOf(x), ...(saleDates ? { saleDates } : {}) }));
    const out: ProductListPage = {
      items,
      total: r.total ?? null,
      totalCapped: r.total_capped ?? false,
      limit,
      offset,
      nextOffset: !cursor && r.next && offset + limit <= PRODUCT_OFFSET_MAX ? offset + limit : null,
      nextCursor: r.next ? encodeCursor({ s: sort, k: r.next.k, id: r.next.id }) : null,
      ...(wants && !filters ? { filtersIgnored: true } : {}),
      ...(wantsOptions && !optionsOk ? { optionsIgnored: true } : {}),
      ...(query.sale && !saleOk ? { saleIgnored: true } : {}),
      ...(wantsAttrs && !attrsOk ? { attrsIgnored: true } : {}),
    };
    if (cacheable) await this.cache.set(key, out, this.ttl);
    return out;
  }

  /**
   * 選んだ slug の商品を、その順で（本文の ::: products slugs=…、0112 の product_public_pick、問い合わせ 1 回）。
   * 見えない商品（非公開・会員限定で合わない）は飛ばす
   */
  async productsBySlugs(shop: PublicShop, slugs: readonly string[]): Promise<ProductSummary[]> {
    const list = [...new Set(slugs)].slice(0, PRODUCT_PICK_MAX);
    if (list.length === 0) return [];
    const reader = this.reader;
    const key = `ppick:${shop.id}:${list.join(",")}`;
    const hit = reader ? null : await this.cache.get<ProductSummary[]>(key);
    if (hit) return hit;
    const r = (reader ? await reader.pick(list) : await this.db.rpc<unknown>("product_public_pick", { p_shop_id: shop.id, p_slugs: list })) as { items?: ListItem[] } | null;
    const rows = Array.isArray(r?.items) ? r.items : [];
    const saleDates = await this.saleDatesFor(rows);
    const out = rows.map((x) => ({ ...summaryOf(x), ...(saleDates ? { saleDates } : {}) }));
    if (!reader) await this.cache.set(key, out, this.ttl);
    return out;
  }

  /**
   * 公開中の商品のタグ（多い順に 200 件まで）とカテゴリーごとの件数（子孫を含む、1 商品は 1 回）。
   * 数え済みの表（0058 の product_public_facets、問い合わせ 1 回）。
   */
  async productFacets(shop: PublicShop, categories: CategoryRow[]): Promise<ProductFacets> {
    const key = `facets:${shop.id}`;
    const hit = await this.cache.get<ProductFacets>(key);
    if (hit) return hit;
    const out = await this.db.rpc<ProductFacets>("product_public_facets", { p_shop_id: shop.id, p_tag_limit: PRODUCT_FACET_TAGS });
    await this.cache.set(key, out, this.ttl);
    return out;
  }

  /** 公開中の商品の数（0060。サイトマップのファイルの数を決める） */
  async productCount(shop: PublicShop): Promise<number> {
    const key = `pcount:${shop.id}`;
    const hit = await this.cache.get<{ n: number }>(key);
    if (hit) return hit.n;
    const n = await this.db.rpc<number>("product_public_count", { p_shop_id: shop.id });
    // サイトマップの索引のたびに数えない（ファイルの数が少し遅れて増えるだけ）
    await this.cache.set(key, { n }, 600);
    return n;
  }

  /** サイトマップの 1 ファイル分の [slug, 更新日時]（0060、id 順） */
  async productSlugs(shop: PublicShop, offset: number, limit: number): Promise<[string, string][]> {
    return this.db.rpc<[string, string][]>("product_public_slugs", { p_shop_id: shop.id, p_offset: offset, p_limit: limit });
  }

  /**
   * 商品フィードの 1 ページ（0060、id が after より後ろの公開中の商品 limit 件と、その SKU・在庫・画像）。
   * 在庫は「あり / なし」だけが返る（フィードの availability に要るのはそれだけ）ので、在庫の行は 1 / 0 の数にして渡す
   */
  async feedPage(shop: PublicShop, after: string | null, limit: number): Promise<Omit<FeedCatalogRows, "categories">> {
    const r = await this.db.rpc<Omit<FeedCatalogRows, "categories" | "inventory"> & { inventory: { sku_id: string; in_stock: boolean }[] }>("product_feed_page", { p_shop_id: shop.id, p_after: after, p_limit: limit });
    return { ...r, inventory: r.inventory.map((i) => ({ sku_id: i.sku_id, available: i.in_stock ? 1 : 0 })) };
  }

  /** このデプロイの Workers のプラン（0060 の banto_site_plan。裏の処理が 1 回に進める量） */
  async sitePlan(): Promise<"free" | "paid"> {
    return (await this.db.rpc<string>("banto_site_plan", {})) === "paid" ? "paid" : "free";
  }

  /**
   * カートの行の商品の画像（item.image）。公開中の商品のもの（RLS）を商品の組ごとに短時間覚える。
   * 会員だけに見せる商品（hidden、0098 の hide）は匿名では 0 行なので、会員なら 0185 から会員の読み取りの経路でその商品の分だけ足す
   * （会員の結果は覚えない・ゲストの結果と混ぜない。カートに会員だけに見せる商品が無ければ DB の往復は今までどおり）
   */
  async cartImages(shop: PublicShop, productIds: readonly string[], hidden: readonly string[] = []): Promise<ProductImageRow[]> {
    const ids = [...new Set(productIds)].sort();
    if (ids.length === 0) return [];
    const hiddenIds = [...new Set(hidden)].filter((x) => ids.includes(x)).sort();
    const memberPart = hiddenIds.length > 0 && this.reader && (await this.migratedTo(MEMBER_CART_IMAGES_MIGRATION)) ? this.reader : null;
    const [open, member] = await Promise.all([
      this.cartImagesOpen(shop, ids),
      memberPart ? memberPart.images(hiddenIds).then((r) => (Array.isArray(r) ? (r as ProductImageRow[]) : [])) : Promise.resolve([] as ProductImageRow[]),
    ]);
    if (member.length === 0) return open;
    const has = new Set(open.map((r) => r.product_id));
    return [...open, ...member.filter((r) => !has.has(r.product_id))].sort((a, b) => a.sort_order - b.sort_order);
  }

  private async cartImagesOpen(shop: PublicShop, ids: string[]): Promise<ProductImageRow[]> {
    const key = `cart_images:${shop.id}:${ids.join(",")}`;
    const hit = await this.cache.get<ProductImageRow[]>(key);
    if (hit) return hit;
    const rows = (await selectIn<ProductImageRow>(this.db, "product_images", "*", shop.id, "product_id", ids)).sort((a, b) => a.sort_order - b.sort_order);
    await this.cache.set(key, rows, this.ttl);
    return rows;
  }

  /**
   * お店の画面が Liquid のテーマを描いてよいか: Workers のプランと、plan_limits.theme_versions が 0（使わせない）でないか（0074 の banto_site_liquid）。
   * ショップ行と同じく isolate で短く覚える
   */
  async siteLiquidCached(): Promise<{ plan: "free" | "paid"; themes: boolean }> {
    const hit = await this.cache.get<{ plan: "free" | "paid"; themes: boolean }>("site_liquid");
    if (hit) return hit;
    const r = await this.db.rpc<{ plan?: unknown; themes?: unknown } | null>("banto_site_liquid", {});
    const v: { plan: "free" | "paid"; themes: boolean } = { plan: r?.plan === "paid" ? "paid" : "free", themes: r?.themes !== false };
    await this.cache.set("site_liquid", v, 60);
    return v;
  }

  /**
   * カテゴリー（公開中のショップのもの、RLS）。商品一覧と同じく短時間キャッシュする。
   */
  async listCategories(shop: PublicShop): Promise<CategoryRow[]> {
    const key = `categories:${shop.id}`;
    const hit = await this.cache.get<CategoryRow[]>(key);
    if (hit) return hit;
    const rows = await this.db.from<CategoryRow>("categories").select("*", { eq: { shop_id: shop.id }, order: "sort_order.asc" });
    await this.cache.set(key, rows, SHOP_ROW_CACHE_TTL);
    return rows;
  }

  /**
   * 実店舗（同梱モジュール store_tryon、0025 の shop_store_list）。公開の列だけ（お知らせの宛先は読めない）。短時間キャッシュする。
   */
  async listStores(shop: PublicShop): Promise<StoreRow[]> {
    const key = `stores:${shop.id}`;
    const hit = await this.cache.get<StoreRow[]>(key);
    if (hit) return hit;
    const rows = await this.db.rpc<StoreRow[]>("shop_store_list", { p_shop_id: shop.id });
    await this.cache.set(key, rows, SHOP_ROW_CACHE_TTL);
    return rows;
  }

  /** ショップのページ（同梱モジュール pages、0079）。公開中のものだけ（RLS）。商品の一覧と同じく短時間キャッシュする */
  async pageByHandle(shop: PublicShop, handle: string): Promise<PageRow | null> {
    // 会員: 会員限定のページも（0100。キャッシュしない）
    if (this.reader) {
      const r = (await this.reader.page(handle)) as PageRow | null;
      return r && typeof r === "object" ? r : null;
    }
    const key = `page:${shop.id}:${handle}`;
    const hit = await this.cache.get<{ page: PageRow | null }>(key);
    if (hit) return hit.page;
    const rows = await this.db.from<PageRow>("pages").select(PUBLIC_PAGE_COLUMNS, { eq: { shop_id: shop.id, handle, published: true }, limit: 1 });
    const page = rows[0] ?? null;
    await this.cache.set(key, { page }, this.ttl);
    return page;
  }

  /**
   * ひな形に割り当てたページ（0101、id で）。いつも匿名の読み取り（会員限定・非公開・予約公開の前・ゴミ箱のページは見えない → null で今までの画面に戻す）
   */
  async layoutPage(shop: PublicShop, id: string): Promise<PageRow | null> {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    const key = `layout:${shop.id}:${id}`;
    const hit = await this.cache.get<{ page: PageRow | null }>(key);
    if (hit) return hit.page;
    const rows = await this.db.from<PageRow>("pages").select(PUBLIC_PAGE_COLUMNS, { eq: { shop_id: shop.id, id, published: true }, limit: 1 });
    const page = rows[0] ?? null;
    await this.cache.set(key, { page }, this.ttl);
    return page;
  }

  /**
   * 本文に差し込む部品（`::: include`、0122、src/content/include.ts）。いつも匿名の読み取り（公開中のページだけ。会員限定・下書き・予約・ゴミ箱は見えない）。
   * 本文の差し込みの分をまとめて 1 回。短時間キャッシュ
   */
  async includeParts(shop: PublicShop, handles: readonly string[]): Promise<IncludePart[]> {
    const list = [...new Set(handles)].sort();
    if (list.length === 0) return [];
    const key = `include:${shop.id}:${list.join(",")}`;
    const hit = await this.cache.get<IncludePart[]>(key);
    if (hit) return hit;
    const rows = await this.db.from<IncludePart>("pages").select("id,handle,body,updated_at", { eq: { shop_id: shop.id, published: true }, in: { handle: list }, limit: list.length });
    await this.cache.set(key, rows, this.ttl);
    return rows;
  }

  /** ブログ（id で。ひな形のプレビューの見本だけが使う。匿名の読み取り） */
  async blogById(shop: PublicShop, id: string): Promise<BlogRow | null> {
    if (!/^[0-9a-f-]{36}$/.test(id)) return null;
    const rows = await this.db.from<BlogRow>("blogs").select("*", { eq: { shop_id: shop.id, id }, limit: 1 });
    return rows[0] ?? null;
  }

  /** 同じブログの前後の記事（公開した日時の順。匿名の読み取りで、会員限定の記事は入らない）。ひな形の「前後の記事」の部品だけが使う */
  async articleNeighbors(shop: PublicShop, blogId: string, article: Pick<ArticleRow, "id" | "published_at">): Promise<{ prev: Pick<ArticleRow, "handle" | "title"> | null; next: Pick<ArticleRow, "handle" | "title"> | null }> {
    if (!article.published_at) return { prev: null, next: null };
    const key = `neighbors:${blogId}:${article.id}`;
    const hit = await this.cache.get<{ prev: Pick<ArticleRow, "handle" | "title"> | null; next: Pick<ArticleRow, "handle" | "title"> | null }>(key);
    if (hit) return hit;
    const base = { eq: { shop_id: shop.id, blog_id: blogId, published: true }, limit: 1 } as const;
    const [older, newer] = await Promise.all([
      this.db.from<ArticleRow>("articles").select("handle,title", { ...base, where: [{ col: "published_at", op: "lt", value: article.published_at }], order: "published_at.desc" }),
      this.db.from<ArticleRow>("articles").select("handle,title", { ...base, where: [{ col: "published_at", op: "gt", value: article.published_at }], order: "published_at.asc" }),
    ]);
    const out = { prev: older[0] ?? null, next: newer[0] ?? null };
    await this.cache.set(key, out, this.ttl);
    return out;
  }

  /**
   * 公開中のページの一覧（ヘッドレスの API。本文は持たない）。1 つのショップに 100 まで（0079）なので全部。短時間キャッシュ
   */
  async pagesList(shop: PublicShop): Promise<Omit<PageRow, "body">[]> {
    const key = `pages:${shop.id}`;
    const hit = await this.cache.get<Omit<PageRow, "body">[]>(key);
    if (hit) return hit;
    const cols = "id,shop_id,handle,title,seo_title,seo_description,template_suffix,nav,sort_order,published,created_at,updated_at,published_at,image_url";
    // 部品のページ（0122）は一覧に出さない
    const rows = await this.db.from<Omit<PageRow, "body">>("pages").select(cols, { eq: { shop_id: shop.id, published: true, is_part: false }, order: "sort_order.asc,id.asc", limit: 100 });
    await this.cache.set(key, rows, this.ttl);
    return rows;
  }

  /** ブログの一覧（ヘッドレスの API。1 つのショップに 20 まで、0081）。短時間キャッシュ */
  async blogsList(shop: PublicShop): Promise<BlogRow[]> {
    const key = `blogs:${shop.id}`;
    const hit = await this.cache.get<BlogRow[]>(key);
    if (hit) return hit;
    const rows = await this.db.from<BlogRow>("blogs").select("*", { eq: { shop_id: shop.id }, order: "sort_order.asc,id.asc", limit: 20 });
    await this.cache.set(key, rows, this.ttl);
    return rows;
  }

  /** サイトマップに載せるページ（公開中のものの handle と更新日時） */
  async pageHandles(shop: PublicShop): Promise<{ handle: string; updated_at: string }[]> {
    // 部品のページ（0122）は載せない
    return this.db.from<{ handle: string; updated_at: string }>("pages").select("handle,updated_at", { eq: { shop_id: shop.id, published: true, is_part: false }, order: "sort_order.asc", limit: 1000 });
  }

  /** ブログ（同梱モジュール blog、0081）。公開中のショップのものだけ（RLS）。短時間キャッシュ */
  async blogByHandle(shop: PublicShop, handle: string): Promise<BlogRow | null> {
    const key = `blog:${shop.id}:${handle}`;
    const hit = await this.cache.get<{ blog: BlogRow | null }>(key);
    if (hit) return hit.blog;
    const rows = await this.db.from<BlogRow>("blogs").select("*", { eq: { shop_id: shop.id, handle }, limit: 1 });
    const blog = rows[0] ?? null;
    await this.cache.set(key, { blog }, this.ttl);
    return blog;
  }

  /**
   * ブログの記事の一覧（公開中・日時を過ぎた・ゴミ箱の外は RLS）。sort の順（無ければ公開した日時の新しい順。articleSortFor で決める）、tag で絞る。
   * 1 つ多く読んで次のページがあるかを決める。キャッシュはページごと（深さは ARTICLES_OFFSET_MAX まで）
   */
  async articlesPage(shop: PublicShop, blogId: string, opts: { offset: number; limit: number; tag?: string | null; sort?: ArticleOrder; fields?: Record<string, unknown> | null; withFields?: boolean; fieldSort?: FieldSort | null }): Promise<{ items: ArticleRow[]; hasNext: boolean }> {
    const offset = Math.max(0, Math.min(ARTICLES_OFFSET_MAX, Math.floor(opts.offset)));
    if (this.reader) {
      const rows = (await this.reader.articles(blogId, offset, opts.limit, opts.tag ?? null, opts.sort, opts.fields ?? null, opts.fieldSort ?? null)) as ArticleRow[] | null;
      const list = Array.isArray(rows) ? rows : [];
      return { items: list.slice(0, opts.limit), hasNext: list.length > opts.limit };
    }
    const fs = opts.fieldSort ? fieldSortQuery(opts.fieldSort) : null;
    const key = `articles:${blogId}:${offset}:${opts.limit}:${opts.tag ?? ""}:${opts.sort ?? ""}:${opts.fields ? JSON.stringify(opts.fields) : ""}:${opts.withFields ? 1 : 0}:${opts.fieldSort ? `${opts.fieldSort.key}>${opts.fieldSort.from ?? ""}>${opts.fieldSort.until ? `${opts.fieldSort.until.key}>${opts.fieldSort.until.from}` : ""}` : ""}`;
    const hit = await this.cache.get<{ items: ArticleRow[]; hasNext: boolean }>(key);
    if (hit) return hit;
    // 項目（0117）は当たっている DB だけで読む・絞る（withFields はブログの行に定義の列があるとき）
    const rows = await this.db.from<ArticleRow>("articles").select(opts.withFields ? `${ARTICLE_LIST_COLUMNS},fields` : ARTICLE_LIST_COLUMNS, {
      eq: { shop_id: shop.id, blog_id: blogId, published: true },
      ...(opts.tag ? { arrayContains: { tags: [opts.tag] } } : {}),
      ...(opts.fields && opts.withFields ? { jsonContains: { fields: opts.fields } } : {}),
      // 日付の項目の順・今日以降だけ（0124）
      ...(fs?.where.length ? { where: fs.where } : {}),
      order: fs ? fs.order : articleOrderParam(opts.sort),
      limit: opts.limit + 1,
      offset,
    });
    const out = { items: rows.slice(0, opts.limit), hasNext: rows.length > opts.limit };
    await this.cache.set(key, out, this.ttl);
    return out;
  }

  /**
   * ブログをまたぐ「記事を並べる」（0140）: 選んだブログの記事を 1 つの並びで先頭から limit 件。並びは new / title / 日付の項目の順だけ
   * （手で並べた順はブログごとなので呼ぶ側が渡さない）。ゲストは RLS（blog_id の in）、会員は articles_member_multi。短時間キャッシュ
   */
  async articlesMulti(shop: PublicShop, blogIds: readonly string[], opts: { limit: number; tag?: string | null; sort?: "new" | "title"; fields?: Record<string, unknown> | null; withFields?: boolean; fieldSort?: FieldSort | null }): Promise<ArticleRow[]> {
    const ids = [...new Set(blogIds)].slice(0, 20);
    if (ids.length === 0) return [];
    if (this.reader) {
      const rows = (await this.reader.articlesMulti(ids, opts.limit, opts.tag ?? null, opts.sort, opts.fields ?? null, opts.fieldSort ?? null)) as ArticleRow[] | null;
      return (Array.isArray(rows) ? rows : []).slice(0, opts.limit);
    }
    const fs = opts.fieldSort ? fieldSortQuery(opts.fieldSort) : null;
    const key = `articles-multi:${ids.join(",")}:${opts.limit}:${opts.tag ?? ""}:${opts.sort ?? ""}:${opts.fields ? JSON.stringify(opts.fields) : ""}:${opts.withFields ? 1 : 0}:${opts.fieldSort ? `${opts.fieldSort.key}>${opts.fieldSort.from ?? ""}>${opts.fieldSort.until ? `${opts.fieldSort.until.key}>${opts.fieldSort.until.from}` : ""}` : ""}`;
    const hit = await this.cache.get<ArticleRow[]>(key);
    if (hit) return hit;
    const rows = await this.db.from<ArticleRow>("articles").select(opts.withFields ? `${ARTICLE_LIST_COLUMNS},fields` : ARTICLE_LIST_COLUMNS, {
      eq: { shop_id: shop.id, published: true },
      in: { blog_id: ids },
      ...(opts.tag ? { arrayContains: { tags: [opts.tag] } } : {}),
      ...(opts.fields && opts.withFields ? { jsonContains: { fields: opts.fields } } : {}),
      ...(fs?.where.length ? { where: fs.where } : {}),
      order: fs ? fs.order : articleOrderParam(opts.sort),
      limit: opts.limit,
    });
    await this.cache.set(key, rows, this.ttl);
    return rows;
  }

  /** 記事の項目（0117）が指す記事: そのブログの公開中の記事を URL の名前でまとめて 1 回（RLS。書いた順には並べない）。短時間キャッシュ */
  async articlesByHandles(shop: PublicShop, blogId: string, handles: readonly string[]): Promise<ArticleRow[]> {
    const list = [...new Set(handles)].slice(0, 48);
    if (list.length === 0) return [];
    const key = `articles-pick:${blogId}:${list.join(",")}`;
    const hit = await this.cache.get<ArticleRow[]>(key);
    if (hit) return hit;
    const rows = await this.db.from<ArticleRow>("articles").select(ARTICLE_LIST_COLUMNS, { eq: { shop_id: shop.id, blog_id: blogId, published: true }, in: { handle: list }, limit: list.length });
    await this.cache.set(key, rows, this.ttl);
    return rows;
  }

  /**
   * 実店舗に添える記事（`::: stores articles=<ブログ>`）: 記事の「実店舗」の項目 key が、並べる店舗のどれかを指すもの。
   * 店舗の分をまとめて 1 回（RLS・匿名の読み取り。会員限定の記事は入らない）。ブログの並び順で STORE_ARTICLES_MAX 本まで。短時間キャッシュ
   */
  async articlesForStores(shop: PublicShop, blogId: string, key: string, storeIds: readonly string[], sort: ArticleOrder | undefined, fieldSort: FieldSort | null = null): Promise<(ArticleRow & { fields?: Record<string, unknown> | null })[]> {
    const ids = [...new Set(storeIds)].sort();
    if (ids.length === 0 || !/^[a-z][a-z0-9_]{0,39}$/.test(key)) return [];
    const fs = fieldSort ? fieldSortQuery(fieldSort) : null;
    const cacheKey = `store-articles:${blogId}:${key}:${sort ?? ""}:${fieldSort ? `${fieldSort.key}>${fieldSort.from ?? ""}>${fieldSort.until ? `${fieldSort.until.key}>${fieldSort.until.from}` : ""}` : ""}:${ids.join(",")}`;
    const hit = await this.cache.get<(ArticleRow & { fields?: Record<string, unknown> | null })[]>(cacheKey);
    if (hit) return hit;
    const rows = await this.db.from<ArticleRow & { fields?: Record<string, unknown> | null }>("articles").select(`${ARTICLE_LIST_COLUMNS},fields`, {
      eq: { shop_id: shop.id, blog_id: blogId, published: true },
      in: { [`fields->>${key}`]: ids },
      ...(fs?.where.length ? { where: fs.where } : {}),
      order: fs ? fs.order : articleOrderParam(sort),
      limit: STORE_ARTICLES_MAX,
    });
    await this.cache.set(cacheKey, rows, this.ttl);
    return rows;
  }

  /** 記事 1 つ（公開中のものだけ、RLS） */
  async articleByHandle(shop: PublicShop, blogId: string, handle: string): Promise<ArticleRow | null> {
    if (this.reader) {
      const r = (await this.reader.article(blogId, handle)) as ArticleRow | null;
      return r && typeof r === "object" ? r : null;
    }
    const key = `article:${blogId}:${handle}`;
    const hit = await this.cache.get<{ article: ArticleRow | null }>(key);
    if (hit) return hit.article;
    const rows = await this.db.from<ArticleRow>("articles").select("*", { eq: { shop_id: shop.id, blog_id: blogId, handle, published: true }, limit: 1 });
    const article = rows[0] ?? null;
    await this.cache.set(key, { article }, this.ttl);
    return article;
  }

  /** サイトマップに載せるブログと記事（公開中のもの。記事は新しい 5,000 まで） */
  async blogSitemap(shop: PublicShop): Promise<{ blogs: { id: string; handle: string }[]; articles: { blog_id: string; handle: string; updated_at: string }[] }> {
    const [blogs, articles] = await Promise.all([
      this.db.from<{ id: string; handle: string }>("blogs").select("id,handle", { eq: { shop_id: shop.id }, order: "sort_order.asc", limit: 100 }),
      this.db.from<{ blog_id: string; handle: string; updated_at: string }>("articles").select("blog_id,handle,updated_at", { eq: { shop_id: shop.id, published: true }, order: "published_at.desc", limit: 5000 }),
    ]);
    return { blogs, articles };
  }

  /**
   * 本文のプラグインのブロック（0086）が使う商品と拡張データ（product_public_get の 1 回だけ。画像・SKU は読まない）。短時間キャッシュ
   */
  async productAppData(shop: PublicShop, slug: string): Promise<ProductRow | null> {
    const key = `app-product:${shop.id}:${slug}`;
    const hit = await this.cache.get<{ product: ProductRow | null }>(key);
    if (hit) return hit.product;
    const raw = await this.db.rpc<ProductRow | null>("product_public_get", { p_shop_id: shop.id, p_slug: slug });
    const product = raw && typeof raw === "object" ? raw : null;
    await this.cache.set(key, { product }, this.ttl);
    return product;
  }

  async productBySlug(shop: PublicShop, slug: string): Promise<ProductDetail | null> {
    // 会員: 商品・画像・SKU と在庫・買えるかを 1 回で（0098）
    if (this.reader) {
      const r = (await this.reader.get(slug)) as { product?: ProductRow; images?: ProductImageRow[]; skus?: SkuWithStock[]; purchasable?: boolean } | null;
      if (!r || !r.product) return null;
      return { product: r.product, images: r.images ?? [], skus: r.skus ?? [], ...saleOf(shop, r.product, r.purchasable !== false, await this.saleDatesFor([r.product])) };
    }
    // 0164 から: 商品・画像・SKU と在庫・ゲストに見せる会員価格を 1 回で（product_public_page。会員の経路と同じ形）
    if (await this.migratedTo(PRODUCT_PAGE_MIGRATION)) {
      const r = await this.db.rpc<{ product?: ProductRow; images?: ProductImageRow[]; skus?: SkuWithStock[] } | null>("product_public_page", { p_shop_id: shop.id, p_slug: slug });
      if (!r || typeof r !== "object" || !r.product) return null;
      return { product: r.product, images: r.images ?? [], skus: r.skus ?? [], ...saleOf(shop, r.product, guestAudienceOk(r.product), await this.saleDatesFor([r.product])) };
    }
    // 0164 の前: product_public_get（0055。attributes は公開の項目だけ）→ 画像・SKU → 在庫・会員価格
    const product = await this.db.rpc<ProductRow | null>("product_public_get", { p_shop_id: shop.id, p_slug: slug });
    if (!product || typeof product !== "object") return null;
    // 在庫はこの商品の SKU の分だけ引く（ショップ全体を読むと 1,000 行の上限で外れた SKU が在庫 0 に見える）。
    // 在庫とゲストに見せる会員価格は SKU がそろった時点で並べて、発売前の判定（版の確認）は商品行だけで決まるので最初から並べて引く
    const [images, [skus, inventory, member], saleDates] = await Promise.all([
      this.db.from<ProductImageRow>("product_images").select("*", { eq: { product_id: product.id }, order: "sort_order.asc" }),
      this.db
        .from<SkuRow>("skus")
        .select("*", { eq: { product_id: product.id }, order: "created_at.asc" })
        .then(async (skus) => {
          const ids = skus.map((s) => s.id);
          const [inventory, member] = await Promise.all([this.inventoryOf(shop, ids), this.memberPricesFor(shop, ids)]);
          return [skus, inventory, member] as const;
        }),
      this.saleDatesFor([product]),
    ]);
    const stock = new Map(inventory.map((i) => [i.sku_id, i.available]));
    return {
      product,
      images,
      skus: skus.map((s) => ({ ...s, available: stock.get(s.id) ?? 0, ...(member.has(s.id) ? { member_price_jpy: member.get(s.id)! } : {}) })),
      ...saleOf(shop, product, guestAudienceOk(product), saleDates),
    };
  }

  /** ゲストに見せる会員価格（0099。同梱モジュール audiences が ON のショップだけ。キャッシュ済みのショップ行で判定） */
  private async memberPricesFor(shop: PublicShop, skuIds: readonly string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    const mods = (shop.settings?.["modules"] ?? {}) as Record<string, unknown>;
    if (skuIds.length === 0 || mods["audiences"] !== true) return out;
    const rows = await this.db.rpc<{ sku_id: string; member_price_jpy: number }[] | null>("product_public_member_prices", { p_shop_id: shop.id, p_sku_ids: [...new Set(skuIds)].slice(0, 200) });
    for (const r of Array.isArray(rows) ? rows : []) if (typeof r.member_price_jpy === "number") out.set(r.sku_id, r.member_price_jpy);
    return out;
  }

  /**
   * SKU の在庫（その SKU の分だけ。SKU が無ければ問い合わせない）。
   * anon は inventory を読めない（0089）ので product_public_stock（公開中の SKU だけ、0〜99 に頭打ち）を 200 個ずつ呼ぶ。
   */
  private async inventoryOf(shop: PublicShop, skuIds: readonly string[]): Promise<InventoryRow[]> {
    const unique = [...new Set(skuIds)];
    const parts: string[][] = [];
    for (let i = 0; i < unique.length; i += PUBLIC_STOCK_MAX_SKUS) parts.push(unique.slice(i, i + PUBLIC_STOCK_MAX_SKUS));
    const rows = await Promise.all(parts.map((part) => this.db.rpc<InventoryRow[] | null>("product_public_stock", { p_shop_id: shop.id, p_sku_ids: part })));
    return rows.flatMap((r) => (Array.isArray(r) ? r : []));
  }

  /** 有効な同梱決済プラグイン（shop_payment_options RPC、anon から読める。シークレットは含まない） */
  async paymentOptions(shop: PublicShop): Promise<{ id: string; settings: Record<string, string | boolean> }[]> {
    const raw = await this.db.rpc<unknown>("shop_payment_options", { p_shop_id: shop.id });
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((o): o is { id: string; settings?: Record<string, string | boolean> } => Boolean(o) && typeof o === "object" && typeof (o as { id?: unknown }).id === "string")
      .map((o) => ({ id: o.id, settings: o.settings ?? {} }));
  }

  /** 先着の獲得ページのキャンペーン（0020、anon RPC。獲得できるものだけ） */
  async couponClaimInfo(shop: PublicShop, campaignId: string): Promise<CouponClaimInfo | null> {
    const r = await this.db.rpc<CouponClaimInfo | null>("coupon_claim_info", { p_shop_id: shop.id, p_campaign_id: campaignId });
    return r && typeof r === "object" ? r : null;
  }

  /** カート表示用: SKU 行 + 商品 + 在庫（公開中のものだけ返る） */
  async skusForCart(shop: PublicShop, skuIds: string[]): Promise<Map<string, CartSkuHit>> {
    const out = new Map<string, CartSkuHit>();
    if (skuIds.length === 0) return out;
    // カートの分だけ引く（ショップ全体を読むと 1,000 行の上限で外れた商品がカートから消える）
    const ids = [...new Set(skuIds)].filter((id) => UUID_RE.test(id)).slice(0, 100);
    if (ids.length === 0) return out;
    const wanted = new Set(skuIds);
    // 会員: SKU・商品・在庫・買えるかを 1 回で（0098）
    if (this.reader) {
      const rows = (await this.reader.skus(ids)) as { sku: SkuWithStock; product: ProductRow; purchasable: boolean }[] | null;
      const list = Array.isArray(rows) ? rows : [];
      const saleDates = await this.saleDatesFor(list.map((r) => r.product));
      for (const r of list) if (wanted.has(r.sku.id)) out.set(r.sku.id, { sku: r.sku, product: r.product, ...saleOf(shop, r.product, r.purchasable !== false, saleDates) });
      return out;
    }
    const [skus, released, storeOnly] = await Promise.all([
      this.db.from<SkuRow>("skus").select("*", { eq: { shop_id: shop.id }, in: { id: ids } }),
      // 発売日（0146）・店頭のみ（0149）は当たっていれば読む（発売前は買えない判定は 0148 から。saleDatesFor）
      this.migratedTo("0146_product_released_at"),
      this.migratedTo("0149_product_store_only"),
    ]);
    const [inventory, products] = await Promise.all([
      this.inventoryOf(shop, skus.map((s) => s.id)),
      skus.length === 0 ? [] : this.db.from<ProductRow>("products").select(`${PUBLIC_PRODUCT_COLUMNS},audience_id,audience_mode${released ? ",released_at" : ""}${storeOnly ? ",store_only" : ""}`, { eq: { shop_id: shop.id, published: true }, in: { id: [...new Set(skus.map((s) => s.product_id))] } }),
    ]);
    const stock = new Map(inventory.map((i) => [i.sku_id, i.available]));
    const byProduct = new Map(products.map((p) => [p.id, p]));
    const saleDates = await this.saleDatesFor(products);
    for (const s of skus) {
      const product = byProduct.get(s.product_id);
      if (wanted.has(s.id) && product) out.set(s.id, { sku: { ...s, available: stock.get(s.id) ?? 0 }, product, ...saleOf(shop, product, guestAudienceOk(product), saleDates) });
    }
    return out;
  }
}

// ---------- 一覧の絞り込み・並べ替え・ページング（ストアフロントと公開 API で共通） ----------

export type ProductSort = "new" | "updated" | "price_asc" | "price_desc" | "name";
export const PRODUCT_SORTS: readonly ProductSort[] = ["new", "updated", "price_asc", "price_desc", "name"];
export const PRODUCT_PAGE_MAX = 100;

export interface ProductQuery {
  /** このタグを持つ商品だけ（完全一致） */
  tag?: string;
  /** これらのタグをすべて持つ商品だけ（tag と合わせる、5 つまで。0150、src/storefront/list-filter.ts） */
  tags?: readonly string[];
  /** 一覧の価格（いちばん安い SKU の価格、円）の下限・上限（0150） */
  priceMin?: number;
  priceMax?: number;
  /** 在庫のある SKU の選択肢（鍵 → 値。同じ鍵はどれか、鍵どうしはすべて。0153） */
  options?: Readonly<Record<string, readonly string[]>>;
  /** このカテゴリー（slug）と、その子孫のカテゴリーの商品だけ。categories を渡すこと */
  category?: string;
  /** このブランドの商品だけ（完全一致） */
  brand?: string;
  /** セール中（通常価格のある SKU を 1 つでも持つ）の商品だけ（0184） */
  sale?: boolean;
  /** 商品の独自項目（鍵 → 値。同じ鍵はどれか、鍵どうしはすべて。0187。鍵は絞り込みに使う項目だけを渡すこと） */
  attrs?: Readonly<Record<string, readonly string[]>>;
  /** その会員の条件の商品だけ（条件の id、0190）。ログイン中の会員がその条件に合うときだけ商品が出る（ゲスト・合わない会員は空） */
  audience?: string;
  /** 名前・説明・タグの部分一致（大文字小文字を区別しない） */
  q?: string;
  /** この時刻より後に更新された商品だけ（連携側のキャッシュ更新用） */
  updatedSince?: Date;
  sort?: ProductSort;
  limit?: number;
  offset?: number;
}

/** 商品フィードの材料（src/modules/product-feed/feed.ts の FeedCatalog と同じ形） */
export interface FeedCatalogRows {
  products: ProductRow[];
  skus: SkuRow[];
  inventory: Pick<InventoryRow, "sku_id" | "available">[];
  images: ProductImageRow[];
  categories: CategoryRow[];
}

/** offset で辿れる上限（それより先は cursor）。product_public_list と同じ */
export const PRODUCT_OFFSET_MAX = 10000;
/** 検索の語があるときの offset の上限 */
export const PRODUCT_SEARCH_OFFSET_MAX = 1000;
/** 一覧と一緒に返すタグの数（多い順） */
export const PRODUCT_FACET_TAGS = 200;

export interface ProductListPage {
  items: ProductSummary[];
  /** 絞り込み後の件数。数えなかったら null。10,000 を超えたら 10,000 で totalCapped */
  total: number | null;
  totalCapped: boolean;
  limit: number;
  offset: number;
  /** 次のページの offset（offset で辿っていて 10,000 以内のときだけ）。最後のページなら null */
  nextOffset: number | null;
  /** 次のページの cursor。最後のページなら null */
  nextCursor: string | null;
  /** 0150 が当たる前で、タグ 2 つ以上・価格の絞り込みを使えなかった（最初のタグだけで絞った） */
  filtersIgnored?: boolean;
  /** 0153 が当たる前で、選択肢の絞り込みを使えなかった */
  optionsIgnored?: boolean;
  /** セール中を求めたが 0184 の前で絞らなかった */
  saleIgnored?: boolean;
  /** 独自項目を求めたが 0187 の前で絞らなかった */
  attrsIgnored?: boolean;
  /** その会員の条件の商品だけの一覧を、0190 の前なので出せなかった（会員の読み取りのときだけ。公開 API は 409） */
  audienceIgnored?: boolean;
}

export interface ProductFacets {
  tags: { tag: string; count: number }[];
  /** カテゴリーの id → 公開中の商品の数（子孫を含む） */
  categories: Record<string, number>;
  /** 公開の一覧に出る商品のいちばん高い一覧の価格（価格の欄の上限）。0150 から。無い（undefined）なら 0150 の前 */
  price_max?: number | null;
  /** 選択肢の鍵 × 値ごとの在庫のある公開の商品の数（0153 から。無ければ 0153 の前） */
  options?: { key: string; value: string; count: number }[];
  /** ブランドごとの公開の商品の数（多い順に 100 まで。0162 から。無ければ 0162 の前） */
  brands?: { brand: string; count: number }[];
  /** セール中の公開の商品の数（0184 から。無ければ 0184 の前） */
  sale?: number;
  /** 絞り込みに使う独自項目の鍵 × 値ごとの公開の商品の数（0187 から。鍵ごとに多い順に 50 まで） */
  attrs?: { key: string; value: string; count: number }[];
}

/** ゲストの商品ページを 1 回で読む関数（product_public_page） */
export const PRODUCT_PAGE_MIGRATION = "0164_product_public_page";

/** 本文の「商品を並べる」で選べる商品の数（1 ページの全部のブロックの合計。0112 の product_public_pick と同じ） */
export const PRODUCT_PICK_MAX = 100;
/** 実店舗に添える記事を 1 つのブロックで読む数（`::: stores articles=`。店舗ごとの数は limit） */
export const STORE_ARTICLES_MAX = 300;

const summaryOf = (x: ListItem): ProductSummary => ({
  product: { id: x.id, slug: x.slug, name: x.name, tags: x.tags ?? [], category_id: x.category_id, extra_category_ids: x.extra_category_ids ?? [], brand: x.brand, created_at: x.created_at, updated_at: x.updated_at, released_at: x.released_at ?? null },
  image: x.image,
  minPrice: x.min_price_jpy,
  compareAt: x.compare_at_price_jpy,
  ...(x.attributes && typeof x.attributes === "object" ? { attributes: x.attributes } : {}),
});

/** product_public_list の 1 行 */
interface ListItem extends ProductListRow {
  min_price_jpy: number | null;
  compare_at_price_jpy: number | null;
  image: ProductListImage | null;
  /** 0121: カードに出す独自項目 */
  attributes?: Record<string, unknown>;
}

/**
 * ページ送りの位置（並べ替えの値と id）。base64url の JSON。
 * 並べ替えを変えて使い回されたら受け付けない（位置の意味が変わるため）
 */
type Cursor = { s: ProductSort; k: string | number; id: string };

function readCursor(text: string, sort: ProductSort): Cursor | null {
  const v = decodeCursor(text);
  if (!v || v["s"] !== sort) return null;
  const k = v["k"];
  const id = v["id"];
  if (typeof id !== "string" || !UUID_RE.test(id)) return null;
  // 並べ替えの値の型と範囲を DB の列と同じに確かめる（DB で型に直せない値を渡して 500 にさせない）
  const price = sort === "price_asc" || sort === "price_desc";
  if (price ? !(typeof k === "number" && Number.isInteger(k) && k >= -1 && k <= 2147483647) : sort === "name" ? !(typeof k === "string" && k.length <= 300) : !(typeof k === "string" && ISO_TIMESTAMP.test(k))) return null;
  return { s: sort, k: k as string | number, id };
}

