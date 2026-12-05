import { afterEach, describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { FakeStripe } from "./fake-stripe";
import { ADDRESS, BASE, Browser, appWith, memberMail, quoteFrom } from "./helpers";
import { parseRemoteCodes, parseShippingSettings, postalDigits, remoteAreaFor, REMOTE_AREAS_MAX, REMOTE_CODES_MAX } from "../src/commerce/shipping";

const disposers: (() => void)[] = [];
afterEach(() => {
  while (disposers.length) disposers.pop()!();
});

const AREAS = [
  { label: "離島", codes: ["9071", "1000301"], surcharge_jpy: 1500 },
  { label: "小笠原", codes: ["10021"], surcharge_jpy: null },
];

describe("離島の郵便番号（shipping.ts）", () => {
  it("郵便番号は数字だけに（全角・ハイフン）。貼った一覧は 3〜7 桁だけ・重ねない", () => {
    expect(postalDigits("１００−０３０１")).toBe("1000301");
    expect(postalDigits("100-0301")).toBe("1000301");
    expect(parseRemoteCodes("907-1\n100-0301, 100-0301、12\n12345678 abc")).toEqual(["9071", "1000301"]);
    expect(parseRemoteCodes(["9071", 12, "907"])).toEqual(["9071", "907"]);
  });

  it("読み方: 名前と郵便番号のある地域だけ、5 つまで・合わせて 3,000 件まで。お届けしないは null をはっきり書いたときだけ（形の違う料金の地域は読まない）", () => {
    const cfg = parseShippingSettings({
      remote_areas: [
        { label: "", codes: ["9071"], surcharge_jpy: 100 },
        { label: "A", codes: [], surcharge_jpy: 100 },
        { label: "B", codes: ["9071"], surcharge_jpy: "x" },
        { label: "B2", codes: ["9071"], surcharge_jpy: 1.5 },
        { label: "B3", codes: ["9071"] },
        { label: "D", codes: ["9071"], surcharge_jpy: null },
        ...Array.from({ length: 6 }, (_, i) => ({ label: `C${i}`, codes: ["123"], surcharge_jpy: 10 })),
      ],
    });
    expect(cfg.remote_areas.length).toBe(REMOTE_AREAS_MAX); // 読めない行は数えない
    expect(cfg.remote_areas[0]).toEqual({ label: "D", codes: ["9071"], surcharge_jpy: null });
    expect(cfg.remote_areas.map((a) => a.label)).not.toContain("B");
    const many = parseShippingSettings({ remote_areas: [{ label: "多い", codes: Array.from({ length: REMOTE_CODES_MAX + 10 }, (_, i) => String(1000000 + i)), surcharge_jpy: 1 }] });
    expect(many.remote_areas.reduce((n, a) => n + a.codes.length, 0)).toBeLessThanOrEqual(REMOTE_CODES_MAX);
    expect(parseShippingSettings({}).remote_areas).toEqual([]);
  });

  it("当てはめ: 7 桁の郵便番号だけ。いちばん長く一致した地域、同じ長さは先の地域", () => {
    const cfg = parseShippingSettings({ remote_areas: [{ label: "広い", codes: ["100"], surcharge_jpy: 300 }, ...AREAS, { label: "あと", codes: ["9071"], surcharge_jpy: 9 }] });
    expect(remoteAreaFor(cfg, "907-1234")?.label).toBe("離島");
    expect(remoteAreaFor(cfg, "100-0301")?.label).toBe("離島");
    expect(remoteAreaFor(cfg, "100-2101")?.label).toBe("小笠原");
    expect(remoteAreaFor(cfg, "100-0001")?.label).toBe("広い");
    expect(remoteAreaFor(cfg, "907")).toBeNull();
    expect(remoteAreaFor(cfg, "530-0001")).toBeNull();
  });
});

function setup(shipping: Record<string, unknown> = {}, modules: Record<string, boolean> = {}) {
  const sb = new FakeSupabase();
  const stripe = new FakeStripe();
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, {
    slug: "my-shop", name: "S", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c", stripe_account_id: "acct_connected",
    settings: { headless: { return_origins: ["https://wp.example.com"] }, modules, shipping: { mode: "flat", flat_fee_jpy: 800, free_over_jpy: 5000, by_prefecture: {}, remote_areas: AREAS, ...shipping } },
  });
  const tee = sb.addProduct(shop.id, { slug: "tee", name: "Tシャツ", published: true });
  const teeM = sb.addSku(shop.id, tee.id, { code: "TEE-M", name: "M", price_jpy: 2000, available: 50 });
  const mail = memberMail(sb, shop.id);
  disposers.push(mail.dispose);
  const app = appWith(sb, { RESEND_API_KEY: "re_test" }, undefined, stripe);
  return { sb, stripe, shop, teeM, app };
}

const OKINAWA = { ...ADDRESS, postal_code: "907-1234", state: "沖縄県", city: "竹富町", line1: "1-1" };
const OGASAWARA = { ...ADDRESS, postal_code: "100-2101", city: "小笠原村" };

describe("離島の送料（お店の画面）", () => {
  it("当てはまる住所は送料に追加料金。確認画面に内訳、予約の送料にも入る", async () => {
    const { app, teeM, sb } = setup();
    const b = new Browser(app, BASE);
    await b.post("/my-shop/cart/add", { sku_id: teeM.id, qty: "1" });
    const html = await (await b.post("/my-shop/checkout/stripe", OKINAWA)).text();
    expect(html).toContain("離島の追加料金 ¥1,500 を含みます");
    expect(html).toContain("¥2,300");
    expect((await b.post("/my-shop/checkout/stripe", { quote: quoteFrom(html) })).status).toBe(303);
    expect(sb.tables.reservations[0]!["shipping_jpy"]).toBe(2300);
    // 当てはまらない住所は今までどおり
    const plain = await (await b.post("/my-shop/checkout/stripe", ADDRESS)).text();
    expect(plain).not.toContain("追加料金");
  });

  it("送料無料（ショップ全体の金額）でも追加料金はかかる", async () => {
    const { app, teeM } = setup();
    const b = new Browser(app, BASE);
    await b.post("/my-shop/cart/add", { sku_id: teeM.id, qty: "3" });
    const html = await (await b.post("/my-shop/checkout/stripe", OKINAWA)).text();
    expect(html).toContain("離島の追加料金 ¥1,500 を含みます");
    expect(html).toContain("¥7,500");
  });

  it("送料無料のクーポンは本来の送料だけを値引きし、追加料金は残る", async () => {
    const { app, teeM, sb, shop } = setup({}, { coupons: true });
    sb.tables.coupon_campaigns.push({ id: "camp-1", shop_id: shop.id, name: "送料無料", code: "SHIP", kind: "free_shipping", value: 0, starts_at: null, ends_at: null, usage_limit: null, per_customer_limit: null, combinable: true, audience: "public", conditions: {}, active: true, created_at: new Date().toISOString() });
    const b = new Browser(app, BASE);
    await b.post("/my-shop/cart/add", { sku_id: teeM.id, qty: "1" });
    await b.post("/my-shop/cart/coupon", { code: "SHIP" });
    const html = await (await b.post("/my-shop/checkout/stripe", OKINAWA)).text();
    expect(html).toContain("−¥800");
    expect(html).toContain("¥3,500"); // 2000 + 800 + 1500 - 800
  });

  it("お届けしない地域は配送先の画面に戻して知らせる（注文を受けない）", async () => {
    const { app, teeM, sb } = setup();
    const b = new Browser(app, BASE);
    await b.post("/my-shop/cart/add", { sku_id: teeM.id, qty: "1" });
    const res = await b.post("/my-shop/checkout/stripe", OGASAWARA);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("この郵便番号（小笠原）にはお届けできません");
    expect(sb.tables.reservations.length).toBe(0);
  });

  it("地域を決めているショップでは 7 桁でない郵便番号を受けない（決めていなければ今までどおり）", async () => {
    const { app, teeM } = setup();
    const b = new Browser(app, BASE);
    await b.post("/my-shop/cart/add", { sku_id: teeM.id, qty: "1" });
    for (const postal_code of ["907-00011", "907", "9070001-1"]) {
      const res = await b.post("/my-shop/checkout/stripe", { ...OKINAWA, postal_code });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("入力内容を確認してください");
    }
    const plain = setup({ remote_areas: [] });
    const p = new Browser(plain.app, BASE);
    await p.post("/my-shop/cart/add", { sku_id: plain.teeM.id, qty: "1" });
    expect((await p.post("/my-shop/checkout/stripe", { ...ADDRESS, postal_code: "100" })).status).toBe(200);
  });

  it("確認のあとでお届けしない地域にしたら、確定の前の引き直しで配送先の画面に戻す", async () => {
    const { app, teeM, sb, shop } = setup();
    const b = new Browser(app, BASE);
    await b.post("/my-shop/cart/add", { sku_id: teeM.id, qty: "1" });
    const html = await (await b.post("/my-shop/checkout/stripe", OKINAWA)).text();
    const row = sb.tables.shops.find((x) => x["id"] === shop.id)!;
    const settings = row["settings"] as Record<string, Record<string, unknown>>;
    row["settings"] = { ...settings, shipping: { ...settings["shipping"], remote_areas: [{ label: "離島", codes: ["9071"], surcharge_jpy: null }] } };
    // ショップ行は覚えているので、覚えていない Worker（新しい isolate）で確定する
    const fresh = new Browser(appWith(sb, { RESEND_API_KEY: "re_test" }, undefined, new FakeStripe()), BASE);
    fresh.cookies = b.cookies;
    const res = await fresh.post("/my-shop/checkout/stripe", { quote: quoteFrom(html) });
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).toContain("この郵便番号（離島）にはお届けできません");
    expect(page).toContain("907-1234");
    expect(sb.tables.reservations.length).toBe(0);
  });

  it("送料の案内に地域の名前と追加料金（郵便番号の一覧は出さない）", async () => {
    const { app } = setup();
    const html = await (await app.request(`${BASE}/my-shop/shipping`)).text();
    expect(html).toContain("離島へのお届けは、送料に ¥1,500 を加算します");
    expect(html).toContain("小笠原へはお届けできません");
    expect(html).not.toContain("1000301");
  });
});

describe("離島の送料（ヘッドレス）", () => {
  const post = (app: ReturnType<typeof appWith>, path: string, body: unknown) => app.request(`${BASE}${path}`, { method: "POST", headers: { origin: "https://wp.example.com", "content-type": "application/json" }, body: JSON.stringify(body) });

  it("カートに地域、quote に shipping_remote、お届けしない地域は 400 の undeliverable", async () => {
    const { app, teeM } = setup();
    const cart = (await (await post(app, "/api/shops/my-shop/cart", { op: "add", sku_id: teeM.id, qty: 1 })).json()) as { cart: string; shipping: { remote_areas: unknown } };
    expect(cart.shipping.remote_areas).toEqual([{ label: "離島", surcharge_jpy: 1500 }, { label: "小笠原", surcharge_jpy: null }]);
    const q = (await (await post(app, "/api/shops/my-shop/checkout/quote", { cart: cart.cart, provider: "stripe", address: OKINAWA })).json()) as { confirmation: Record<string, unknown> };
    expect(q.confirmation).toMatchObject({ shipping_jpy: 2300, shipping_remote: { label: "離島", surcharge_jpy: 1500 } });
    const plain = (await (await post(app, "/api/shops/my-shop/checkout/quote", { cart: cart.cart, provider: "stripe", address: ADDRESS })).json()) as { confirmation: Record<string, unknown> };
    expect(plain.confirmation["shipping_remote"]).toBeNull();
    const bad = await post(app, "/api/shops/my-shop/checkout/quote", { cart: cart.cart, provider: "stripe", address: { ...OKINAWA, postal_code: "907-00011" } });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "invalid_address", fields: ["postal_code"] });
    const ng = await post(app, "/api/shops/my-shop/checkout/quote", { cart: cart.cart, provider: "stripe", address: OGASAWARA });
    expect(ng.status).toBe(400);
    expect(await ng.json()).toEqual({ error: "invalid_address", fields: ["postal_code"], undeliverable: "小笠原" });
  });
});

describe("離島の送料（管理画面）", () => {
  it("地域を保存する: 名前と郵便番号のある行だけ、「お届けしない」は null、郵便番号は数字にそろえる。画面に戻る", async () => {
    const { app, shop, sb } = setup({ remote_areas: [] });
    const b = await Browser.loggedIn(app, "owner@example.com", "password-123");
    await b.post(`/admin/shops/${shop.id}/shipping`, {
      mode: "flat", flat_fee_jpy: "800", free_over_jpy: "", tax_rate: "10",
      remote_label_0: "離島", remote_fee_0: "1200", remote_codes_0: "907-1\n100-0301",
      remote_label_1: "小笠原", remote_fee_1: "", remote_none_1: "on", remote_codes_1: "10021",
      remote_label_2: "名前だけ", remote_codes_2: "",
    });
    const ship = (sb.tables.shops.find((x) => x["id"] === shop.id)!["settings"] as Record<string, Record<string, unknown>>)["shipping"]!;
    expect(ship["remote_areas"]).toEqual([
      { label: "離島", codes: ["9071", "1000301"], surcharge_jpy: 1200 },
      { label: "小笠原", codes: ["10021"], surcharge_jpy: null },
    ]);
    const page = await (await b.get(`/admin/shops/${shop.id}/settings/shipping`)).text();
    expect(page).toContain("1000301");
    expect(page).toContain("この地域にはお届けしない");
    // 名前の無い行・郵便番号の無い行は保存せず知らせる
    const partial = await b.post(`/admin/shops/${shop.id}/shipping`, { mode: "flat", flat_fee_jpy: "800", free_over_jpy: "", tax_rate: "10", remote_label_0: "離島", remote_fee_0: "1200", remote_codes_0: "9071", remote_codes_1: "10021" });
    expect(partial.headers.get("location")).toContain("flash=shipping_remote_partial");
    expect(await (await b.get(partial.headers.get("location")!)).text()).toContain("保存していません");
    // 欄を空にすると消える
    await b.post(`/admin/shops/${shop.id}/shipping`, { mode: "flat", flat_fee_jpy: "800", free_over_jpy: "", tax_rate: "10" });
    expect((sb.tables.shops.find((x) => x["id"] === shop.id)!["settings"] as Record<string, Record<string, unknown>>)["shipping"]!["remote_areas"]).toBeUndefined();
  });
});
