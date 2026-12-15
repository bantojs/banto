import { describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { FakeStripe } from "./fake-stripe";
import { ADDRESS, BASE, Browser, WEBHOOK_SECRET, appWith, quoteFrom } from "./helpers";
import { ga4Params, ga4Tags } from "../src/modules/ga4/ga4";

/** 同梱モジュール ga4 の EC のイベント（docs/ga4.md） */
function setup() {
  const sb = new FakeSupabase();
  const stripe = new FakeStripe();
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "マイショップ", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c", stripe_account_id: "acct_connected", settings: { shipping: { mode: "flat", flat_fee_jpy: 500 }, contact_email: "shop@example.com", modules: { ga4: true }, analytics: { ga4_id: "G-TEST1234" } } });
  const cat = sb.addCategory(shop.id, { slug: "tops", name: "トップス" });
  const tee = sb.addProduct(shop.id, { slug: "tee", name: "Tシャツ", published: true, brand: "ACME", category_id: cat.id });
  const m = sb.addSku(shop.id, tee.id, { code: "TEE-M", name: "M", price_jpy: 3000, available: 10 });
  const l = sb.addSku(shop.id, tee.id, { code: "TEE-L", name: "L", price_jpy: 3000, available: 10 });
  const app = appWith(sb, {}, undefined, stripe);
  return { sb, stripe, app, b: new Browser(app), m, l };
}

/** HTML の中の gtag("event", name, {...}) の引数 */
function events(html: string, name: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const re = new RegExp(`gtag\\("event","${name}",(\\{.*?\\})\\);`, "g");
  for (const m of html.matchAll(re)) out.push(JSON.parse(m[1]!) as Record<string, unknown>);
  return out;
}

describe("ga4Params（src/modules/ga4/ga4.ts）", () => {
  it("price は値引きの後・discount は 1 個あたり・value は明細の合計（送料・税は別）", () => {
    const p = ga4Params({ type: "purchase", value_jpy: 6300, order_number: 1001, shipping_jpy: 500, fee_jpy: 300, tax_jpy: 527, coupon: "A", items: [{ sku: "X", name: "x", price: 3000, quantity: 2, discount: 250 }] });
    expect(p).toEqual({ currency: "JPY", value: 5500, transaction_id: "1001", shipping: 800, tax: 527, coupon: "A", items: [{ item_id: "X", item_name: "x", price: 2750, discount: 250, quantity: 2 }] });
    // 一覧は currency・value を付けず、位置（index）と一覧の名前
    expect(ga4Params({ type: "list_view", value_jpy: 0, list: { id: "all", name: "all" }, items: [{ sku: "", name: "a", price: 1 }] })).toEqual({ item_list_id: "all", item_list_name: "all", items: [{ item_name: "a", price: 1, index: 0 }] });
  });
});

describe("GA4 に渡す URL（0195）", () => {
  it("Banto が URL に載せる券（s・t・c・token・preview_token・cart など）を page_location・page_referrer から外し、utm などは残す", () => {
    const inline = ga4Tags("G-TEST1234", []).find((t) => t.kind === "inline-script");
    const code = inline && "code" in inline ? inline.code : "";
    expect(code).toContain("page_location:bantoScrub(location.href)");
    expect(code).toContain("page_referrer:document.referrer?bantoScrub(document.referrer):undefined");
    const fn = /function bantoScrub\(h\)\{.*?return ""\}\}/.exec(code)?.[0];
    expect(fn).toBeTruthy();
    const scrub = new Function(`${fn!}; return bantoScrub;`)() as (h: string) => string;
    expect(scrub("https://shop.example/checkout/done?s=SECRET&utm_source=x")).toBe("https://shop.example/checkout/done?utm_source=x");
    expect(scrub("https://shop.example/inquiries/open?t=T1")).toBe("https://shop.example/inquiries/open");
    expect(scrub("https://shop.example/account/login?c=C&t=T&token=X&gclid=G")).toBe("https://shop.example/account/login?gclid=G");
    expect(scrub("https://shop.example/?preview_theme=V&preview_token=P&utm_source=x")).toBe("https://shop.example/?preview_theme=V&utm_source=x");
    expect(scrub("https://shop.example/a/cart/load?cart=K")).toBe("https://shop.example/a/cart/load");
    expect(scrub("")).toBe("");
  });
});

describe("お店の画面の EC のイベント", () => {
  it("一覧・商品（ブランド・カテゴリー）・カートから減らす・購入手続き・配送先・支払い方法・購入（明細つき）", async () => {
    const { sb, stripe, app, b, m, l } = setup();
    const list = events(await (await b.get("/my-shop/products")).text(), "view_item_list")[0]!;
    expect(list).toMatchObject({ item_list_id: "all", items: [{ item_name: "Tシャツ", item_brand: "ACME", item_category: "トップス", price: 3000, index: 0 }] });
    expect(events(await (await b.get("/my-shop/categories/tops")).text(), "view_item_list")[0]).toMatchObject({ item_list_id: "category:tops", item_list_name: "トップス" });
    expect(events(await (await b.get("/my-shop/products/tee")).text(), "view_item")[0]).toMatchObject({ items: [{ item_id: "TEE-M", item_brand: "ACME", item_category: "トップス" }, { item_id: "TEE-L" }] });

    await b.post("/my-shop/cart/add", { sku_id: m.id, qty: "2" });
    await b.post("/my-shop/cart/add", { sku_id: l.id, qty: "1" });
    // L を外す → カートの画面で remove_from_cart（1 回だけの URL の印）
    const upd = await b.post("/my-shop/cart/update", { sku_id: l.id, qty: "0" });
    expect(upd.headers.get("location")).toBe(`/my-shop/cart?removed=${l.id}:1`);
    expect(events(await (await b.get(upd.headers.get("location")!)).text(), "remove_from_cart")).toEqual([{ currency: "JPY", value: 3000, items: [{ item_id: "TEE-L", item_name: "Tシャツ", item_variant: "L", item_brand: "ACME", price: 3000, quantity: 1 }] }]);
    expect(events(await (await b.get("/my-shop/cart")).text(), "remove_from_cart")).toEqual([]);
    // 変えなければ印は付かない・おかしな印は無視する
    expect((await b.post("/my-shop/cart/update", { sku_id: m.id, qty: "2" })).headers.get("location")).toBe("/my-shop/cart");
    expect(events(await (await b.get("/my-shop/cart?removed=x%3Cy:1,zzz")).text(), "remove_from_cart")).toEqual([]);

    // 購入手続きを始めた = 配送先の画面
    const addr = await (await b.post("/my-shop/checkout", { provider: "stripe" })).text();
    expect(events(addr, "begin_checkout")).toEqual([{ currency: "JPY", value: 6000, items: [{ item_id: "TEE-M", item_name: "Tシャツ", item_variant: "M", item_brand: "ACME", price: 3000, quantity: 2 }] }]);
    // 最終確認画面: 配送先・支払い方法（begin_checkout は重ねない）
    const review = await (await b.post("/my-shop/checkout/stripe", ADDRESS)).text();
    expect(events(review, "begin_checkout")).toEqual([]);
    expect(events(review, "add_shipping_info")[0]).toMatchObject({ value: 6000 });
    expect(events(review, "add_payment_info")[0]).toMatchObject({ value: 6000, payment_type: "stripe" });
    await b.post("/my-shop/checkout/stripe", { quote: quoteFrom(review) });

    const [sessionId, session] = [...stripe.sessions.entries()][0]!;
    await stripe.deliver(app, BASE, stripe.event(sessionId, "checkout.session.completed"), WEBHOOK_SECRET);
    expect(sb.tables.orders).toHaveLength(1);
    const done = await (await b.get(session.params.get("success_url")!.slice(BASE.length))).text();
    const p = events(done, "purchase")[0]!;
    // value は明細の合計（送料 500 は shipping）。税は 10% の内税（6,500 円のうち 590 円）
    expect(p).toMatchObject({ currency: "JPY", value: 6000, transaction_id: String(sb.tables.orders[0]!["number"]), shipping: 500, tax: 590, items: [{ item_id: "TEE-M", item_name: "Tシャツ", item_variant: "M", item_brand: "ACME", item_category: "トップス", price: 3000, quantity: 2 }] });
  });
});
