import { afterEach, describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { FakeStripe } from "./fake-stripe";
import { ADDRESS, Browser, appWith, externalHosts, quoteFrom } from "./helpers";
import { bundledPluginUrl } from "../src/plugins";

/**
 * 0 円の注文と支払い方法の手数料（0195）: KOMOJU に手数料のあるショップでも、0 円の注文は手数料 0 で、決済ページを作らずに確定する。
 * DB の確かめ（reservation_payment_fee_check の 0 円）は test/db/security-hardening-7.test.ts
 */
afterEach(() => externalHosts.clear());

describe("0 円の注文 × KOMOJU の手数料（0195）", () => {
  it("種類を選んでも手数料は 0 で、決済ページを作らずに確定する", async () => {
    const sb = new FakeSupabase();
    const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
    const shop = sb.addShop(owner.id, {
      slug: "my-shop",
      name: "マイショップ",
      published: true,
      legal_notice: "a",
      privacy_policy: "b",
      return_policy: "c",
      settings: { shipping: { mode: "flat", flat_fee_jpy: 0 }, payment_fees: { konbini: { fee_type: "flat", fee_jpy: 220 } } },
    });
    const sample = sb.addProduct(shop.id, { slug: "sample", name: "サンプル", published: true });
    const sku = sb.addSku(shop.id, sample.id, { code: "SAMPLE", name: "1", price_jpy: 0, available: 5 });
    sb.tables.hook_endpoints.push({ id: "ep-komoju", shop_id: shop.id, name: "KOMOJU 決済", url: bundledPluginUrl("komoju"), events: [], enabled: true, manifest: null, settings: { payment_types: "konbini" }, created_at: "" });
    let sessions = 0;
    externalHosts.set("https://komoju.com/", async () => {
      sessions++;
      return new Response("{}", { status: 500 });
    });
    const b = new Browser(appWith(sb, { KOMOJU_SECRET_KEY: "sk_komoju", KOMOJU_WEBHOOK_SECRET: "whsec_komoju" }, undefined, new FakeStripe()));
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await b.post("/my-shop/checkout", { provider: "komoju:konbini" });
    const review = await b.post("/my-shop/checkout/komoju", { ...ADDRESS, method: "konbini" });
    expect(review.status).toBe(200);
    const placed = await b.post("/my-shop/checkout/komoju", { quote: quoteFrom(await review.text()) });
    expect(placed.headers.get("location") ?? "").toContain("/my-shop/checkout/done");
    expect(sessions).toBe(0);
    expect(sb.tables.orders).toHaveLength(1);
    expect(sb.tables.orders[0]).toMatchObject({ payment_provider: "free", fee_jpy: 0 });
  });
});
