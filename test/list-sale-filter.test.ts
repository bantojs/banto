import { describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { BASE, Browser, MemoryStorage, appWith } from "./helpers";
import { LIST_SALE_MIGRATION, listFilterOf, saleParamOf } from "../src/storefront/list-filter";
import { productsUrl } from "../src/storefront/urls";
import { parseProductsLine, productsLine } from "../src/pages/blocks";
import { forgetThemes } from "../src/themes/liquid/cache";
import { markdownToHtml } from "../src/pages/markdown";
import { pageEditorClient } from "../src/content/editor-client";
import { PAGE_BLOCKS_SCRIPT } from "../src/content/blocks-script";

/** 一覧のセール中の絞り込み（?filter.v.sale=1、0184）。DB の判定は test/db/sale-filter.test.ts */

const VERSION = "11111111-2222-4333-8444-555555555557";

function setup(theme?: Record<string, string>) {
  if (theme) forgetThemes();
  const sb = new FakeSupabase();
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "S", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c", settings: { modules: { pages: true } } });
  const add = (slug: string, skus: { price: number; compareAt?: number }[], tags: string[] = []) => {
    const p = sb.addProduct(shop.id, { id: crypto.randomUUID(), slug, name: slug.toUpperCase(), published: true, tags });
    skus.forEach((k, i) => sb.addSku(shop.id, p.id, { code: `${slug}-${i}`, price_jpy: k.price, ...(k.compareAt ? { compare_at_price_jpy: k.compareAt } : {}), available: 1 }));
  };
  add("shirt", [{ price: 3000, compareAt: 4000 }], ["夏"]);
  // いちばん安い SKU は通常の価格でも、セール中の SKU があればセール中
  add("coat", [{ price: 5000 }, { price: 8000, compareAt: 9000 }]);
  add("cap", [{ price: 1000 }], ["夏"]);
  const storage = new MemoryStorage(`${BASE}/media`);
  if (theme) {
    sb.sitePlan = "paid";
    const row = sb.tables.shops.find((x) => x["id"] === shop.id)!;
    row["domain"] = "shop.example.jp";
    row["theme_public"] = { id: VERSION, storage_key: `themes/${shop.id}/${VERSION}/bundle.json`, settings: {} };
    void storage.put(`themes/${shop.id}/${VERSION}/bundle.json`, new TextEncoder().encode(JSON.stringify({ format: 1, files: theme, assets: [] })).buffer as ArrayBuffer, "application/json");
  }
  return { sb, shop, app: appWith(sb, {}, storage) };
}
const api = async (app: ReturnType<typeof setup>["app"], qs: string) => {
  const r = await app.request(`${BASE}/api/shops/my-shop/products${qs}`);
  return { status: r.status, body: (await r.json()) as { products?: { slug: string }[]; sale?: number; error?: string; field?: string } };
};
const slugs = (b: { products?: { slug: string }[] }) => (b.products ?? []).map((p) => p.slug).sort();

describe("読み取りと URL", () => {
  it("?filter.v.sale= は 1・true・on で絞る。URL は filter.v.sale=1", () => {
    expect(saleParamOf(["1"])).toBe(true);
    expect(saleParamOf(["on"])).toBe(true);
    expect(saleParamOf(["TRUE "])).toBe(true);
    expect(saleParamOf(["0"])).toBe(false);
    expect(saleParamOf(undefined)).toBe(false);
    expect(listFilterOf({ "filter.v.sale": ["1"], tag: ["夏"] })).toEqual({ tags: ["夏"], sale: true });
    expect(listFilterOf({ "filter.v.sale": ["0"] })).toEqual({ tags: [] });
    expect(productsUrl("/s", { tags: ["夏"], sale: true, sort: "price_asc" })).toBe("/s/products?tag=%E5%A4%8F&filter.v.sale=1&sort=price_asc");
  });

  it("ページの「商品を並べる」は sale=1（カテゴリー・タグと組み合わせる。似た商品では使わない）", () => {
    const b = parseProductsLine("::: products sale=1 tag=夏 limit=4")!;
    expect(b).toMatchObject({ sale: true, tag: "夏", limit: 4 });
    expect(productsLine(b)).toBe("::: products tag=夏 sale=1 limit=4 layout=grid sort=new");
    expect(parseProductsLine("::: products sale=yes")).toBeNull();
    expect(parseProductsLine("::: products related=@product sale=1")?.sale).toBeUndefined();
  });
});

describe("見たままの編集", () => {
  it("書式 → 編集の HTML（data-sale）→ 書式で sale=1 が残る", () => {
    const html = markdownToHtml("::: products sale=1 tag=夏 limit=4", { mediaBase: "https://m.example" });
    expect(html).toContain('data-sale="1"');
    type N = { nodeType: number; nodeName: string; childNodes: N[]; textContent: string; getAttribute?: (k: string) => string | null };
    const attrs = Object.fromEntries([...html.matchAll(/(data-[a-z-]+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
    const box: N = { nodeType: 1, nodeName: "DIV", childNodes: [], textContent: "", getAttribute: (k) => attrs[k] ?? null };
    const root: N = { nodeType: 1, nodeName: "DIV", childNodes: [box], textContent: "", getAttribute: () => null };
    expect(pageEditorClient().toMarkdown(root as never)).toBe("::: products tag=夏 sale=1 limit=4 layout=grid sort=new");
  });

  it("商品のブロックの設定（dlgData）がセール中のチェックを読む（記事のブロックの設定には無い）", () => {
    const dlg = /function dlgData\(\)\{[^\n]*\}/.exec(PAGE_BLOCKS_SCRIPT)?.[0] ?? "";
    expect(dlg).toContain("sale:!!(f.elements.sale&&f.elements.sale.checked)");
    expect(PAGE_BLOCKS_SCRIPT.match(/sale:!!\(f\.elements\.sale/g)).toHaveLength(1);
  });
});

describe("お店の画面", () => {
  it("セール中の札（件数つき）。押すとセール中だけ、もう一度押すと外す。タグ・価格の絞り込みと組み合わせる", async () => {
    const s = setup();
    const b = new Browser(s.app, BASE);
    const all = await (await b.get("/my-shop/products?tag=%E5%A4%8F")).text();
    expect(all).toContain('class="tags sale-filter"');
    expect(all).toMatch(/href="\/my-shop\/products\?tag=%E5%A4%8F&amp;filter\.v\.sale=1" class="" aria-pressed="false">セール中 <span class="muted">\(2\)/);
    const html = await (await b.get("/my-shop/products?filter.v.sale=1")).text();
    expect(html).toContain("SHIRT");
    expect(html).toContain("COAT");
    expect(html).not.toContain("CAP</");
    expect(html).toMatch(/href="\/my-shop\/products" class="active" aria-pressed="true">セール中/);
    const both = await (await b.get("/my-shop/products?filter.v.sale=1&tag=%E5%A4%8F")).text();
    expect(both).toContain("SHIRT");
    expect(both).not.toContain("COAT");
  });

  it("0184 を当てる前は絞らず、札も出さない（すべての商品を「セール」と見せない）", async () => {
    const s = setup();
    s.sb.appliedMigrations = s.sb.appliedMigrations.filter((m) => m !== LIST_SALE_MIGRATION);
    const html = await (await new Browser(s.app, BASE).get("/my-shop/products?filter.v.sale=1")).text();
    expect(html).toContain("CAP");
    expect(html).not.toContain("sale-filter");
  });

  it("0184 の前に短い検索の語とセール中を送っても落ちない（公開 API は 409）", async () => {
    const s = setup();
    s.sb.appliedMigrations = s.sb.appliedMigrations.filter((m) => m !== LIST_SALE_MIGRATION);
    expect((await new Browser(s.app, BASE).get("/my-shop/products?filter.v.sale=1&q=ca")).status).toBe(200);
    expect((await api(s.app, "?sale=1&q=ca")).status).toBe(409);
  });

  it("セール中の商品が無いショップには札を出さない（Liquid の collection.filters にも出さない）", async () => {
    const s = setup();
    for (const k of s.sb.tables.skus) k["compare_at_price_jpy"] = null;
    const html = await (await new Browser(s.app, BASE).get("/my-shop/products")).text();
    expect(html).not.toContain("sale-filter");
  });

  it("ページの ::: products sale=1 はセール中の商品だけ並べる", async () => {
    const s = setup();
    s.sb.tables.pages.push({ id: crypto.randomUUID(), shop_id: s.shop.id, handle: "sale", title: "セール", body: "::: products sale=1 limit=8", published: true, created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    const html = await (await new Browser(s.app, BASE).get("/my-shop/pages/sale")).text();
    expect(html).toContain("SHIRT");
    expect(html).toContain("COAT");
    expect(html).not.toContain("CAP");
  });
});

describe("公開 API", () => {
  it("sale=1 か filter.v.sale=1。sale はセール中の商品の数。読めない値は 400、0184 の前は 409", async () => {
    const s = setup();
    const r = await api(s.app, "?sale=1");
    expect(slugs(r.body)).toEqual(["coat", "shirt"]);
    expect(r.body.sale).toBe(2);
    expect(slugs((await api(s.app, "?filter.v.sale=true&tag=%E5%A4%8F")).body)).toEqual(["shirt"]);
    expect(slugs((await api(s.app, "?sale=0")).body)).toEqual(["cap", "coat", "shirt"]);
    expect((await api(s.app, "?sale=maybe")).body).toMatchObject({ error: "invalid_request", field: "sale" });
    // セール中で絞っていれば短い検索の語も探す
    expect((await api(s.app, "?sale=1&q=co")).status).toBe(200);
    // 0184 の前（当てたかは isolate で覚えるので、別のデプロイで）
    const old = setup();
    old.sb.appliedMigrations = old.sb.appliedMigrations.filter((m) => m !== LIST_SALE_MIGRATION);
    expect((await api(old.app, "?sale=1")).status).toBe(409);
  });
});

describe("テーマ（Liquid）", () => {
  it("collection.filters にセール中の boolean（値は 1 つ、足す・外す URL はほかの絞り込みを保つ）", async () => {
    const s = setup({
      "layout/theme.liquid": "<html><head>{{ content_for_header }}</head><body>{{ content_for_layout }}</body></html>",
      "templates/index.liquid": "top",
      "templates/collection.liquid": `{% for f in collection.filters %}{% if f.type == 'boolean' %}<div class="f" data-p="{{ f.param_name }}">{{ f.label }}{% for v in f.values %}<a class="v{% if v.active %} on{% endif %}" data-add="{{ v.url_to_add }}" data-remove="{{ v.url_to_remove }}">{{ v.value }}({{ v.count }})</a>{% endfor %}</div>{% endif %}{% endfor %}{% for p in collection.products %}[{{ p.handle }}]{% endfor %}`,
    });
    const html = await (await new Browser(s.app, "https://shop.example.jp").get("/products?filter.v.sale=1&tag=%E5%A4%8F")).text();
    expect(html).toContain('<div class="f" data-p="filter.v.sale">セール中');
    expect(html).toContain('<a class="v on" data-add="/products?tag=%E5%A4%8F&amp;filter.v.sale=1" data-remove="/products?tag=%E5%A4%8F">1(2)</a>');
    expect(html).toContain("[shirt]");
    expect(html).not.toContain("[cap]");
  });
});
