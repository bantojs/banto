import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asAnon, asUser, closePool, createShopFixture, dbAvailable, expectDbError, getPool, resetDatabase, type Fixture } from "./harness";

/**
 * 0187: 商品の独自項目で一覧を絞る（p_attrs）と件数（product_public_facets の attrs）。
 * 使えるのは定義で filter の印を付けた公開の選択肢の項目だけ。同じ鍵はどれか、鍵どうしはすべて
 */
describe.skipIf(!dbAvailable)("独自項目の絞り込み（0187）", () => {
  let f: Fixture;
  const defs = [
    { key: "season", label: "シーズン", type: "select", options: ["26SS", "25AW"], public: true, filter: true },
    { key: "material", label: "素材", type: "select", options: ["綿", "麻"], public: true, filter: true },
    { key: "memo", label: "メモ", type: "text", public: false },
  ];
  const owner = (sql: string, params: unknown[] = []) => asUser(f.ownerId, (c) => c.query(sql, params));
  const add = async (slug: string, attributes: Record<string, string>, published = true) =>
    (await getPool().query<{ id: string }>("insert into products (shop_id, slug, name, published, attributes) values ($1, $2, $2, $3, $4) returning id", [f.shopId, slug, published, JSON.stringify(attributes)])).rows[0]!.id;
  const list = async (attrs: unknown) =>
    (await asAnon(async (c) => (await c.query<{ r: { items: { slug: string }[] } }>("select product_public_list(p_shop_id => $1, p_attrs => $2::jsonb, p_limit => 100) as r", [f.shopId, JSON.stringify(attrs)])).rows[0]!.r)).items.map((x) => x.slug).sort();
  const facets = async () => (await asAnon(async (c) => (await c.query<{ r: { attrs: { key: string; value: string; count: number }[] } }>("select product_public_facets($1) as r", [f.shopId])).rows[0]!.r)).attrs;
  const consistent = async () => {
    const read = async () => (await getPool().query("select kind, key, count from product_facets where shop_id = $1 and kind = 'attr' order by 2", [f.shopId])).rows;
    const before = await read();
    await getPool().query("select banto_product_facets_rebuild($1, 'attr')", [f.shopId]);
    expect(await read()).toEqual(before);
  };

  beforeAll(async () => {
    await resetDatabase();
    f = await createShopFixture({ email: "af@example.com", slug: "af-shop", publish: true });
    await getPool().query("update shops set settings = settings || jsonb_build_object('product_fields', $2::jsonb) where id = $1", [f.shopId, JSON.stringify(defs)]);
  });
  afterAll(closePool);

  it("同じ鍵はどれか、鍵どうしはすべて。件数は値ごと、商品の変更・非公開・削除で追従する", async () => {
    await add("a", { season: "26SS", material: "綿" });
    const b = await add("b", { season: "26SS", material: "麻" });
    await add("c", { season: "25AW", material: "綿" });
    await add("hidden", { season: "26SS" }, false);
    expect(await list({ season: ["26SS"] })).toEqual(["a", "b"]);
    expect(await list({ season: ["26SS", "25AW"] })).toEqual(["a", "b", "c"]);
    expect(await list({ season: ["26SS"], material: ["綿"] })).toEqual(["a"]);
    expect(await facets()).toEqual([
      { key: "material", value: "綿", count: 2 },
      { key: "material", value: "麻", count: 1 },
      { key: "season", value: "26SS", count: 2 },
      { key: "season", value: "25AW", count: 1 },
    ]);
    await owner("update products set attributes = jsonb_build_object('season', '25AW') where id = $1", [b]);
    expect(await list({ season: ["26SS"] })).toEqual(["a"]);
    await owner("delete from products where id = $1", [b]);
    expect((await facets()).find((x) => x.value === "麻")).toBeUndefined();
    await consistent();
  });

  it("印の無い項目・非公開の項目・知らない鍵・多すぎる条件は断る", async () => {
    await add("d", { memo: "secret" });
    const err = (attrs: unknown) => expectDbError(() => list(attrs));
    expect(await err({ memo: ["secret"] })).toMatch(/invalid_attr_filter/);
    expect(await err({ nope: ["x"] })).toMatch(/invalid_attr_filter/);
    expect(await err({ season: [] })).toMatch(/invalid_attr_filter/);
    expect(await err({ season: Array.from({ length: 11 }, (_, i) => `v${i}`) })).toMatch(/invalid_attr_filter/);
    // 非公開の項目は件数にも出さない
    expect((await facets()).some((x) => x.key === "memo")).toBe(false);
  });

  it("定義の印を付け替えると、そのショップの件数を数え直す", async () => {
    const without = defs.map((d) => (d.key === "material" ? { ...d, filter: false } : d));
    await owner("update shops set settings = settings || jsonb_build_object('product_fields', $2::jsonb) where id = $1", [f.shopId, JSON.stringify(without)]);
    expect((await facets()).some((x) => x.key === "material")).toBe(false);
    expect(await expectDbError(() => list({ material: ["綿"] }))).toMatch(/invalid_attr_filter/);
    await owner("update shops set settings = settings || jsonb_build_object('product_fields', $2::jsonb) where id = $1", [f.shopId, JSON.stringify(defs)]);
    expect((await facets()).some((x) => x.key === "material")).toBe(true);
    await consistent();
  });

  it("AI 用 API の定義の形: filter は公開の選択肢の項目だけ", async () => {
    const norm = (p: unknown) => getPool().query("select banto_field_defs_norm($1::jsonb, 'product') as r", [JSON.stringify(p)]);
    expect((await norm([{ key: "s", type: "select", options: ["a"], filter: true }])).rows[0].r).toEqual([{ key: "s", label: "s", type: "select", options: ["a"], public: true, filter: true }]);
    expect(await expectDbError(() => norm([{ key: "s", type: "text", filter: true }]))).toMatch(/invalid_fields:1:filter/);
    expect(await expectDbError(() => norm([{ key: "s", type: "select", public: false, filter: true }]))).toMatch(/invalid_fields:1:filter/);
    expect(await expectDbError(() => getPool().query("select banto_field_defs_norm($1::jsonb, 'customer')", [JSON.stringify([{ key: "s", type: "select", filter: true }])]))).toMatch(/invalid_fields:1:filter/);
  });
});
