import { describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { BASE, Browser, MemoryStorage, appWith } from "./helpers";
import { ATTR_FILTER_MIGRATION, attrsInvalid, listAttrsOf, listFilterOf } from "../src/storefront/list-filter";
import { productsUrl } from "../src/storefront/urls";
import { fieldDefinitions, fieldRowsFromForm, filterFields } from "../src/products/fields";
import { forgetThemes } from "../src/themes/liquid/cache";

/** 一覧を商品の独自項目で絞る（?filter.p.m.custom.<鍵>=、0187）。DB の判定は test/db/attr-filter.test.ts */

const VERSION = "11111111-2222-4333-8444-555555555559";
const DEFS = [
  { key: "season", label: "シーズン", type: "select", options: ["26SS", "25AW"], public: true, filter: true },
  { key: "material", label: "素材", type: "select", options: ["綿", "麻"], public: true, filter: true },
  { key: "origin", label: "原産国", type: "select", options: ["日本"], public: true },
];

function setup(opts: { theme?: Record<string, string>; applied?: string[] } = {}) {
  if (opts.theme) forgetThemes();
  const sb = new FakeSupabase(opts.applied ? { appliedMigrations: opts.applied } : {});
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "S", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c", settings: { product_fields: DEFS } });
  const add = (slug: string, attributes: Record<string, string>) => {
    const p = sb.addProduct(shop.id, { id: crypto.randomUUID(), slug, name: slug.toUpperCase(), published: true, attributes });
    sb.addSku(shop.id, p.id, { code: slug, price_jpy: 1000, available: 1 });
  };
  add("shirt", { season: "26SS", material: "綿", origin: "日本" });
  add("linen", { season: "26SS", material: "麻" });
  add("coat", { season: "25AW", material: "綿" });
  const storage = new MemoryStorage(`${BASE}/media`);
  if (opts.theme) {
    sb.sitePlan = "paid";
    const row = sb.tables.shops.find((x) => x["id"] === shop.id)!;
    row["domain"] = "shop.example.jp";
    row["theme_public"] = { id: VERSION, storage_key: `themes/${shop.id}/${VERSION}/bundle.json`, settings: {} };
    void storage.put(`themes/${shop.id}/${VERSION}/bundle.json`, new TextEncoder().encode(JSON.stringify({ format: 1, files: opts.theme, assets: [] })).buffer as ArrayBuffer, "application/json");
  }
  return { sb, shop, app: appWith(sb, {}, storage) };
}
const api = async (app: ReturnType<typeof setup>["app"], qs: string) => {
  const r = await app.request(`${BASE}/api/shops/my-shop/products${qs}`);
  return { status: r.status, body: (await r.json()) as { products?: { slug: string }[]; attrs?: { key: string; value: string; count: number }[]; error?: string; field?: string } };
};
const slugs = (b: { products?: { slug: string }[] }) => (b.products ?? []).map((p) => p.slug).sort();
const SEASON = encodeURIComponent("filter.p.m.custom.season");
const MATERIAL = encodeURIComponent("filter.p.m.custom.material");

describe("定義と URL", () => {
  it("絞り込みの印は公開の選択肢の項目だけ。表のフォームの欄 f_filter_<n>", () => {
    expect(filterFields(fieldDefinitions(DEFS)).map((f) => f.key)).toEqual(["season", "material"]);
    expect(fieldDefinitions([{ key: "memo", type: "text", filter: true }])[0]!.filter).toBeUndefined();
    expect(fieldDefinitions([{ key: "s", type: "select", public: false, filter: true }])[0]!.filter).toBeUndefined();
    const { rows } = fieldRowsFromForm({ f_n: "3", f_key_0: "season", f_type_0: "select", f_options_0: "26SS", f_vis_0: "public", f_filter_0: "on", f_key_1: "memo", f_type_1: "text", f_filter_1: "on", f_key_2: "cost", f_type_2: "select", f_options_2: "a", f_vis_2: "private", f_filter_2: "on" });
    expect(rows.map((r) => [r["key"], r["filter"] === true])).toEqual([["season", true], ["memo", false], ["cost", false]]);
  });

  it("?filter.p.m.custom.<鍵> は使える鍵だけ、同じ鍵はくり返し。URL は Shopify と同じ名前", () => {
    expect(listAttrsOf({ "filter.p.m.custom.season": ["26SS", "25AW", "26SS"], "filter.p.m.custom.origin": ["日本"] }, ["season", "material"])).toEqual({ season: ["26SS", "25AW"] });
    expect(listFilterOf({ "filter.p.m.custom.season": ["26SS"] }, ["season"])).toEqual({ tags: [], attrs: { season: ["26SS"] } });
    expect(listFilterOf({ "filter.p.m.custom.season": ["26SS"] })).toEqual({ tags: [] });
    expect(attrsInvalid({ "filter.p.m.custom.origin": ["日本"] }, ["season"])).toBe(true);
    expect(productsUrl("/s", { attrs: { season: ["26SS"], material: ["綿"] } })).toBe(`/s/products?${SEASON}=26SS&${MATERIAL}=%E7%B6%BF`);
  });
});

describe("お店の画面", () => {
  it("項目ごとの札（件数つき）。同じ項目はどれか、項目どうしはすべて。押すと足す・外す。検索エンジンに載せない", async () => {
    const s = setup();
    const b = new Browser(s.app, BASE);
    const all = await (await b.get("/my-shop/products")).text();
    expect(all).toContain('class="tags attr-filter" data-attr="season"');
    expect(all).toContain("シーズン:");
    expect(all).not.toContain('data-attr="origin"');
    expect(all).toMatch(/href="\/my-shop\/products\?filter\.p\.m\.custom\.season=26SS" class="" aria-pressed="false">26SS <span class="muted">\(2\)/);
    const one = await (await b.get(`/my-shop/products?${SEASON}=26SS`)).text();
    expect(one).toContain("SHIRT");
    expect(one).toContain("LINEN");
    expect(one).not.toContain("COAT</");
    expect(one).toContain("noindex");
    const both = await (await b.get(`/my-shop/products?${SEASON}=26SS&${MATERIAL}=%E7%B6%BF`)).text();
    expect(both).toContain("SHIRT");
    expect(both).not.toContain("LINEN</");
    // 押してある札を押すとその値だけ外す
    expect(both).toContain(`href="/my-shop/products?filter.p.m.custom.season=26SS" class="active" aria-pressed="true">綿`);
    const or = await (await b.get(`/my-shop/products?${SEASON}=26SS&${SEASON}=25AW`)).text();
    expect(or).toContain("COAT");
  });

  it("絞り込みの印の無い項目の URL は読まない。0187 の前は絞らず札も出さない", async () => {
    const s = setup();
    const html = await (await new Browser(s.app, BASE).get(`/my-shop/products?${encodeURIComponent("filter.p.m.custom.origin")}=%E6%97%A5%E6%9C%AC`)).text();
    expect(html).toContain("COAT");
    const old = setup({ applied: new FakeSupabase().appliedMigrations.filter((m) => m !== ATTR_FILTER_MIGRATION) });
    const oh = await (await new Browser(old.app, BASE).get(`/my-shop/products?${SEASON}=26SS`)).text();
    expect(oh).toContain("COAT");
    expect(oh).not.toContain("attr-filter");
  });
});

describe("公開 API", () => {
  it("filter.p.m.custom.<鍵> と attrs（件数）。使えない鍵は 400、0187 の前は 409", async () => {
    const s = setup();
    const r = await api(s.app, `?${SEASON}=26SS&${MATERIAL}=%E7%B6%BF`);
    expect(slugs(r.body)).toEqual(["shirt"]);
    expect(r.body.attrs).toEqual(expect.arrayContaining([{ key: "season", value: "26SS", count: 2 }, { key: "material", value: "綿", count: 2 }]));
    expect((await api(s.app, `?${encodeURIComponent("filter.p.m.custom.origin")}=x`)).body).toMatchObject({ error: "invalid_request", field: "filter.p.m.custom" });
    expect((await api(s.app, `?${SEASON}=26SS&q=sh`)).status).toBe(200);
    const old = setup({ applied: new FakeSupabase().appliedMigrations.filter((m) => m !== ATTR_FILTER_MIGRATION) });
    expect((await api(old.app, `?${SEASON}=26SS`)).status).toBe(409);
  });
});

describe("テーマ（Liquid）", () => {
  it("collection.filters に項目ごとの list（param_name は filter.p.m.custom.<鍵>、label は表示名）", async () => {
    const s = setup({
      theme: {
        "layout/theme.liquid": "<html><head>{{ content_for_header }}</head><body>{{ content_for_layout }}</body></html>",
        "templates/index.liquid": "top",
        "templates/collection.liquid": `{% for f in collection.filters %}{% if f.type == 'list' %}<div class="f" data-p="{{ f.param_name }}">{{ f.label }}{% for v in f.values %}<a class="v{% if v.active %} on{% endif %}" data-add="{{ v.url_to_add }}" data-remove="{{ v.url_to_remove }}">{{ v.label }}({{ v.count }})</a>{% endfor %}</div>{% endif %}{% endfor %}{% for p in collection.products %}[{{ p.handle }}]{% endfor %}`,
      },
    });
    const html = await (await new Browser(s.app, "https://shop.example.jp").get(`/products?${SEASON}=26SS`)).text();
    expect(html).toContain('<div class="f" data-p="filter.p.m.custom.season">シーズン');
    expect(html).toMatch(/<a class="v on" data-add="[^"]*" data-remove="\/products">26SS\(2\)<\/a>/);
    expect(html).toContain("[shirt]");
    expect(html).not.toContain("[coat]");
  });
});

describe("管理画面の項目の表", () => {
  it("「絞り込み」の欄で印を付け外しできる（0187 の前は欄を出さない）", async () => {
    const s = setup();
    const b = await Browser.loggedIn(s.app, "owner@example.com", "password-123");
    const html = await (await b.get(`/admin/shops/${s.shop.id}/fields`)).text();
    expect(html).toContain('name="f_filter_0" value="on" checked');
    expect(html).toContain('name="f_filter_2" value="on" aria-label');
    await b.post(`/admin/shops/${s.shop.id}/fields`, { f_n: "3", f_orig_0: "season", f_label_0: "シーズン", f_type_0: "select", f_options_0: "26SS, 25AW", f_vis_0: "public", f_orig_1: "material", f_label_1: "素材", f_type_1: "select", f_options_1: "綿, 麻", f_vis_1: "public", f_orig_2: "origin", f_label_2: "原産国", f_type_2: "select", f_options_2: "日本", f_vis_2: "public", f_filter_2: "on" });
    const saved = (s.sb.tables.shops[0]!["settings"] as { product_fields: { key: string; filter?: boolean }[] }).product_fields;
    expect(saved.map((f) => [f.key, f.filter === true])).toEqual([["season", false], ["material", false], ["origin", true]]);
    const old = setup({ applied: new FakeSupabase().appliedMigrations.filter((m) => m !== ATTR_FILTER_MIGRATION) });
    const ob = await Browser.loggedIn(old.app, "owner@example.com", "password-123");
    expect(await (await ob.get(`/admin/shops/${old.shop.id}/fields`)).text()).not.toContain("f_filter_");
  });
});
