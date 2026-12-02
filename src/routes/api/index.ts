import { eventsApi } from "../../modules/event-relay/routes";
import { checkoutMembersOnly } from "../../commerce/checkout";
import { CARE_MODULE, productCareView } from "../../care-labels/care";
import { moduleEnabled } from "../../modules/registry";
import { dialogsApi } from "../../modules/dialogs/api";
import { Hono } from "hono";
import { apiViewerData } from "../audience-render";
import { optionLabel, optionNamesOf, type OptionNames } from "../../products/option-names";
import { connectApi } from "./connect";
import { appDataOf, productReviews } from "../../apps/app-data";
import { sizeChartJson, sizeChartOf } from "../../size-charts/chart";
import type { AppEnv } from "../../app";
import { createDbClient } from "../../db/client";
import { searchTooShort } from "../../storefront/search-words";
import { PRODUCT_OFFSET_MAX, PRODUCT_SEARCH_OFFSET_MAX, PRODUCT_SORTS, StorefrontData, storefrontCacheTtl, type ProductQuery, type ProductSort } from "../../storefront/data";
import { AUDIENCE_PARAM, audienceParamOf, LIST_TAGS_MAX, PRICE_GTE_PARAM, PRICE_LTE_PARAM, SALE_PARAM, VENDOR_PARAM, attrsInvalid, listAttrsOf, saleParamOf, listOptionsOf, listTagsOf, optionsTooMany, priceParamOf, vendorParamOf } from "../../storefront/list-filter";
import { tagsOf } from "../../products/tags";
import { categoryPath, categoryTree, type CategoryNode } from "../../products/categories";
import { cardAttributes, filterFields, productFields, publicAttributes } from "../../products/fields";
import type { CategoryRow } from "../../db/types";
import { imageUrl } from "../../media/images";
import { BANTO_VERSION } from "../../version";
import { mediaBaseUrl, param, publicBaseUrl, type Ctx } from "../common";
import { optionSwatchesOf, swatchFor, swatchView, type OptionSwatches } from "../../products/option-swatches";
import { cors } from "hono/cors";
import { commerceApi } from "./commerce";
import { memberCors, membersApi } from "./members";
import { tryonApi } from "./tryon";
import { inquiriesApi } from "./inquiries";
import { ordersApi } from "./orders";
import { contentApi } from "./content";
import { imageOptionsOf } from "../../products/images";
import { displayOptionAxes } from "../../products/option-axes";
import { publicOpenapiDocument } from "./openapi-public";
import { comingSoon } from "../../products/sale";
import { embedScript } from "../../modules/embed/script";

/**
 * ヘッドレス API（公開）。外部フロント（WordPress・Next.js 等）やプラグインが使う。docs/headless.md
 * 読み取りは anon キーで読むので RLS により published のものだけ返る。カートとチェックアウトは ./commerce.ts。
 * 別ドメインのブラウザから直接呼べるよう CORS を許可する（Cookie を使わないので資格情報は不要）。
 * /api/v1 と /mcp（Bearer トークン必須）には付けない。
 */
export const api = new Hono<AppEnv>();

const publicCors = cors({ origin: "*", allowMethods: ["GET", "POST", "OPTIONS"], allowHeaders: ["Content-Type", "Authorization"], maxAge: 86400 });
api.use("/", publicCors);
api.use("/openapi.json", publicCors);
api.use("/shops", publicCors);
// 会員の API（/api/shops/:shop/members/*）は return_origins のオリジンだけ（0029）。それ以外の公開 API は *
api.use("/shops/*", (c, next) => (/^\/api\/shops\/[^/]+\/members(\/|$)/.test(c.req.path) ? memberCors(c, next) : publicCors(c, next)));
api.route("/", commerceApi);
api.route("/", membersApi);
api.route("/", tryonApi);
api.route("/", inquiriesApi);
api.route("/", ordersApi);
api.route("/", contentApi);
api.route("/", connectApi);
// お店の行動の中継（同梱モジュール event_relay、0107。docs/event-relay.md）
api.route("/", eventsApi);
api.route("/", dialogsApi);

function data(c: Ctx): { sf: StorefrontData; mediaBaseUrl: string } | null {
  const cfg = c.get("adapters").config;
  const url = cfg.get("SUPABASE_URL");
  const anonKey = cfg.get("SUPABASE_ANON_KEY");
  if (!url || !anonKey) return null;
  return {
    sf: new StorefrontData(createDbClient({ url, anonKey, fetch: c.get("deps").fetch }), c.get("adapters").cache, null, storefrontCacheTtl(c.get("adapters").config)),
    mediaBaseUrl: mediaBaseUrl(c),
  };
}

/**
 * 貼れるタグのスクリプト（同梱モジュール embed、docs/embed.md）。公開 API を呼ぶだけの静的なファイルなので、モジュールの ON/OFF も DB も見ない。
 * 貼った側のサイトから <script src> で読む。版は URL に入れる（形を変えるときは v2 を足す）
 */
api.get("/embed/v1.js", (c) =>
  c.body(embedScript(publicBaseUrl(c)), 200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=3600", "Access-Control-Allow-Origin": "*" }),
);

api.get("/openapi.json", (c) => c.json(publicOpenapiDocument(new URL(c.req.url).origin, BANTO_VERSION)));
api.get("/", (c) => c.json({ name: "banto", version: BANTO_VERSION, openapi: "/api/openapi.json", public: ["/api/shops", "/api/shops/:slug", "/api/shops/:slug/products", "/api/shops/:slug/products/:slug", "/api/shops/:slug/categories", "/api/shops/:slug/pages", "/api/shops/:slug/pages/:handle", "/api/shops/:slug/blogs", "/api/shops/:slug/blogs/:blog/articles", "/api/shops/:slug/blogs/:blog/articles/:article"], cart: ["GET /api/shops/:slug/cart", "POST /api/shops/:slug/cart"], checkout: ["POST /api/shops/:slug/checkout/quote", "POST /api/shops/:slug/checkout"], buy_link: "/:slug/buy?sku=<sku_id>&qty=1", docs: "docs/headless.md", authenticated: "/api/v1 (OpenAPI: /api/v1/openapi.json)", mcp: "/mcp" }));

api.get("/shops", async (c: Ctx) => {
  const d = data(c);
  if (!d) return c.json({ error: "not_configured" }, 503);
  const shops = await d.sf.listShops();
  return c.json({ shops: shops.map((s) => ({ id: s.id, slug: s.slug, name: s.name })) });
});

api.get("/shops/:shop", async (c: Ctx) => {
  const d = data(c);
  if (!d) return c.json({ error: "not_configured" }, 503);
  const shop = await d.sf.shopBySlug(param(c, "shop"));
  if (!shop) return c.json({ error: "not_found" }, 404);
  // legal_links: 法務のページを連携サイトに向けていて、最後の確認で生きていた外の URL（0062。無ければ空）
  // checkout_members_only: 注文に会員トークンが要るショップか（0165。連携側はカートの段階でログイン・会員登録に回せる）
  return c.json({ shop: { id: shop.id, slug: shop.slug, name: shop.name, legal_notice: shop.legal_notice, privacy_policy: shop.privacy_policy, return_policy: shop.return_policy, legal_links: shop.legal_links ?? {}, checkout_members_only: checkoutMembersOnly(shop.settings) } });
});

/**
 * 商品一覧。?tag=&category=&brand=&q=&updated_since=&sort=new|updated|price_asc|price_desc|name&limit=&offset=&cursor=
 * （limit は既定・上限 100）。category は子孫のカテゴリーを含む。
 * tag はくり返すとすべてを持つ商品（5 つまで）、価格は ?filter.v.price.gte= / lte=（円、一覧の価格 = いちばん安い SKU。0150、
 * 当たる前の DB では 409 migration_required。src/storefront/list-filter.ts）。
 * ページ送りは cursor（前の応答の next_cursor）。offset は 10,000 まで（docs/headless.md）。
 * q は空白で語に分けて、すべての語を含む商品（5 語まで、0161）。3 文字以上の語が 1 つも無ければタグ・カテゴリー・ブランドの絞り込みと一緒のときだけ。
 * total は最初のページ（cursor も offset も無いとき）だけ、10,000 まで数える（超えたら total_capped: true、2 ページ目からは null）。検索の語があるときの offset は 1,000 まで。
 * tags はショップ全体（絞り込み前）のタグと件数（多い順に 200 件まで）、price_max はいちばん高い一覧の価格（0150 から）、brands はブランドと件数（0162 から）で、連携側の絞り込み UI に使う。
 * ブランドは brand か filter.p.vendor（お店の画面と同じ名前）。
 * セール中（通常価格のある SKU を 1 つでも持つ商品）だけは sale=1 か filter.v.sale=1（0184 から。当たる前は 409 migration_required）。sale はセール中の商品の数。
 * 商品の独自項目は filter.p.m.custom.<鍵>=<値>（0187 から。絞り込みに使う公開の選択肢の項目だけ、くり返すと同じ鍵はどれか・鍵どうしはすべて）。attrs は鍵 × 値ごとの数。
 */
api.get("/shops/:shop/products", async (c: Ctx) => {
  const d = data(c);
  if (!d) return c.json({ error: "not_configured" }, 503);
  const shop = await d.sf.shopBySlug(param(c, "shop"));
  if (!shop) return c.json({ error: "not_found" }, 404);
  const query = productQuery(c, filterFields(productFields(shop.settings)).map((f) => f.key));
  if (typeof query === "string") return c.json({ error: "invalid_request", field: query }, 400);
  const cursor = c.req.query("cursor") || undefined;
  if ((query.offset ?? 0) > (query.q ? PRODUCT_SEARCH_OFFSET_MAX : PRODUCT_OFFSET_MAX)) return c.json({ error: "invalid_request", field: "offset" }, 400);
  // 3 文字以上の語が無ければタグ・カテゴリー・ブランドで絞っているときだけ（banto_product_list と同じ。全件を見る検索をさせない）
  if (searchTooShort(query.q) && !query.tags?.length && !query.category && !query.brand && !query.sale && !query.attrs) return c.json({ error: "invalid_request", field: "q", reason: "too_short" }, 400);
  const categories = await d.sf.listCategories(shop);
  // 会員トークンの会員には会員限定の商品も（0098）
  const sf = await apiViewerData(c, d.sf, shop);
  if (sf instanceof Response) return sf;
  // total は最初のページだけ数える（ページごとに数え直させない）
  const first = !cursor && !query.offset;
  const [page, facets] = await Promise.all([sf.productPage(shop, query, categories, { cursor, count: first, listing: true }), d.sf.productFacets(shop, categories)]);
  if (!page) return c.json({ error: "invalid_request", field: "cursor" }, 400);
  // タグ 2 つ以上・価格は 0150 から（黙って絞らずに返さない）
  if (page.filtersIgnored || page.optionsIgnored || page.saleIgnored || page.attrsIgnored || page.audienceIgnored) return c.json({ error: "migration_required" }, 409);
  const catById = new Map(categories.map((x) => [x.id, x]));
  const cardFields = productFields(shop.settings).filter((f) => f.card);
  return c.json({
    products: page.items.map(({ product, image, minPrice, compareAt, attributes, saleDates }) => ({
      id: product.id,
      slug: product.slug,
      name: product.name,
      brand: product.brand ?? null,
      category: categoryRef(catById.get(product.category_id ?? "")),
      extra_categories: (product.extra_category_ids ?? []).map((id) => categoryRef(catById.get(id))).filter((x) => x !== null),
      tags: tagsOf(product),
      image: image ? imageUrl(d.mediaBaseUrl, image.storage_key) : null,
      thumb: image ? imageUrl(d.mediaBaseUrl, image.thumb_key ?? image.storage_key) : null,
      min_price_jpy: minPrice,
      compare_at_price_jpy: compareAt ?? null,
      /** カードに出す独自項目（0121。定義で card を付けた公開の項目、表示名つき） */
      attributes: cardAttributes(cardFields, attributes),
      created_at: product.created_at,
      updated_at: product.updated_at,
      /** 発売日（0146、無ければ null）。新着順（sort=new）はこの日、無ければ created_at */
      released_at: product.released_at ?? null,
      coming_soon: saleDates === true && comingSoon(product),
    })),
    total: page.total,
    total_capped: page.totalCapped,
    limit: page.limit,
    offset: page.offset,
    next_offset: page.nextOffset,
    next_cursor: page.nextCursor,
    tags: facets.tags,
    // 公開の一覧のいちばん高い一覧の価格（価格の絞り込みの欄の上限。0150 から）
    ...(facets.price_max !== undefined ? { price_max: facets.price_max } : {}),
    // 選択肢の鍵 × 値ごとの在庫のある商品の数（0153 から。key は英字の鍵、表示名はショップの option_names）
    ...(facets.options !== undefined ? { options: facets.options } : {}),
    // ブランドごとの公開の商品の数（多い順に 100 まで。0162 から）
    ...(facets.brands !== undefined ? { brands: facets.brands } : {}),
    // セール中の公開の商品の数（0184 から）
    ...(facets.sale !== undefined ? { sale: facets.sale } : {}),
    // 絞り込みに使う独自項目の鍵 × 値ごとの公開の商品の数（0187 から。鍵ごとに多い順に 50 まで）
    ...(facets.attrs !== undefined ? { attrs: facets.attrs } : {}),
  });
});

/** クエリ文字列 → ProductQuery。形が違う項目があればその名前を返す */
function productQuery(c: Ctx, attrKeys: readonly string[]): ProductQuery | string {
  const out: ProductQuery = {};
  const rawTags = (c.req.queries("tag") ?? []).filter((x) => x.trim() !== "");
  const tags = listTagsOf(rawTags);
  if (new Set(rawTags.map((x) => x.trim())).size > LIST_TAGS_MAX) return "tag";
  if (tags.length > 0) out.tags = tags;
  for (const [k, name] of [["priceMin", PRICE_GTE_PARAM], ["priceMax", PRICE_LTE_PARAM]] as const) {
    const v = c.req.query(name);
    if (v === undefined || v === "") continue;
    const n = priceParamOf(v);
    if (n === undefined) return name;
    out[k] = n;
  }
  // 選択肢（filter.v.option.<key>、0153）。鍵は 3 つまで・値は 10 まで、読めない鍵は 400
  const all = c.req.queries();
  if (optionsTooMany(all)) return "filter.v.option";
  const options = listOptionsOf(all);
  if (options) out.options = options;
  // 独自項目（filter.p.m.custom.<鍵>、0187）。絞り込みに使えない鍵・多すぎる条件は 400
  if (attrsInvalid(all, attrKeys)) return "filter.p.m.custom";
  const attrs = listAttrsOf(all, attrKeys);
  if (attrs) out.attrs = attrs;
  const category = c.req.query("category");
  if (category) out.category = category;
  // その会員の条件の商品だけ（audience=<条件の id>、0190）。形の違う値は 400。合う会員トークンのときだけ商品が出る
  const audienceRaw = c.req.query(AUDIENCE_PARAM)?.trim();
  if (audienceRaw) {
    const audience = audienceParamOf([audienceRaw]);
    if (!audience) return AUDIENCE_PARAM;
    out.audience = audience;
  }
  // ブランド（brand か、お店の画面と同じ filter.p.vendor。両方あれば brand）。長すぎる filter.p.vendor は黙って絞らずに返さず 400
  const vendor = vendorParamOf(all[VENDOR_PARAM]);
  if (!vendor && (all[VENDOR_PARAM] ?? []).some((v) => v.trim() !== "")) return VENDOR_PARAM;
  const brand = c.req.query("brand") || vendor;
  if (brand) out.brand = brand;
  // セール中（sale か、お店の画面と同じ filter.v.sale）。1・true・on で絞る、0・false は絞らない、ほかの値は 400
  for (const name of ["sale", SALE_PARAM]) {
    const vals = (all[name] ?? []).map((v) => v.trim().toLowerCase()).filter((v) => v !== "");
    if (vals.some((v) => !["1", "true", "on", "0", "false", "off"].includes(v))) return name;
    if (saleParamOf(vals)) out.sale = true;
  }
  const q = c.req.query("q")?.trim();
  // 100 文字（コードポイント）で切る（絵文字を半分に割らない。お店の画面・src/storefront/search-words.ts と同じ数え方）
  if (q) out.q = [...q].slice(0, 100).join("");
  const sort = c.req.query("sort");
  if (sort) {
    if (!(PRODUCT_SORTS as readonly string[]).includes(sort)) return "sort";
    out.sort = sort as ProductSort;
  }
  const since = c.req.query("updated_since");
  if (since) {
    const t = Date.parse(since);
    if (Number.isNaN(t)) return "updated_since";
    out.updatedSince = new Date(t);
  }
  for (const k of ["limit", "offset"] as const) {
    const v = c.req.query(k);
    if (v === undefined || v === "") continue;
    const n = Number(v);
    if (!Number.isInteger(n) || n < (k === "limit" ? 1 : 0)) return k;
    out[k] = n;
  }
  return out;
}

api.get("/shops/:shop/products/:product", async (c: Ctx) => {
  const d = data(c);
  if (!d) return c.json({ error: "not_configured" }, 503);
  const shop = await d.sf.shopBySlug(param(c, "shop"));
  if (!shop) return c.json({ error: "not_found" }, 404);
  const sf = await apiViewerData(c, d.sf, shop);
  if (sf instanceof Response) return sf;
  const [detail, categories] = await Promise.all([sf.productBySlug(shop, param(c, "product")), d.sf.listCategories(shop)]);
  if (!detail) {
    // 会員限定の商品（0098）: ゲストには「会員の方だけ」（存在も隠す商品・合わない会員は 404）
    if (!c.req.header("authorization") && (await d.sf.productGate(shop, param(c, "product")))) return c.json({ error: "members_only" }, 403);
    return c.json({ error: "not_found" }, 404);
  }
  const p = detail.product;
  return c.json({
    product: {
      id: p.id,
      slug: p.slug,
      name: p.name,
      description: p.description,
      brand: p.brand ?? null,
      category: categoryRef(categories.find((x) => x.id === p.category_id)),
      /** 最上位から主カテゴリーまで（パンくず用） */
      category_path: categoryPath(categories, p.category_id).map((x) => ({ slug: x.slug, name: x.name })),
      /** 追加カテゴリー（売り場の棚。主カテゴリーのほかに並ぶカテゴリー） */
      extra_categories: (p.extra_category_ids ?? []).map((id) => categoryRef(categories.find((x) => x.id === id))).filter((x) => x !== null),
      tags: tagsOf(p),
      /** 会員限定の商品か（0098）と、この見る人（会員トークンの会員かゲスト）が買えるか。買えなければカートに入れると 403 members_only */
      members_only: Boolean(p.audience_id),
      purchasable: detail.purchasable !== false,
      /** 発売日の前（0148）。見えるが買えない（カートに入れると 403 coming_soon） */
      coming_soon: detail.purchase_block === "coming_soon",
      /** 店頭のみ（0149）。ネットでは買えない。cartable が true ならカートに入れてお店で試着を申し込める（quote では外す） */
      store_only: detail.purchase_block === "store_only",
      cartable: detail.cartable ?? detail.purchasable !== false,
      /** カスタム項目のうち公開するもの（表示名つき） */
      attributes: publicAttributes(productFields(shop.settings), p.attributes),
      updated_at: p.updated_at,
      /** 発売日（0146、無ければ null） */
      released_at: p.released_at ?? null,
      images: detail.images.map((i) => imageUrl(d.mediaBaseUrl, i.storage_key)),
      image_variants: detail.images.map((i) => ({ url: imageUrl(d.mediaBaseUrl, i.storage_key), thumb: imageUrl(d.mediaBaseUrl, i.thumb_key ?? i.storage_key), width: i.width, height: i.height, options: imageOptionsOf(i.options) })),
      // price_jpy はこの見る人の単価（会員トークンの会員なら会員価格。0099）、regular_price_jpy は通常の価格、
      // member_price_jpy はゲストに見せる会員価格（当てはまる決まりのうちいちばん安いもの。無ければ null）
      skus: detail.skus.map((k) => ({ id: k.id, code: k.code, name: k.name, options: k.options ?? {}, gtin: k.gtin ?? null, price_jpy: k.price_jpy, regular_price_jpy: k.regular_price_jpy ?? k.price_jpy, member_price_jpy: k.member_price_jpy ?? null, compare_at_price_jpy: k.compare_at_price_jpy ?? null, in_stock: k.available > 0 })),
      /**
       * SKU を分ける軸（0065）。軸ごとの選択欄に使う。values は SKU に出てくる値（出てくる順）。軸の無い商品は []。
       * swatches は値ごとの見本（0115。{ <値>: { color: "#rrggbb" | null, image: { url, width, height } | null } }、見本の無い値は入らない）
       */
      option_axes: optionAxesForSelect(p.option_axes, detail.skus, optionNamesOf(shop.option_names)).map((a) => ({ ...a, swatches: axisSwatches(d.mediaBaseUrl, optionSwatchesOf(shop.option_swatches), a.key, a.values) })),
      /** SKU の options の key → 表示名（0094） */
      option_names: optionNamesOf(shop.option_names),
      /** 外部プラグインの拡張データ（0084、公開の分だけ）。reviews はレビューの要約（無ければ null） */
      app_data: appDataOf(p).map((x) => ({ app: x.app, kind: x.kind, key: x.key ?? "", data: x.data })),
      reviews: productReviews(p),
      /** 採寸表（同梱モジュール size_charts、0095。どの段の表かは Banto が決めたもの。モジュールが OFF・表が無ければ null） */
      size_chart: sizeChartJson(sizeChartOf(p.size_chart), (k) => imageUrl(d.mediaBaseUrl, k)),
      /**
       * 洗濯表示（同梱モジュール care_labels、0127。商品に無ければ主カテゴリーから親へたどったもの。モジュールが OFF・無ければ null）。
       * symbols は JIS L 0001:2024 の記号番号・区分・意味の文・運営者が上げた絵（無ければ null）
       */
      care: productCareView(moduleEnabled(shop.settings, CARE_MODULE), p, categories, shop, d.mediaBaseUrl),
    },
  });
});

/** カテゴリーの木（公開中の商品数つき、子孫を含む件数） */
api.get("/shops/:shop/categories", async (c: Ctx) => {
  const d = data(c);
  if (!d) return c.json({ error: "not_configured" }, 503);
  const shop = await d.sf.shopBySlug(param(c, "shop"));
  if (!shop) return c.json({ error: "not_found" }, 404);
  const categories = await d.sf.listCategories(shop);
  const facets = await d.sf.productFacets(shop, categories);
  type Node = { slug: string; name: string; count: number; children: Node[] };
  const walk = (nodes: CategoryNode[]): Node[] => nodes.map((n) => ({ slug: n.slug, name: n.name, count: facets.categories[n.id] ?? 0, children: walk(n.children) }));
  return c.json({ categories: walk(categoryTree(categories)) });
});

function optionAxesForSelect(axes: unknown, skus: readonly { options?: Record<string, string | number> }[], names: OptionNames = {}): { key: string; name: string; values: string[] }[] {
  return displayOptionAxes(axes, skus).map((a) => ({
    key: a.key,
    /** 表示名（0094。key は英字で変わらない。選択欄の見出しはこちら） */
    name: optionLabel(names, a.key),
    values: [...new Set(skus.map((k) => String((k.options ?? {})[a.key] ?? "").trim()).filter(Boolean))],
  }));
}

/** 軸の値ごとの見本（見本のある値だけ。0115） */
function axisSwatches(mediaBase: string, table: OptionSwatches, key: string, values: readonly string[]) {
  const out: Record<string, { color: string | null; image: { url: string; width: number; height: number } | null }> = {};
  for (const v of values) {
    const s = swatchView(mediaBase, swatchFor(table, key, v));
    if (s) out[v] = { color: s.color, image: s.image ? { url: s.image.url, width: s.image.width, height: s.image.height } : null };
  }
  return out;
}

function categoryRef(cat: CategoryRow | undefined): { slug: string; name: string } | null {
  return cat ? { slug: cat.slug, name: cat.name } : null;
}
