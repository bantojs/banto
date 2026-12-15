/**
 * 同梱モジュール「Google アナリティクス（GA4）」（ga4、既定 OFF）。docs/ga4.md
 * 運営者自身の測定 ID（shops.settings.analytics.ga4_id、0041 で公開の settings に入る）のタグを、お店の画面の <head> に入れる
 * （コアの口 src/storefront/head.ts）。コアが積んだ中立の出来事（src/storefront/events.ts）を GA4 の EC のイベントにする。
 * 送り先は運営者の GA4 で、開発チームには何も送らない（CLAUDE.md §1-9）。個人情報は送らない（出来事に入っていない）。
 */
import type { PublicShop } from "../../storefront/data";
import type { ShopEvent } from "../../storefront/events";
import type { HeadTag, StorefrontHeadContributor } from "../../storefront/head";
import { moduleEnabled } from "../registry";

export const GA4_MODULE = "ga4";
export const GA4_ID_RE = /^G-[A-Z0-9]{4,20}$/;

export function ga4Id(settings: Record<string, unknown> | null | undefined): string | null {
  const a = settings?.["analytics"];
  const id = a && typeof a === "object" && !Array.isArray(a) ? (a as Record<string, unknown>)["ga4_id"] : null;
  return typeof id === "string" && GA4_ID_RE.test(id) ? id : null;
}

/** サーバーから購入を送る設定が効いているか（モジュールが ON・測定 ID がある・settings.analytics.mp。0193、src/modules/ga4/mp.ts）。このときブラウザは purchase を送らない */
export function ga4MpOn(settings: Record<string, unknown> | null | undefined): boolean {
  if (!moduleEnabled(settings, GA4_MODULE) || !ga4Id(settings)) return false;
  const a = settings?.["analytics"];
  return Boolean(a && typeof a === "object" && !Array.isArray(a) && (a as Record<string, unknown>)["mp"] === true);
}

// page_view は GA4 の config が自分で送るので重ねない。記事は GA4 の決まったイベントが無いので view_article（独自のイベント）
const GA4_EVENT: Record<ShopEvent["type"], string | null> = {
  product_view: "view_item",
  list_view: "view_item_list",
  cart_add: "add_to_cart",
  cart_remove: "remove_from_cart",
  cart_view: "view_cart",
  checkout_start: "begin_checkout",
  shipping_info: "add_shipping_info",
  payment_info: "add_payment_info",
  purchase: "purchase",
  article_view: "view_article",
  page_view: null,
};

/** GA4 の items の 1 行。price は値引きの後の単価、discount は 1 個あたりの値引き（GA4 の決まり） */
function ga4Item(i: ShopEvent["items"][number], index?: number): Record<string, unknown> {
  const discount = i.discount && i.discount > 0 ? i.discount : 0;
  return {
    ...(i.sku ? { item_id: i.sku } : {}),
    item_name: i.name,
    ...(i.variant ? { item_variant: i.variant } : {}),
    ...(i.brand ? { item_brand: i.brand } : {}),
    ...(i.category ? { item_category: i.category } : {}),
    price: i.price - discount,
    ...(discount ? { discount } : {}),
    ...(i.quantity ? { quantity: i.quantity } : {}),
    ...(index !== undefined ? { index } : {}),
  };
}

/**
 * 出来事 → GA4 の EC のイベントの引数（https://developers.google.com/analytics/devguides/collection/ga4/ecommerce）。
 * value は明細の合計（price × quantity。GA4 の決まりで送料・税を含めない）。数量の無い出来事（商品を見た・一覧）は出来事の金額。
 * 送料・手数料は shipping、消費税は tax に分けて送る。
 */
export function ga4Params(e: ShopEvent): Record<string, unknown> {
  if (e.type === "article_view" && e.article) return { article_id: e.article.id, blog: e.article.blog, ...(e.article.author ? { author: e.article.author } : {}) };
  const items = e.items.map((i, n) => ga4Item(i, e.type === "list_view" ? n : undefined));
  const counted = e.items.length > 0 && e.items.every((i) => i.quantity);
  const value = counted ? e.items.reduce((sum, i) => sum + (i.price - (i.discount && i.discount > 0 ? i.discount : 0)) * (i.quantity ?? 0), 0) : e.value_jpy;
  if (e.type === "list_view") return { ...(e.list ? { item_list_id: e.list.id, item_list_name: e.list.name } : {}), items };
  return {
    currency: "JPY",
    value,
    items,
    // GA4 は同じ transaction_id の購入を重ねて数えない（完了画面を開き直しても 1 回）
    ...(e.order_number !== undefined ? { transaction_id: String(e.order_number) } : {}),
    ...(e.shipping_jpy !== undefined || e.fee_jpy !== undefined ? { shipping: (e.shipping_jpy ?? 0) + (e.fee_jpy ?? 0) } : {}),
    ...(e.tax_jpy !== undefined ? { tax: e.tax_jpy } : {}),
    ...(e.coupon ? { coupon: e.coupon } : {}),
    ...(e.payment_type ? { payment_type: e.payment_type } : {}),
  };
}

/** <script> の中に置く JSON（</script> や <!-- で抜けさせない） */
const scriptJson = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/**
 * GA4 に渡す URL から、Banto が URL に載せる券を外す（完了画面の ?s=・お問い合わせ・会員のログインのリンクの ?t=・?c=・token、テーマのプレビューの preview_token・ヘッドレスのカートの cart・ログインの戻りの code・state・Amazon Pay の戻りなど。
 * gtag は既定で page_location と page_referrer に URL を丸ごと送るので、券を持った人ならできる操作（取りやめ・照会）を GA4 を読める人に渡さない）。
 * utm_* など分析に使う値は残す
 */
export const GA4_SCRUB_PARAMS = ["s", "t", "c", "token", "preview_token", "cart", "code", "state", "email", "amazonCheckoutSessionId"] as const;
const GA4_CONFIG_SCRUB = `function bantoScrub(h){try{var u=new URL(h);${JSON.stringify(GA4_SCRUB_PARAMS)}.forEach(function(k){u.searchParams.delete(k)});return u.href}catch(e){return ""}}`;

export function ga4Tags(id: string, events: readonly ShopEvent[], opts: { serverPurchase?: boolean } = {}): HeadTag[] {
  const calls = events
    // サーバーから送るショップ（0193）は、二重に数えないよう purchase をブラウザから送らない
    .filter((e) => GA4_EVENT[e.type] && !(opts.serverPurchase && e.type === "purchase"))
    .map((e) => `gtag("event",${scriptJson(GA4_EVENT[e.type])},${scriptJson(ga4Params(e))});`)
    .join("");
  return [
    { kind: "script", src: `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(id)}` },
    { kind: "inline-script", code: `window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag("js",new Date());${GA4_CONFIG_SCRUB}gtag("config",${scriptJson(id)},{page_location:bantoScrub(location.href),page_referrer:document.referrer?bantoScrub(document.referrer):undefined});${calls}` },
  ];
}

export const ga4Head: StorefrontHeadContributor = {
  module: GA4_MODULE,
  tags(shop: PublicShop, events) {
    const id = moduleEnabled(shop.settings, GA4_MODULE) ? ga4Id(shop.settings) : null;
    return id ? ga4Tags(id, events, { serverPurchase: ga4MpOn(shop.settings) }) : [];
  },
};
