import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asAnon, asService, asUser, closePool, createShopFixture, dbAvailable, getPool, resetDatabase, type Fixture } from "./harness";

/**
 * 0184: セール中の商品（通常価格のある SKU を 1 つでも持つ）。products.has_sale は SKU の文単位のトリガーが保ち、
 * banto_product_list の p_sale で絞り、product_public_facets の sale で数える
 */
describe.skipIf(!dbAvailable)("セール中の絞り込み（0184）", () => {
  let f: Fixture;
  const owner = (sql: string, params: unknown[] = []) => asUser(f.ownerId, (c) => c.query(sql, params));
  const product = async (slug: string, published = true) =>
    (await getPool().query<{ id: string }>("insert into products (shop_id, slug, name, published) values ($1, $2, $2, $3) returning id", [f.shopId, slug, published])).rows[0]!.id;
  const sku = async (productId: string, code: string, price: number, compareAt: number | null) =>
    (await getPool().query<{ id: string }>("insert into skus (shop_id, product_id, code, price_jpy, compare_at_price_jpy) values ($1, $2, $3, $4, $5) returning id", [f.shopId, productId, code, price, compareAt])).rows[0]!.id;
  const hasSale = async (id: string) => (await getPool().query<{ has_sale: boolean }>("select has_sale from products where id = $1", [id])).rows[0]!.has_sale;
  const saleList = async (extra = "") =>
    (await asAnon(async (c) => (await c.query<{ r: { items: { slug: string }[]; total: number } }>(`select product_public_list(p_shop_id => $1, p_sale => true, p_count => true${extra}) as r`, [f.shopId])).rows[0]!.r));
  const saleCount = async () => (await asAnon(async (c) => (await c.query<{ r: { sale: number } }>("select product_public_facets($1) as r", [f.shopId])).rows[0]!.r)).sale;

  beforeAll(async () => {
    await resetDatabase();
    f = await createShopFixture({ email: "sf-owner@example.com", slug: "sf-shop", publish: true });
  });
  afterAll(closePool);

  it("通常価格のある SKU を 1 つでも持つ商品だけ（いちばん安い SKU でなくても）。SKU の変更・削除で追従する", async () => {
    const a = await product("a-sale");
    await sku(a, "A-1", 3000, null);
    const a2 = await sku(a, "A-2", 4000, 5000); // いちばん安い SKU ではないがセール中
    const b = await product("b-regular");
    await sku(b, "B-1", 2000, null);
    const c = await product("c-sale");
    await sku(c, "C-1", 1000, 1500);
    await product("d-hidden", false).then((d) => sku(d, "D-1", 1000, 2000));
    expect(await hasSale(a)).toBe(true);
    expect(await hasSale(b)).toBe(false);
    const list = await saleList();
    expect(list.items.map((x) => x.slug).sort()).toEqual(["a-sale", "c-sale"]);
    expect(list.total).toBe(2);
    expect(await saleCount()).toBe(2);
    // 通常価格を外すとセール中でなくなる
    await owner("update skus set compare_at_price_jpy = null where id = $1", [a2]);
    expect(await hasSale(a)).toBe(false);
    // 付けるとセール中に
    await owner("update skus set compare_at_price_jpy = 2500 where product_id = $1", [b]);
    expect(await hasSale(b)).toBe(true);
    // SKU を消すと外れる
    await owner("delete from skus where product_id = $1", [c]);
    expect(await hasSale(c)).toBe(false);
    expect((await saleList()).items.map((x) => x.slug)).toEqual(["b-regular"]);
    expect(await saleCount()).toBe(1);
  });

  it("ほかの絞り込み・並べ替えと組み合わせる。短い検索の語もセール中で絞っていれば探す。p_sale を渡さなければ今までどおり", async () => {
    const e = await product("e-sale-cheap");
    await sku(e, "E-1", 500, 900);
    const list = await saleList(", p_sort => 'price_asc', p_price_max => 1000");
    expect(list.items.map((x) => x.slug)).toEqual(["e-sale-cheap"]);
    await expect(saleList(", p_q => 'e'")).resolves.toBeTruthy();
    const all = await asAnon(async (c) => (await c.query<{ r: { total: number } }>("select product_public_list(p_shop_id => $1, p_count => true) as r", [f.shopId])).rows[0]!.r);
    expect(all.total).toBeGreaterThan(2);
  });

  it("会員だけに見せる商品（hide）は数えず、ゲストの一覧にも出さない", async () => {
    const aud = (await getPool().query<{ id: string }>("insert into audiences (shop_id, name, condition) values ($1, 'vip', '{\"member\":true}'::jsonb) returning id", [f.shopId])).rows[0]!.id;
    const v = await product("v-vip-sale");
    await sku(v, "V-1", 1000, 3000);
    const before = await saleCount();
    await getPool().query("update products set audience_id = $1, audience_mode = 'hide' where id = $2", [aud, v]);
    expect(await saleCount()).toBe(before - 1);
    expect((await saleList()).items.map((x) => x.slug)).not.toContain("v-vip-sale");
  });

  it("SKU を別の商品へ付け替えると両方を引き直す", async () => {
    const from = await product("m-from");
    const to = await product("m-to");
    const k = await sku(from, "M-1", 1000, 2000);
    await sku(to, "M-2", 1500, null);
    expect([await hasSale(from), await hasSale(to)]).toEqual([true, false]);
    await getPool().query("update skus set product_id = $1 where id = $2", [to, k]);
    expect([await hasSale(from), await hasSale(to)]).toEqual([false, true]);
  });

  it("会員の一覧（product_member_list）も p_sale で絞り、会員の条件の商品も含める", async () => {
    const aud = (await getPool().query<{ id: string }>("select id from audiences where shop_id = $1 and name = 'vip'", [f.shopId])).rows[0]!.id;
    expect(aud).toBeTruthy();
    const cid = (await getPool().query<{ id: string }>("insert into customers (shop_id, email) values ($1, 'sale-m@example.com') returning id", [f.shopId])).rows[0]!.id;
    const sid = await asService(async (c) => (await c.query<{ r: string }>("select member_session_start($1, $2, 0, 'web', 'x', 3600) as r", [f.shopId, cid])).rows[0]!.r);
    const r = await asService(async (c) => (await c.query<{ r: { items: { slug: string }[] } }>("select product_member_list(p_shop_id => $1, p_customer_id => $2, p_epoch => 0, p_session_id => $3, p_sale => true, p_limit => 100) as r", [f.shopId, cid, sid])).rows[0]!.r);
    const slugs = r.items.map((x) => x.slug);
    expect(slugs).toContain("v-vip-sale");
    expect(slugs).not.toContain("a-sale");
  });
});
