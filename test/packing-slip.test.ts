import { describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { FakeStripe } from "./fake-stripe";
import { BASE, Browser, WEBHOOK_SECRET, appWith, checkout } from "./helpers";
import { packingSlipSettings, pricesOf } from "../src/modules/packing-slip/render";

/** 同梱モジュール「納品書」（docs/packing-slip.md） */
async function setup(settings: Record<string, unknown> = {}) {
  const sb = new FakeSupabase();
  const stripe = new FakeStripe();
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "マイショップ", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c", stripe_account_id: "acct_connected", settings: { shipping: { mode: "flat", flat_fee_jpy: 500 }, contact_email: "shop@example.com", modules: { packing_slip: true }, ...settings } });
  const tee = sb.addProduct(shop.id, { slug: "tee", name: "Tシャツ", published: true });
  const sku = sb.addSku(shop.id, tee.id, { code: "TEE-M", name: "M", price_jpy: 3000, available: 10 });
  const app = appWith(sb, {}, undefined, stripe);
  const b = new Browser(app);
  await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "2" });
  await checkout(b, "/my-shop");
  const [sessionId] = [...stripe.sessions.keys()];
  await stripe.deliver(app, BASE, stripe.event(sessionId!, "checkout.session.completed"), WEBHOOK_SECRET);
  const order = sb.tables.orders[0]!;
  const admin = await Browser.loggedIn(app, "owner@example.com", "password-123");
  return { sb, shop, order, app, admin };
}

describe("設定（src/modules/packing-slip/render.tsx）", () => {
  it("既定は金額あり・差出人はショップ名。印刷のたびの ?prices が優先", () => {
    const s = packingSlipSettings({ name: "S", settings: {} });
    expect(s).toMatchObject({ prices: true, from: "S" });
    const off = packingSlipSettings({ name: "S", settings: { packing_slip: { prices: false, from: "  東京都\n03-0000  " } } });
    expect(off).toMatchObject({ prices: false, from: "東京都\n03-0000" });
    expect([pricesOf(undefined, off), pricesOf("1", off), pricesOf("0", s), pricesOf("x", s)]).toEqual([false, true, false, true]);
  });
});

describe("管理画面", () => {
  it("注文の画面から 1 件。金額あり → 金額なしに切り替え", async () => {
    const { shop, order, admin } = await setup();
    const base = `/admin/shops/${shop.id}/orders/${order["id"]}`;
    expect(await (await admin.get(base)).text()).toContain(`href="${base}/packing-slip"`);
    const html = await (await admin.get(`${base}/packing-slip`)).text();
    expect(html).toContain("納品書");
    expect(html).toContain("山田 太郎 様");
    expect(html).toContain("〒100-0001");
    expect(html).toContain("TEL 0312345678");
    // JAN の無い注文には JAN の列を出さない
    expect(html).not.toContain("JAN コード");
    expect(html).toContain("TEE-M");
    expect(html).toContain("Tシャツ / M");
    expect(html).toContain("¥6,500");
    expect(html).toContain('href="?prices=0"');
    const plain = await (await admin.get(`${base}/packing-slip?prices=0`)).text();
    expect(plain).not.toContain("¥");
    expect(plain).toContain("数量の合計");
    expect(plain).toContain('href="?prices=1"');
  });

  it("SKU に JAN があれば JAN コードの列に出す（金額なしでも）", async () => {
    const { sb, shop, order, admin } = await setup();
    sb.tables.skus.find((k) => k["code"] === "TEE-M")!["gtin"] = "4901234567894";
    const url = `/admin/shops/${shop.id}/orders/${order["id"]}/packing-slip`;
    for (const q of ["", "?prices=0"]) {
      const html = await (await admin.get(url + q)).text();
      expect(html).toContain("JAN コード");
      expect(html).toContain("4901234567894");
    }
  });

  it("ショップの既定を金額なしにでき、印刷のときに金額ありへ戻せる", async () => {
    const { shop, order, admin } = await setup();
    const res = await admin.post(`/admin/shops/${shop.id}/modules/packing-slip`, { prices: "0", from: "マイショップ\n東京都", message: "ありがとう<b>ございます</b>" });
    expect(res.headers.get("location")).toBe(`/admin/shops/${shop.id}/modules/packing-slip?flash=saved`);
    const url = `/admin/shops/${shop.id}/orders/${order["id"]}/packing-slip`;
    const html = await (await admin.get(url)).text();
    expect(html).not.toContain("¥");
    expect(html).toContain("ありがとう&lt;b&gt;ございます&lt;/b&gt;");
    expect(await (await admin.get(`${url}?prices=1`)).text()).toContain("¥6,000");
  });

  it("一覧から表示中の注文をまとめて。条件は一覧と同じ、取り消しの注文は載せない", async () => {
    const { shop, order, admin } = await setup();
    const list = await (await admin.get(`/admin/shops/${shop.id}/orders?status=paid`)).text();
    expect(list).toContain(`href="/admin/shops/${shop.id}/packing-slips?status=paid"`);
    const html = await (await admin.get(`/admin/shops/${shop.id}/packing-slips?status=paid`)).text();
    expect(html).toContain("1 件");
    expect(html).toContain("TEE-M");
    expect(html).toContain('href="?status=paid&amp;prices=0"');
    order["status"] = "cancelled";
    const none = await (await admin.get(`/admin/shops/${shop.id}/packing-slips`)).text();
    expect(none).toContain("印刷できる注文がありません");
    expect((await admin.get(`/admin/shops/${shop.id}/orders/${order["id"]}/packing-slip`)).status).toBe(404);
  });

  it("モジュールが OFF なら出さない。項目 orders だけの人は印刷できる", async () => {
    const { sb, shop, order, app, admin } = await setup();
    const u = sb.addUser("staff@example.com", "password-123");
    const org = String(sb.tables.shops.find((s) => s["id"] === shop.id)!["org_id"]);
    sb.orgMembers.push({ org_id: org, user_id: u.id, role: "member", created_at: new Date().toISOString() });
    sb.orgMemberShops.push({ org_id: org, user_id: u.id, shop_id: shop.id, perms: ["orders"] });
    const staff = await Browser.loggedIn(app, "staff@example.com", "password-123");
    const url = `/admin/shops/${shop.id}/orders/${order["id"]}/packing-slip`;
    expect((await staff.get(url)).status).toBe(200);
    expect((await staff.get(`/admin/shops/${shop.id}/modules/packing-slip`)).status).toBe(403);
    (sb.tables.shops.find((s) => s["id"] === shop.id)!["settings"] as Record<string, unknown>)["modules"] = {};
    const off = await (await admin.get(`/admin/shops/${shop.id}/orders`)).text();
    expect(off).not.toContain("packing-slips");
    expect((await admin.get(url)).status).toBe(404);
    expect((await admin.get(`/admin/shops/${shop.id}/packing-slips`)).status).toBe(404);
  });
});
