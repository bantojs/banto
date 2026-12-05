import { deliveryOptions } from "../../modules/delivery-time";
import { ga4MpOn } from "../../modules/ga4/ga4";
import { gaClientFrom } from "../../modules/ga4/mp";
import { memberFreeOverForCart, withApiMember } from "../audience-render";
import { Hono } from "hono";
import type { AppEnv } from "../../app";
import type { PublicShop, StorefrontData } from "../../storefront/data";
import { CART_MAX_COUPONS, CART_MAX_LINES, CART_MAX_QTY, addCoupon, addItem, normalizeCart, removeCoupon, sealCart, setQty, type Cart } from "../../cart/cart";
import { normalizeCode } from "../../commerce/discounts";
import { openJson } from "../../util/signed";
import { anyProvider, choiceAvailable, freeBasesOf, komojuTypesOf, parsePaymentChoice, type PaymentSetup, STATUS_QUERY_PARAM, checkoutMembersOnly, checkoutPart, couponNotice, createQuote, openStatusToken, sealStatusToken, withQueryParam, discountCart, openQuote, paymentSetup, placeOrder, reserveLimits, priceCart, providerAvailable, recheckQuote, returnOrigins, safeReturnUrl, shippingSummary, type QuoteContext, consentCollected } from "../../commerce/checkout";
import { couponSource, memberFreeOverSource, placeOrderDeps, privilegedFor, resumeDepsFor } from "../payment-deps";
import { abandonPayment, resumePayment } from "../../commerce/payment-resume";
import { buyerRejected } from "../../commerce/discounts";
import { memberFromRequest, type ApiMember } from "./members";
import { clientIpFor, publicBaseUrl, publicJsonBody, publicShop, type Ctx } from "../common";
import { shopHome } from "../../storefront/urls";

/**
 * ヘッドレスのカート・チェックアウト API（認証なし、CORS 許可）。docs/headless.md
 *
 *   GET  /api/shops/:shop/cart?cart=<token>       カートの中身（最新の価格・在庫で再計算）
 *   POST /api/shops/:shop/cart                    { cart?, op: add|set|remove|clear|coupon_add|coupon_remove, sku_id?, qty?, code? }
 *   POST /api/shops/:shop/checkout/quote          { cart, provider, address } → 最終確認の内容 + quote
 *   POST /api/shops/:shop/checkout                { quote, success_url?, cancel_url? } → 決済ページの URL
 *
 * カートはサーバーに状態を持たない署名付きトークン（同梱テーマのカート Cookie と同じ形式）。
 * 価格・在庫・送料・合計の判定はすべて Banto が行い、連携側は返ってきた値を表示するだけにする。
 * Cookie を使わないので CSRF は成立しない（ブラウザの資格情報を使う操作が無い）。
 */
export const commerceApi = new Hono<AppEnv>();

interface Scope {
  sf: StorefrontData;
  shop: PublicShop;
  secret: string;
  base: string;
  /** クーポンの判定の材料（同梱モジュール coupons が OFF なら null） */
  coupons: ReturnType<typeof couponSource>;
  /** Authorization: Bearer の会員（Banto の会員トークン、/members/verify で発行）。無ければゲスト */
  member: ApiMember | null;
  /** 「お得な情報やセールの案内を受け取る」の欄を出すか（ショップの設定 × 0050） */
  consent: boolean;
  /** 会員の条件ごとの送料無料の金額（0171）を DB に聞く関数。ゲスト・決まりの無いショップでは無し */
  memberFreeOver?: () => Promise<number | readonly { over: number; excludeSale: boolean }[] | null>;
}

async function scope(c: Ctx): Promise<Scope | Response> {
  const secret = c.get("sessionSecret");
  if (!secret) return c.json({ error: "not_configured" }, 503);
  const p = await publicShop(c);
  if (p instanceof Response) return p;
  const { sf, shop } = p;
  const m = await memberFromRequest(c, shop);
  // トークンが付いているのに確かめられない: 連携側はトークンを更新して呼び直す（黙ってゲスト扱いにすると、会員の値引きが消えて見える）
  if (!m.ok) return c.json({ error: "invalid_member_token" }, 401);
  // 会員限定の商品（0098）: 会員トークンの会員はカートの値付けも会員の読み取りの経路で（買えるかは DB が判定）
  const memberFreeOver = memberFreeOverSource(c, shop, m.member);
  return { sf: withApiMember(c, sf, shop, m.member), shop, secret, base: publicBaseUrl(c), coupons: couponSource(c, shop), member: m.member, consent: consentCollected(shop), ...(memberFreeOver ? { memberFreeOver } : {}) };
}

/** JSON の本文（上限は公開 API 共通。超えたら 413）。形が違えば null */
const jsonBody = (c: Ctx): Promise<Record<string, unknown> | null> => publicJsonBody(c);

/** トークン → カート。省略なら空、署名が合わなければ null（連携側は保持しているトークンを捨てて作り直す） */
async function openCartToken(secret: string, token: unknown): Promise<Cart | null> {
  if (token === undefined || token === null || token === "") return { items: [] };
  if (typeof token !== "string") return null;
  const raw = await openJson(secret, token);
  return raw === null ? null : normalizeCart(raw);
}

async function cartView(c: Ctx, s: Scope, cart: Cart) {
  const [priced, setup, memberFreeOver] = await Promise.all([priceCart(s.sf, s.shop, cart), paymentSetup(s.sf, s.shop, c.get("adapters").config), memberFreeOverForCart(c, s.shop, s.member)]);
  const token = await sealCart(s.secret, { ...priced.cart, ...(cart.coupons ? { coupons: cart.coupons } : {}) });
  // 送料無料までの目安（0171: 会員トークンなら会員の条件の金額も。表示だけ、送料は quote で決まる）
  const shipping = shippingSummary(s.shop, memberFreeOver, freeBasesOf(priced));
  // 購入手続きに進める行（店頭のみの行を外す、0149）で、在庫不足と「進めるか」を決める（同梱テーマのカート・startCheckout と同じ）
  const buyable = checkoutPart(priced).priced;
  const short = buyable.lines.some((l) => l.short);
  // 送料は配送先が決まるまで分からないので 0 で判定する（送料無料のクーポンは quote で額が決まる）。
  // 会員（Bearer トークン）なら会員限定のクーポンと、会員 ID での 1 人あたりの回数も判定する
  // 店頭のみの行（0149）は購入手続きに進まないので、値引きの判定に入れない
  const discount = s.coupons ? await discountCart({ sf: s.sf, shop: s.shop, coupons: s.coupons, member: s.member }, buyable, cart.coupons, 0, null) : null;
  return {
    cart: token,
    items: priced.lines.map((l) => ({
      sku_id: l.sku.id,
      sku_code: l.sku.code,
      sku_name: l.sku.name ?? null,
      product_id: l.product.id,
      product_slug: l.product.slug,
      product_name: l.product.name,
      unit_price_jpy: l.sku.price_jpy,
      qty: l.qty,
      line_total_jpy: l.sku.price_jpy * l.qty,
      in_stock: l.sku.available > 0,
      short: l.short,
      /** 店頭のみの商品（0149）。購入手続きには進めない（subtotal_jpy に入れない、quote でも外す）。お店で試着で申し込む */
      store_only: l.storeOnly === true,
    })),
    /** 非公開になった・削除された SKU（返したトークンからは外してある） */
    removed: priced.dropped,
    count: priced.lines.reduce((n, l) => n + l.qty, 0),
    subtotal_jpy: priced.subtotal,
    /** クーポン（同梱モジュール coupons が OFF なら null）。discount_jpy は商品の値引き（送料無料は quote で反映） */
    coupons: discount
      ? {
          applied: discount.applied.map((a) => ({ code: a.code, name: a.name, kind: a.kind, amount_jpy: a.amount_jpy })),
          rejected: discount.rejected.map((r) => couponNotice(buyerRejected(r))),
          discount_jpy: discount.itemDiscount,
          subtotal_after_discount_jpy: priced.subtotal - discount.itemDiscount,
        }
      : null,
    tax_rate: shipping.taxRate,
    tax_included: true,
    shipping: {
      summary: shipping.summary,
      free_over_jpy: shipping.freeOver,
      // 見る人の送料無料の金額（0171: 会員トークンの会員が当てはまる会員の条件の金額がショップ全体より低ければそれ）と、あといくら
      viewer_free_over_jpy: shipping.viewerFreeOver,
      member_free_applies: shipping.viewerFreeMember,
      // 0183: セール商品を含まない決まりは、セール商品を除いた合計で数える
      remaining_for_free_jpy: shipping.progress ? shipping.progress.left : shipping.viewerFreeOver === null ? null : Math.max(0, shipping.viewerFreeOver - priced.subtotal),
      free_over_excludes_sale: shipping.freeOverExcludesSale,
      by_prefecture: shipping.table,
      // 会員の条件ごとの送料無料（0171）。運営者が名前を付けた決まりだけ。当てはまるかは quote の confirmation.shipping_free_reason
      member_free: shipping.memberFree.map((m) => ({ label: m.label, free_over_jpy: m.freeOver, exclude_sale: m.excludeSale })),
      // 離島などの地域（2026-12-05）: 名前と追加料金（null = お届けできない）。どの郵便番号かは quote で決まる（400 invalid_address の undeliverable）
      remote_areas: shipping.remote.map((a) => ({ label: a.label, surcharge_jpy: a.surcharge })),
    },
    payments: setup.options,
    /** 配送日時の選択肢（同梱モジュール delivery_time が OFF なら null）。チェックアウトの配送先の delivery_date / delivery_slot に value を渡す */
    delivery: deliveryOptions(s.shop.settings),
    can_checkout: buyable.lines.length > 0 && !short && anyProvider(setup.options),
    /** 会員として判定したか（Authorization: Bearer が有効なら会員 ID） */
    member: s.member ? { id: s.member.id } : null,
    /** 同梱テーマのレジ（配送先 → 最終確認 → 決済）で続けるときの URL */
    checkout_url: `${shopHome(s.base, s.shop)}/cart/load?cart=${encodeURIComponent(token)}`,
    limits: { max_lines: CART_MAX_LINES, max_qty: CART_MAX_QTY, max_coupons: CART_MAX_COUPONS },
  };
}

commerceApi.get("/shops/:shop/cart", async (c: Ctx) => {
  const s = await scope(c);
  if (s instanceof Response) return s;
  const cart = await openCartToken(s.secret, c.req.query("cart"));
  if (!cart) return c.json({ error: "invalid_cart" }, 400);
  return c.json(await cartView(c, s, cart));
});

commerceApi.post("/shops/:shop/cart", async (c: Ctx) => {
  const s = await scope(c);
  if (s instanceof Response) return s;
  const body = await jsonBody(c);
  if (!body) return c.json({ error: "invalid_request" }, 400);
  let cart = await openCartToken(s.secret, body.cart);
  if (!cart) return c.json({ error: "invalid_cart" }, 400);
  const op = body.op;
  const skuId = typeof body.sku_id === "string" ? body.sku_id.trim() : "";
  const qty = body.qty === undefined ? (op === "add" ? 1 : NaN) : Number(body.qty);
  if (op === "clear") {
    cart = { items: [] };
  } else if (op === "coupon_add" || op === "coupon_remove") {
    if (!s.coupons) return c.json({ error: "coupons_disabled" }, 409);
    const code = normalizeCode(body.code);
    if (!code) return c.json({ error: "invalid_request", field: "code" }, 400);
    cart = op === "coupon_add" ? addCoupon(cart, code) : removeCoupon(cart, code);
  } else if (op === "add" || op === "set" || op === "remove") {
    if (!skuId) return c.json({ error: "invalid_request", field: "sku_id" }, 400);
    if (op !== "remove" && (!Number.isInteger(qty) || qty < (op === "add" ? 1 : 0))) return c.json({ error: "invalid_request", field: "qty" }, 400);
    if (op !== "remove") {
      // 公開中の SKU だけ受け付ける
      const found = await s.sf.skusForCart(s.shop, [skuId]);
      if (!found.has(skuId) && !(op === "set" && qty === 0)) return c.json({ error: "sku_not_available", sku_id: skuId }, 404);
      // カートに入れられない商品（src/products/sale.ts）: 会員限定（0098。会員トークンの会員なら DB が判定、ゲストは条件のある商品は買えない）は
      // members_only、発売日の前（0148）は coming_soon、お店で試着が OFF のショップの店頭のみ（0149）は store_only
      const hit = found.get(skuId);
      if (hit && !hit.cartable && !(op === "set" && qty === 0)) return c.json({ error: hit.purchase_block ?? "members_only", sku_id: skuId }, 403);
    }
    cart = op === "add" ? addItem(cart, skuId, qty) : setQty(cart, skuId, op === "remove" ? 0 : qty);
  } else {
    return c.json({ error: "invalid_request", field: "op" }, 400);
  }
  return c.json(await cartView(c, s, cart));
});

/** カート + 配送先 → 最終確認の内容（confirmation）と quote。連携側は confirmation を申込みボタンの直前に全部表示する */
commerceApi.post("/shops/:shop/checkout/quote", async (c: Ctx) => {
  const s = await scope(c);
  if (s instanceof Response) return s;
  const body = await jsonBody(c);
  if (!body) return c.json({ error: "invalid_request" }, 400);
  const cart = await openCartToken(s.secret, body.cart);
  if (!cart) return c.json({ error: "invalid_cart" }, 400);
  // KOMOJU は種類つき（komoju:konbini、0170 の支払い方法の手数料）でも受ける。種類を並べるショップは種類が要る
  const choice = parsePaymentChoice(body.provider ?? "stripe");
  if (!choice) return c.json({ error: "invalid_request", field: "provider" }, 400);
  const provider = choice.provider;
  const setup = await paymentSetup(s.sf, s.shop, c.get("adapters").config);
  if (!providerAvailable(setup, provider)) return c.json({ error: "payment_unavailable", payments: setup.options }, 409);
  if (!choiceAvailable(setup, choice)) return c.json({ error: "payment_method", payments: setup.options }, 409);
  // 注文は会員だけのショップ（0165）: 会員トークンが無ければ断る（連携側はログイン・会員登録に回す）
  if (checkoutMembersOnly(s.shop.settings) && !s.member) return c.json({ error: "member_required" }, 403);
  const address = body.address && typeof body.address === "object" ? (body.address as Record<string, unknown>) : {};
  const r = await createQuote(quoteContext(s, setup), cart, provider, address, choice.method);
  if (!r.ok) {
    // undeliverable: 郵便番号がお届けしない地域（離島など、運営者の設定の名前。2026-12-05）
    if (r.error === "invalid_address") return c.json({ error: "invalid_address", fields: r.invalid, ...(r.undeliverable ? { undeliverable: r.undeliverable } : {}) }, 400);
    // minimum_amount: 値引き後の支払い額が決済の最低額（50 円）未満
    // cod_unavailable: 代金引換を選べない（reason: fee = 手数料の段に当たらない / max_total = 上限を超える / members_only = 会員だけ。0157）
    if (r.error === "cod_unavailable") return c.json({ error: r.error, reason: r.cod ?? "module" }, 409);
    // payment_method: KOMOJU の種類が使えない（手数料の段に当たらない・並べていない種類。0170）
    if (r.error === "payment_method") return c.json({ error: r.error, payments: setup.options }, 409);
    return c.json({ error: r.error }, 409);
  }
  // excluded: 購入手続きから外した店頭のみの商品の SKU（0149。カートのトークンには残っている）
  return c.json({ quote: r.token, expires_at: new Date(r.quote.expiresAt * 1000).toISOString(), confirmation: r.confirmation, excluded: (r.excluded ?? []).map((l) => l.sku.id) });
});

/** quote（購入者が確認した内容）で注文を確定し、決済ページの URL を返す。内容が変わっていれば 409 で出し直す */
commerceApi.post("/shops/:shop/checkout", async (c: Ctx) => {
  const s = await scope(c);
  if (s instanceof Response) return s;
  const body = await jsonBody(c);
  if (!body) return c.json({ error: "invalid_request" }, 400);
  const quote = await openQuote(s.secret, typeof body.quote === "string" ? body.quote : undefined, s.shop.id);
  if (!quote) return c.json({ error: "invalid_quote" }, 400);
  const setup = await paymentSetup(s.sf, s.shop, c.get("adapters").config);
  if (!providerAvailable(setup, quote.provider)) return c.json({ error: "payment_unavailable", payments: setup.options }, 409);
  const check = await recheckQuote(quoteContext(s, setup), quote);
  if (!check.ok) {
    if (check.error === "changed" && check.fresh.ok) return c.json({ error: "changed", quote: check.fresh.token, expires_at: new Date(check.fresh.quote.expiresAt * 1000).toISOString(), confirmation: check.fresh.confirmation }, 409);
    if (check.error === "changed" && !check.fresh.ok && check.fresh.error === "payment_method") return c.json({ error: "payment_method", payments: setup.options }, 409);
    // 確認のあとで運営者がお届けしない地域にした（2026-12-05）: quote と同じ 400
    if (check.error === "changed" && !check.fresh.ok && check.fresh.error === "invalid_address") return c.json({ error: "invalid_address", fields: check.fresh.invalid, ...(check.fresh.undeliverable ? { undeliverable: check.fresh.undeliverable } : {}) }, 400);
    return c.json({ error: check.error === "store_only" ? "store_only" : "stock" }, 409);
  }
  const deps = placeOrderDeps(c, setup);
  if (!deps) return c.json({ error: "not_configured" }, 503);
  const allowed = returnOrigins(s.shop.settings);
  const shopUrl = shopHome(s.base, s.shop);
  // 照会トークン（0035）: 戻り先の画面が「確定したか・注文番号」を引ける。success_url にも付ける（連携側はクエリから拾える）
  const statusToken = quote.id ? await sealStatusToken(s.secret, s.shop.id, quote.id) : null;
  const successUrl = safeReturnUrl(body.success_url, allowed, `${shopUrl}/checkout/done`);
  const placed = await placeOrder(deps, {
    shop: s.shop,
    quote,
    lines: check.lines,
    subtotal: check.subtotal,
    discount: check.discount,
    successUrl: statusToken ? withQueryParam(successUrl, successUrl.startsWith(`${shopUrl}/checkout/done`) ? "s" : STATUS_QUERY_PARAM, statusToken) : successUrl,
    cancelUrl: safeReturnUrl(body.cancel_url, allowed, `${shopUrl}/cart`),
    // Amazon Pay は Banto の中継ページ（ショップのドメイン）を通ってから Amazon Pay の画面へ移る
    shopUrl,
    // 会員の注文として紐づける（会員は自分の注文を /members/me や会員ページで読める）
    ...(s.member ? { customerId: s.member.id, customerEpoch: s.member.epoch } : {}),
    limits: await reserveLimits(s.secret, quote, await clientIpFor(c, s.shop), s.member ? { id: s.member.id } : null),
    // GA4 の購入をサーバーから送るショップ（0193）: 連携サイトが読んだ GA4 の client_id（body.analytics）を予約に残す
    ...(ga4MpOn(s.shop.settings) ? { analytics: gaClientFrom(body.analytics) } : {}),
  });
  if (!placed.ok) {
    if (placed.error === "stock") return c.json({ error: "stock" }, 409);
    // 0029: 同じ quote は 1 回だけ（quote を取り直す）/ 同じ人・同じ IP の未確定の予約が上限（決済を済ませるか期限切れを待つ）
    if (placed.error === "quote_used") return c.json({ error: "invalid_quote" }, 400);
    if (placed.error === "limit") return c.json({ error: "too_many_reservations" }, 429);
    // coupon: 確定の瞬間にクーポンの枠が無くなった・回数の上限に達した。quote を作り直して見せ直す
    if (placed.error === "coupon") return c.json({ error: "coupon_unavailable" }, 409);
    // 会員のトークンが古い（全端末からログアウトした後）。連携側はログインし直す
    if (placed.error === "member") return c.json({ error: "invalid_member_token" }, 401);
    if (placed.error === "member_required") return c.json({ error: "member_required" }, 403);
    // 0099: 会員価格が最終確認のあとで変わった（決まりやランクが変わった）。quote を作り直して見せ直す
    if (placed.error === "price") return c.json({ error: "price_changed" }, 409);
    return c.json({ error: "payment_failed" }, 502);
  }
  const status = statusToken ? { status_token: statusToken, status_url: `${s.base}/api/shops/${s.shop.slug}/checkout/status?token=${encodeURIComponent(statusToken)}` } : {};
  // 0 円の注文は決済なしでこの時点で確定している。payment_url は完了画面（success_url）
  if (placed.free) return c.json({ payment_url: withQueryParam(placed.url, "free", "1"), free: true, order_id: placed.free.orderId, ...status });
  // 代金引換（0157）は受付（未入金）としてこの時点で確定している。payment_url は完了画面（success_url）
  if (placed.cod) return c.json({ payment_url: placed.url, cod: true, order_id: placed.cod.orderId, ...status });
  return c.json({ payment_url: placed.url, ...status });
});

/**
 * 戻り先の画面のための注文の状態（0035）。照会トークン（POST /checkout の status_token、success_url の banto_status）で引く。
 * 返すのは状態と注文番号・合計だけ（個人情報は注文照会 lookup_order で）。応答はキャッシュしない
 */
commerceApi.get("/shops/:shop/checkout/status", async (c: Ctx) => {
  const s = await scope(c);
  if (s instanceof Response) return s;
  const st = await openStatusToken(s.secret, c.req.query("token"), s.shop.id);
  if (!st) return c.json({ error: "invalid_token" }, 400);
  const db = privilegedFor(c);
  if (!db) return c.json({ error: "not_configured" }, 503);
  const r = await db.checkoutStatus(s.shop.id, st.quoteId);
  return c.json(r, 200, { "cache-control": "no-store" });
});

/**
 * お支払いに戻る・取りやめる（0180、KOMOJU。判定は src/commerce/payment-resume.ts）。
 * { token（照会トークン）| reservation_id（会員トークンの会員の予約）, action: pay | cancel }。
 * pay は { result: "redirect", url }（KOMOJU の決済ページ。作り直したときの戻り先は Banto の完了画面）か { result: awaiting | paid | confirmed | released | unavailable }、
 * cancel は { result: cancelled | paid | confirmed | released | failed }
 */
commerceApi.post("/shops/:shop/checkout/payment", async (c: Ctx) => {
  const s = await scope(c);
  if (s instanceof Response) return s;
  const b = await jsonBody(c);
  if (!b || (b["action"] !== "pay" && b["action"] !== "cancel")) return c.json({ error: "invalid_request" }, 400);
  const deps = await resumeDepsFor(c);
  if (!deps) return c.json({ error: "not_available" }, 409);
  const token = typeof b["token"] === "string" ? await openStatusToken(s.secret, b["token"], s.shop.id) : null;
  const rid = typeof b["reservation_id"] === "string" && /^[0-9A-Za-z-]{1,64}$/.test(b["reservation_id"]) ? b["reservation_id"] : null;
  if (!token && !(rid && s.member)) return c.json({ error: token === null && typeof b["token"] === "string" ? "invalid_token" : "member_token_required" }, 400);
  const r = await deps.privileged.reservationPaymentGet(s.shop.id, token ? { quoteId: token.quoteId } : { reservationId: rid!, customerId: s.member!.id, epoch: s.member!.epoch }).catch(() => null);
  if (!r) return c.json({ error: "not_found" }, 404);
  try {
    if (b["action"] === "cancel") {
      const out = await abandonPayment(deps, s.shop.id, r);
      return c.json({ result: out === "released" ? "cancelled" : out }, 200, { "cache-control": "no-store" });
    }
    const fresh = r.quote_id ? await sealStatusToken(s.secret, s.shop.id, r.quote_id) : null;
    const done = `${shopHome(s.base, s.shop)}/checkout/done`;
    const out = await resumePayment(deps, s.shop.id, r, fresh ? withQueryParam(done, "s", fresh) : done);
    return c.json(out.kind === "redirect" ? { result: "redirect", url: out.url } : { result: out.kind }, 200, { "cache-control": "no-store" });
  } catch (e) {
    console.error("[banto] api checkout/payment:", e instanceof Error ? e.message : e);
    return c.json({ result: "failed" }, 502);
  }
});

function quoteContext(s: Scope, setup: PaymentSetup): QuoteContext {
  return { sf: s.sf, shop: s.shop, secret: s.secret, baseUrl: s.base, coupons: s.coupons, member: s.member, consent: s.consent, komojuTypes: komojuTypesOf(setup), ...(s.memberFreeOver ? { memberFreeOver: s.memberFreeOver } : {}) };
}
