import { afterEach, describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { BASE, Browser, MemoryStorage, appWith, memberLogin, memberMail } from "./helpers";
import { forgetThemes } from "../src/themes/liquid/cache";
import { MEMBER_CART_IMAGES_MIGRATION } from "../src/storefront/data";
import { createPrivilegedDb } from "../src/db/privileged";

/**
 * 会員だけに見せる商品（0098 の hide）の画像を、条件に合う会員のカート（Liquid の cart.items[].image・/cart.js・購入手続き）に出す（0185）。
 * ゲスト・合わない会員には返さない。ゲストの覚えた結果に会員の結果を混ぜない
 */
const DOMAIN = "https://shop.example.jp";
const VERSION = "11111111-2222-4333-8444-555555555558";
const GOLD = "11111111-1111-4111-8111-111111111112";
let dispose: (() => void) | null = null;
afterEach(() => {
  dispose?.();
  dispose = null;
});

const files: Record<string, string> = {
  "layout/theme.liquid": "<html><head>{{ content_for_header }}</head><body>{{ content_for_layout }}</body></html>",
  "templates/index.liquid": "top",
  "templates/product.liquid": "{{ product.title }}",
  "templates/cart.liquid": `{% for item in cart.items %}<div class="line">{{ item.product_title }}:[{{ item.image.src }}]</div>{% endfor %}`,
};

function setup(applied?: string[]) {
  forgetThemes();
  const sb = new FakeSupabase(applied ? { appliedMigrations: applied } : {});
  sb.sitePlan = "paid";
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "s", name: "S", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c", settings: { members_enabled: true, modules: { audiences: true }, customer_fields: [{ key: "rank", label: "ランク", type: "select", options: ["gold", "silver"] }] } });
  const row = sb.tables.shops.find((x) => x["id"] === shop.id)!;
  row["domain"] = "shop.example.jp";
  row["theme_public"] = { id: VERSION, storage_key: `themes/${shop.id}/${VERSION}/bundle.json`, settings: {} };
  sb.tables.audiences.push({ id: GOLD, shop_id: shop.id, name: "ゴールド", condition: { all: [{ member: true }, { attr: "rank", in: ["gold"] }] } });
  const vip = sb.addProduct(shop.id, { slug: "vip", name: "VIP", published: true, audience_id: GOLD, audience_mode: "hide" });
  const k = sb.addSku(shop.id, vip.id, { code: "VIP-1", price_jpy: 5000, available: 3 });
  sb.tables.product_images.push({ id: crypto.randomUUID(), shop_id: shop.id, product_id: vip.id, storage_key: `products/${shop.id}/vip.webp`, thumb_key: null, sort_order: 0, options: {}, created_at: new Date().toISOString() });
  const tee = sb.addProduct(shop.id, { slug: "tee", name: "TEE", published: true });
  const tk = sb.addSku(shop.id, tee.id, { code: "TEE-1", price_jpy: 1000, available: 3 });
  sb.tables.product_images.push({ id: crypto.randomUUID(), shop_id: shop.id, product_id: tee.id, storage_key: `products/${shop.id}/tee.webp`, thumb_key: null, sort_order: 0, options: {}, created_at: new Date().toISOString() });
  sb.tables.customers.push({ id: crypto.randomUUID(), shop_id: shop.id, email: "gold@example.com", session_epoch: 0, attributes: { rank: "gold" } });
  sb.tables.customers.push({ id: crypto.randomUUID(), shop_id: shop.id, email: "silver@example.com", session_epoch: 0, attributes: { rank: "silver" } });
  const mail = memberMail(sb, shop.id);
  dispose = mail.dispose;
  const storage = new MemoryStorage(`${BASE}/media`);
  void storage.put(`themes/${shop.id}/${VERSION}/bundle.json`, new TextEncoder().encode(JSON.stringify({ format: 1, files, assets: [] })).buffer as ArrayBuffer, "application/json");
  return { sb, app: appWith(sb, { RESEND_API_KEY: "re_test" }, storage), mail, vipSku: k.id, teeSku: tk.id };
}

const cartJs = async (b: Browser) => {
  const j = (await (await b.get("/cart.js")).json()) as { items: { product_title: string; image: { src: string } | null }[] };
  return { items: j.items.map((i) => ({ product_title: i.product_title, image: i.image?.src ?? null })) };
};

describe("会員だけに見せる商品のカートの画像（0185）", () => {
  it("合う会員のカート・/cart.js に画像が出る。ゲストの覚えた結果に混ぜない", async () => {
    const { sb, app, mail, vipSku, teeSku } = setup();
    // 先にゲストが同じ商品の組を引いて覚えさせる（ゲストは tee だけ）
    const guest = new Browser(app, DOMAIN);
    await guest.post("/cart/add", { sku_id: teeSku, qty: "1" });
    expect((await cartJs(guest)).items[0]!.image).toContain("tee.webp");
    const gold = new Browser(app, DOMAIN);
    await memberLogin(gold, mail, "", "gold@example.com");
    await gold.post("/cart/add", { sku_id: vipSku, qty: "1" });
    await gold.post("/cart/add", { sku_id: teeSku, qty: "1" });
    const html = await (await gold.get("/cart")).text();
    expect(sb.memberImageCalls).toBeGreaterThan(0);
    expect(html).toMatch(/VIP:\[[^\]]*vip\.webp[^\]]*\]/);
    expect(html).toMatch(/TEE:\[[^\]]*tee\.webp[^\]]*\]/);
    const items = (await cartJs(gold)).items;
    expect(items.find((i) => i.product_title === "VIP")!.image).toContain("vip.webp");
    // ゲストは今までどおり（会員の結果を覚えていない）
    expect((await cartJs(guest)).items.map((i) => i.image)).toEqual([expect.stringContaining("tee.webp")]);
  });

  it("カートに会員だけに見せる商品が無ければ会員の経路を引かない（覚えた結果だけ。DB の往復を増やさない）", async () => {
    const { sb, app, mail, teeSku } = setup();
    const silver = new Browser(app, DOMAIN);
    await memberLogin(silver, mail, "", "silver@example.com");
    await silver.post("/cart/add", { sku_id: teeSku, qty: "1" });
    expect((await cartJs(silver)).items[0]!.image).toContain("tee.webp");
    await silver.get("/cart");
    expect(sb.memberImageCalls).toBe(0);
  });

  it("会員の画像の関数は、セッションが無い・合わない会員には会員だけに見せる商品の画像を返さない", async () => {
    const { sb } = setup();
    const db = createPrivilegedDb({ url: sb.url, serviceRoleKey: sb.serviceRoleKey, fetch: sb.fetch });
    const shopId = String(sb.tables.shops[0]!["id"]);
    const ids = sb.tables.products.map((p) => String(p["id"]));
    const cid = String(sb.tables.customers[0]!["id"]);
    // セッションの行が無い（偽の id）→ ゲストと同じ
    const rows = (await db.productMemberImages({ p_shop_id: shopId, p_customer_id: cid, p_epoch: 0, p_session_id: crypto.randomUUID(), p_product_ids: ids })) as { storage_key: string }[];
    expect(rows.map((r) => r.storage_key).some((k) => k.includes("vip"))).toBe(false);
    expect(rows.map((r) => r.storage_key).some((k) => k.includes("tee"))).toBe(true);
  });

  it("0185 の前は今までどおり（会員にも出ない・落ちない）", async () => {
    const pre = new FakeSupabase().appliedMigrations.filter((m) => m !== MEMBER_CART_IMAGES_MIGRATION);
    const { app, mail, vipSku } = setup(pre);
    const gold = new Browser(app, DOMAIN);
    await memberLogin(gold, mail, "", "gold@example.com");
    await gold.post("/cart/add", { sku_id: vipSku, qty: "1" });
    const html = await (await gold.get("/cart")).text();
    expect(html).toContain("VIP:[]");
  });
});
