import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asAnon, asService, closePool, createShopFixture, dbAvailable, expectDbError, getPool, resetDatabase, type Fixture } from "./harness";

/** 0185: 会員のカートの画像（product_member_images）。見せる商品は product_member_skus と同じ */
describe.skipIf(!dbAvailable)("会員のカートの画像（0185）", () => {
  let a: Fixture;
  let vip: string;
  let goldCid: string;
  let silverCid: string;
  let goldSid: string;
  let silverSid: string;
  const svc = <T>(sql: string, args: unknown[]) => asService(async (c) => (await c.query<{ r: T }>(sql, args)).rows[0]!.r);
  const images = (cid: string, sid: string, ids: string[]) =>
    svc<{ product_id: string; storage_key: string }[]>("select product_member_images($1, $2, 0, $3, $4::uuid[]) as r", [a.shopId, cid, sid, ids]);

  beforeAll(async () => {
    await resetDatabase();
    a = await createShopFixture({ email: "mci@example.com", slug: "mci", publish: true, stock: 5 });
    const pool = getPool();
    await pool.query("update shops set settings = jsonb_build_object('members_enabled', true, 'modules', jsonb_build_object('audiences', true), 'customer_fields', $2::jsonb) where id = $1", [a.shopId, JSON.stringify([{ key: "rank", label: "ランク", type: "select", options: ["gold", "silver"] }])]);
    const gold = (await pool.query<{ id: string }>("insert into audiences (shop_id, name, condition) values ($1, 'ゴールド', $2) returning id", [a.shopId, JSON.stringify({ all: [{ member: true }, { attr: "rank", in: ["gold"] }] })])).rows[0]!.id;
    vip = (await pool.query<{ id: string }>("insert into products (shop_id, slug, name, published, audience_id, audience_mode) values ($1, 'vip', 'VIP', true, $2, 'hide') returning id", [a.shopId, gold])).rows[0]!.id;
    for (const [pid, key, order] of [[vip, "vip-2", 1], [vip, "vip-1", 0], [a.productId, "tee-1", 0]] as const) {
      await pool.query("insert into product_images (shop_id, product_id, storage_key, sort_order) values ($1, $2, $3, $4)", [a.shopId, pid, `products/${a.shopId}/${key}.webp`, order]);
    }
    goldCid = (await pool.query<{ id: string }>("insert into customers (shop_id, email, attributes) values ($1, 'g@example.com', '{\"rank\":\"gold\"}') returning id", [a.shopId])).rows[0]!.id;
    silverCid = (await pool.query<{ id: string }>("insert into customers (shop_id, email, attributes) values ($1, 's@example.com', '{\"rank\":\"silver\"}') returning id", [a.shopId])).rows[0]!.id;
    goldSid = await svc<string>("select member_session_start($1, $2, 0, 'web', 'x', 3600) as r", [a.shopId, goldCid]);
    silverSid = await svc<string>("select member_session_start($1, $2, 0, 'web', 'x', 3600) as r", [a.shopId, silverCid]);
  });
  afterAll(closePool);

  it("合う会員には見せない商品の画像も（並び順で）。合わない会員・取り消したセッションには返さない", async () => {
    const keys = (rows: { storage_key: string }[]) => rows.map((r) => r.storage_key.split("/").pop());
    expect(keys(await images(goldCid, goldSid, [vip, a.productId]))).toEqual(expect.arrayContaining(["vip-1.webp", "vip-2.webp", "tee-1.webp"]));
    expect(keys((await images(goldCid, goldSid, [vip])))).toEqual(["vip-1.webp", "vip-2.webp"]);
    expect(keys(await images(silverCid, silverSid, [vip, a.productId]))).toEqual(["tee-1.webp"]);
    await getPool().query("update member_sessions set revoked_at = now() where id = $1", [goldSid]);
    expect(keys(await images(goldCid, goldSid, [vip, a.productId]))).toEqual(["tee-1.webp"]);
  });

  it("service_role だけ。商品は 100 まで", async () => {
    expect(await expectDbError(() => asAnon((c) => c.query("select product_member_images($1, $2, 0, $3, $4::uuid[])", [a.shopId, goldCid, goldSid, [vip]])))).toMatch(/permission denied/);
    const many = Array.from({ length: 101 }, () => crypto.randomUUID());
    expect(await expectDbError(() => images(goldCid, goldSid, many))).toMatch(/too_many_products/);
  });

  it("ほかのショップの商品は返さない。ids が null なら空", async () => {
    const b = await createShopFixture({ email: "mci-b@example.com", slug: "mci-b", publish: true, stock: 1 });
    await getPool().query("insert into product_images (shop_id, product_id, storage_key, sort_order) values ($1, $2, 'products/b/x.webp', 0)", [b.shopId, b.productId]);
    expect(await images(silverCid, silverSid, [b.productId])).toEqual([]);
    expect(await svc<unknown[]>("select product_member_images($1, $2, 0, $3, null) as r", [a.shopId, silverCid, silverSid])).toEqual([]);
  });
});
