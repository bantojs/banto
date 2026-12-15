import { afterEach, describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { FakeStripe } from "./fake-stripe";
import { ADDRESS, BASE, Browser, WEBHOOK_SECRET, appWith, externalHosts, memoryAdapters, quoteFrom } from "./helpers";
import { registerJobs } from "../src/jobs";
import { gaClientFrom, gaClientFromCookies, mpBody } from "../src/modules/ga4/mp";
import type { Ga4OrderFacts } from "../src/db/privileged";

/** GA4 の購入をサーバーから送る（Measurement Protocol、0193、docs/ga4.md「サーバーから送る」） */
afterEach(() => externalHosts.clear());

describe("GA4 の client_id（src/modules/ga4/mp.ts）", () => {
  it("_ga と _ga_<ID> の Cookie（GS1・GS2 の形）から読む・形の違う値は捨てる", () => {
    expect(gaClientFromCookies("a=1; _ga=GA1.1.123456789.1700000000; _ga_ABC123=GS1.1.1700000500.3.1.1700000600.0.0.0", "G-ABC123")).toEqual({ client_id: "123456789.1700000000", session_id: "1700000500" });
    expect(gaClientFromCookies("_ga=GA1.1.1.2; _ga_ABC123=GS2.1.s1700000999$o5$g1$t1700001000$j60$l0$h0", "G-ABC123")).toEqual({ client_id: "1.2", session_id: "1700000999" });
    expect(gaClientFromCookies("_ga=GA1.1.1.2", "G-ABC123")).toEqual({ client_id: "1.2" });
    expect(gaClientFromCookies("_ga=GA1.1.x.2", "G-ABC123")).toBeNull();
    expect(gaClientFromCookies(undefined, "G-ABC123")).toBeNull();
    expect(gaClientFrom({ client_id: "12.34", session_id: 99 })).toEqual({ client_id: "12.34", session_id: "99" });
    expect(gaClientFrom({ client_id: "<x>" })).toBeNull();
    expect(gaClientFrom("12.34")).toBeNull();
  });

  it("mpBody: purchase は明細・送料・税と時刻、refund は番号と金額。client_id が無ければ注文ごとに同じ仮の値", () => {
    const now = Date.parse("2026-12-03T00:00:00Z");
    const f: Ga4OrderFacts = { number: 1001, status: "paid", created_at: "2026-12-02T23:00:00Z", total_jpy: 3500, shipping_jpy: 500, fee_jpy: 0, discount_jpy: 0, coupons: [], shipping_tax_rate: 10, tax_rounding: null,
      measurement_id: "G-ABC123", enabled: true, mp_since: null, ga: { client_id: "1.2", session_id: "3" }, items: [{ sku: "S", name: "n", variant: null, brand: null, category: null, price: 3000, qty: 1, discount_jpy: 0, tax_rate: 10 }] };
    const p = mpBody("purchase", "0a0b0c0d-0000-0000-0000-000000000000", f, now);
    expect(p).toMatchObject({ client_id: "1.2", timestamp_micros: Date.parse(f.created_at) * 1000, events: [{ name: "purchase", params: { currency: "JPY", value: 3000, transaction_id: "1001", shipping: 500, session_id: "3", items: [{ item_id: "S", price: 3000, quantity: 1 }] } }] });
    expect(mpBody("refund", "0a0b0c0d-0000-0000-0000-000000000000", f, now)["events"]).toEqual([{ name: "refund", params: { currency: "JPY", transaction_id: "1001", value: 3000, session_id: "3", engagement_time_msec: 1 } }]);
    // 72 時間より前の注文は時刻を付けない（GA4 が受け付けない）
    expect(mpBody("purchase", "x", f, now + 80 * 3600_000)["timestamp_micros"]).toBeUndefined();
    const a = mpBody("refund", "0a0b0c0d-0000", { ...f, ga: null }, now)["client_id"];
    expect(a).toMatch(/^[0-9]+\.[0-9]+$/);
    expect(mpBody("purchase", "0a0b0c0d-0000", { ...f, ga: null }, now)["client_id"]).toBe(a);
  });
});

function setup() {
  const sb = new FakeSupabase();
  const stripe = new FakeStripe();
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "マイショップ", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c", stripe_account_id: "acct_connected", settings: { shipping: { mode: "flat", flat_fee_jpy: 500 }, contact_email: "shop@example.com", modules: { ga4: true }, analytics: { ga4_id: "G-ABC123" } } });
  const tee = sb.addProduct(shop.id, { slug: "tee", name: "Tシャツ", published: true });
  const sku = sb.addSku(shop.id, tee.id, { code: "TEE-M", name: "M", price_jpy: 3000, available: 10 });
  const sent: { url: URL; body: Record<string, unknown> }[] = [];
  externalHosts.set("https://www.google-analytics.com/", async (req: Request) => {
    sent.push({ url: new URL(req.url), body: (await req.json()) as Record<string, unknown> });
    return new Response(null, { status: 204 });
  });
  const app = appWith(sb, {}, undefined, stripe);
  const deliver = async () => {
    const adapters = memoryAdapters({ SUPABASE_URL: sb.url, SUPABASE_SERVICE_ROLE_KEY: sb.serviceRoleKey, SESSION_SECRET: "test-session-secret", PUBLIC_BASE_URL: BASE });
    const jobs = new Map<string, () => Promise<void>>();
    adapters.scheduler = { register: (n, j) => void jobs.set(n, j), runAll: async () => {} };
    const fetchImpl: typeof fetch = (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      for (const [prefix, h] of externalHosts) if (url.startsWith(prefix)) return Promise.resolve(h(new Request(input, init)));
      return sb.fetch(input, init);
    };
    registerJobs(adapters, { fetch: fetchImpl });
    await jobs.get("deliver_hooks")!();
  };
  return { sb, stripe, app, shop, sku, sent, deliver };
}

async function buy(t: ReturnType<typeof setup>, b: Browser) {
  await b.post("/my-shop/cart/add", { sku_id: t.sku.id, qty: "1" });
  await b.post("/my-shop/checkout", { provider: "stripe" });
  const review = await (await b.post("/my-shop/checkout/stripe", ADDRESS)).text();
  await b.post("/my-shop/checkout/stripe", { quote: quoteFrom(review) });
  const [sessionId, session] = [...t.stripe.sessions.entries()].at(-1)!;
  await t.stripe.deliver(t.app, BASE, t.stripe.event(sessionId, "checkout.session.completed"), WEBHOOK_SECRET);
  return (await b.get(session.params.get("success_url")!.slice(BASE.length))).text();
}

describe("サーバーから送る（管理画面 → 購入 → 取り消し）", () => {
  it("連携の画面では GA4 のサーバー送信の送信先を変えさせない・消させない（GA4 の画面へ回す。0195）", async () => {
    const t = setup();
    const admin = await Browser.loggedIn(t.app, "owner@example.com", "password-123");
    await admin.post(`/admin/shops/${t.shop.id}/modules/ga4/mp`, { api_secret: "SeCrEt_1234567" });
    const ep = t.sb.tables.hook_endpoints.find((r) => String(r["url"]).endsWith("/plugins/ga4_mp"))!;
    const ga4Page = `/admin/shops/${t.shop.id}/modules/ga4#mp`;
    expect((await admin.post(`/admin/shops/${t.shop.id}/hooks/${String(ep["id"])}`, { name: "x", events: "order.created" })).headers.get("location")).toBe(ga4Page);
    expect((await admin.post(`/admin/shops/${t.shop.id}/hooks/${String(ep["id"])}/delete`, {})).headers.get("location")).toBe(ga4Page);
    const still = t.sb.tables.hook_endpoints.find((r) => r["id"] === ep["id"])!;
    expect(still).toMatchObject({ enabled: true, events: ["order.created", "order.cancelled"] });
  });

  it("GA4 のモジュールを OFF にした後は、連携の画面から送信先と API シークレットを消せる（0195）", async () => {
    const t = setup();
    const admin = await Browser.loggedIn(t.app, "owner@example.com", "password-123");
    await admin.post(`/admin/shops/${t.shop.id}/modules/ga4/mp`, { api_secret: "SeCrEt_1234567" });
    const ep = t.sb.tables.hook_endpoints.find((r) => String(r["url"]).endsWith("/plugins/ga4_mp"))!;
    const detail = `/admin/shops/${t.shop.id}/hooks/${String(ep["id"])}`;
    // ON のあいだは編集・削除の欄を出さず、GA4 の画面へのリンクだけ
    const on = await (await admin.get(detail)).text();
    expect(on).toContain(`/admin/shops/${t.shop.id}/modules/ga4#mp`);
    expect(on).not.toContain(`action="${detail}/delete"`);
    const shop = t.sb.tables.shops[0]!;
    const settings = shop["settings"] as Record<string, Record<string, unknown>>;
    shop["settings"] = { ...settings, modules: { ...settings["modules"], ga4: false } };
    expect(await (await admin.get(detail)).text()).toContain(`action="${detail}/delete"`);
    expect((await admin.post(`${detail}/delete`, {})).headers.get("location")).toBe(`/admin/shops/${t.shop.id}/hooks?flash=deleted`);
    expect(t.sb.tables.hook_endpoints.find((r) => r["id"] === ep["id"])).toBeUndefined();
    expect(t.sb.tables.shop_secret_boxes.find((r) => r["purpose"] === "ga4_mp")?.["secret_box"] ?? null).toBeNull();
  });

  it("API シークレットを保存すると purchase をサーバーから送り、完了画面のタグは purchase を送らない", async () => {
    const t = setup();
    const admin = await Browser.loggedIn(t.app, "owner@example.com", "password-123");
    const page = `/admin/shops/${t.shop.id}/modules/ga4`;
    expect(await (await admin.get(page)).text()).toContain('id="mp"');
    // 形の違う値は保存しない
    expect((await admin.post(`${page}/mp`, { api_secret: "a b" })).headers.get("location")).toBe(`${page}?flash=mp_invalid#mp`);
    expect((await admin.post(`${page}/mp`, { api_secret: "SeCrEt_1234567" })).headers.get("location")).toBe(`${page}?flash=mp_saved#mp`);
    const box = t.sb.tables.shop_secret_boxes.find((r) => r["purpose"] === "ga4_mp")!;
    expect(String(box["secret_box"])).not.toContain("SeCrEt_1234567");
    const analytics = (t.sb.tables.shops[0]!["settings"] as Record<string, Record<string, unknown>>)["analytics"]!;
    expect(analytics).toMatchObject({ ga4_id: "G-ABC123", mp: true });
    // 管理画面の「プラグイン」には並べない
    expect(await (await admin.get(`/admin/shops/${t.shop.id}/plugins`)).text()).not.toContain("GA4（サーバーから送る購入）");

    const b = new Browser(t.app);
    b.cookies.set("_ga", "GA1.1.111.222");
    b.cookies.set("_ga_ABC123", "GS1.1.1700000500.1.1.1700000600.0.0.0");
    const done = await buy(t, b);
    expect(done).not.toContain('gtag("event","purchase"');
    expect(t.sb.tables.reservations[0]!["ga_client"]).toEqual({ client_id: "111.222", session_id: "1700000500" });
    expect(JSON.stringify(t.sb.tables.reservations[0]!["customer"] ?? null)).not.toContain("analytics");

    await t.deliver();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.url.searchParams.get("measurement_id")).toBe("G-ABC123");
    expect(t.sent[0]!.url.searchParams.get("api_secret")).toBe("SeCrEt_1234567");
    const number = String(t.sb.tables.orders[0]!["number"]);
    expect(t.sent[0]!.body).toMatchObject({ client_id: "111.222", events: [{ name: "purchase", params: { transaction_id: number, value: 3000, shipping: 500, session_id: "1700000500" } }] });
    // 氏名・メール・住所は送らない
    expect(JSON.stringify(t.sent[0]!.body)).not.toContain(ADDRESS.customer_email);

    // 外すと送らず、ブラウザのタグに戻る
    expect((await admin.post(`${page}/mp/delete`, {})).headers.get("location")).toBe(`${page}?flash=mp_deleted#mp`);
    expect(t.sb.tables.shop_secret_boxes.some((r) => r["purpose"] === "ga4_mp")).toBe(false);
    expect(t.sb.tables.hook_endpoints.find((e) => String(e["url"]).endsWith("/ga4_mp"))!["enabled"]).toBe(false);
    // お店の画面はショップ行をキャッシュするので、別の isolate（新しいアプリ）で確かめる
    const done2 = await buy({ ...t, app: appWith(t.sb, {}, undefined, t.stripe) }, new Browser(appWith(t.sb, {}, undefined, t.stripe)));
    expect(done2).toContain('gtag("event","purchase"');
    await t.deliver();
    expect(t.sent).toHaveLength(1);
  });

  it("取り消しで refund を送る（送り始める前の注文は送らない）", async () => {
    const t = setup();
    const admin = await Browser.loggedIn(t.app, "owner@example.com", "password-123");
    const page = `/admin/shops/${t.shop.id}/modules/ga4`;
    await admin.post(`${page}/mp`, { api_secret: "SeCrEt_1234567" });
    await buy(t, new Browser(t.app));
    await t.deliver();
    const order = t.sb.tables.orders[0]!;
    const analytics = (t.sb.tables.shops[0]!["settings"] as Record<string, Record<string, unknown>>)["analytics"]!;
    // 偽の DB の時計は 2026-01-01 から進む。送り始めたのはその前とする
    analytics["mp_since"] = "2025-12-31T00:00:00.000Z";
    t.sb.enqueue(t.shop.id, "order.cancelled", { order_id: order["id"], shop_id: t.shop.id });
    await t.deliver();
    expect(t.sent.map((s) => (s.body["events"] as { name: string }[])[0]!.name)).toEqual(["purchase", "refund"]);
    expect(t.sent[1]!.body).toMatchObject({ events: [{ params: { transaction_id: String(order["number"]), value: 3000 } }] });
    // 送り始めた時刻より前の注文
    analytics["mp_since"] = new Date(Date.parse(String(order["created_at"])) + 60_000).toISOString();
    t.sb.enqueue(t.shop.id, "order.cancelled", { order_id: order["id"], shop_id: t.shop.id });
    await t.deliver();
    expect(t.sent).toHaveLength(2);
  });

  it("測定 ID が無ければ API シークレットを保存しない", async () => {
    const t = setup();
    const admin = await Browser.loggedIn(t.app, "owner@example.com", "password-123");
    // 測定 ID が無ければ保存しない
    (t.sb.tables.shops[0]!["settings"] as Record<string, unknown>)["analytics"] = {};
    const page = `/admin/shops/${t.shop.id}/modules/ga4`;
    expect((await admin.post(`${page}/mp`, { api_secret: "SeCrEt_1234567" })).headers.get("location")).toBe(`${page}?flash=mp_need_id#mp`);
    expect(t.sb.tables.shop_secret_boxes).toHaveLength(0);
  });
});
