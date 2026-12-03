import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONFIRM_SQL, asAnon, asService, asUser, closePool, createShopFixture, dbAvailable, expectDbError, getPool, resetDatabase, type Fixture } from "./harness";

const h = (t: string) => createHash("sha256").update(t).digest("hex");

/** 0193_ga4_mp: GA4 の購入をサーバーから送る（API シークレットの箱・予約の client_id・送る材料） */
describe.skipIf(!dbAvailable)("GA4 の Measurement Protocol（0193_ga4_mp）", () => {
  let f: Fixture;
  const facts = (orderId: string, shopId = f.shopId) => asService(async (c) => (await c.query<{ r: Record<string, unknown> | null }>("select ga4_order_facts($1, $2) as r", [orderId, shopId])).rows[0]!.r);
  const order = async (quote: string, customer: Record<string, unknown>) => {
    const r = await asService(async (c) => (await c.query<{ id: string }>("select reserve_stock($1, $2::jsonb, 900, $3, $4, null) as id", [f.shopId, JSON.stringify([{ sku_id: f.skuId, qty: 1 }]), quote, h("buyer@example.com")])).rows[0]!.id);
    await asService((c) => c.query("select attach_reservation_customer($1, $2, $3::jsonb)", [r, f.shopId, JSON.stringify({ customer_email: "buyer@example.com", customer_name: "山田", shipping_address: { state: "東京都" }, ...customer })]));
    const ga = (await getPool().query<{ ga_client: unknown; customer: Record<string, unknown> }>("select ga_client, customer from reservations where id = $1", [r])).rows[0]!;
    const id = await asService(async (c) => (await c.query<{ id: string }>(CONFIRM_SQL, [r, f.shopId, JSON.stringify({ payment_provider: "stripe", payment_ref: `pi_${quote}` })])).rows[0]!.id);
    return { id, ga };
  };

  beforeAll(async () => {
    await resetDatabase();
    f = await createShopFixture({ email: "mp@example.com", slug: "mp-shop", publish: true, stock: 10 });
    await getPool().query(`update shops set settings = settings || '{"modules":{"ga4":true},"analytics":{"ga4_id":"G-ABC123","mp":true,"mp_since":"2026-12-01T00:00:00Z"}}'::jsonb where id = $1`, [f.shopId]);
  });
  afterAll(closePool);

  it("client_id は予約の ga_client へ移り（customer には残さない）、送る材料に出る。氏名・メール・住所は返さない", async () => {
    const { id, ga } = await order("quote-mp-0001", { analytics: { client_id: "111.222", session_id: "1700000500" } });
    expect(ga.ga_client).toEqual({ client_id: "111.222", session_id: "1700000500" });
    expect(ga.customer).not.toHaveProperty("analytics");
    const r = (await facts(id))!;
    expect(r).toMatchObject({ number: 1001, status: "paid", measurement_id: "G-ABC123", enabled: true, mp_since: "2026-12-01T00:00:00Z", ga: { client_id: "111.222", session_id: "1700000500" }, items: [{ qty: 1 }] });
    expect(JSON.stringify(r)).not.toMatch(/buyer@example.com|山田|東京都/);
    // 形の違う値は捨てる
    const bad = await order("quote-mp-0002", { analytics: { client_id: "1.2'; drop", session_id: "x" } });
    expect(bad.ga.ga_client).toBeNull();
    const noSession = await order("quote-mp-0003", { analytics: { client_id: "3.4", session_id: "abc" } });
    expect(noSession.ga.ga_client).toEqual({ client_id: "3.4" });
    // 他のショップの id では引けない・モジュールを OFF にすると enabled が false
    const other = await createShopFixture({ email: "mp2@example.com", slug: "mp-other", publish: true, stock: 1 });
    expect(await facts(id, other.shopId)).toBeNull();
    await getPool().query(`update shops set settings = jsonb_set(settings, '{modules,ga4}', 'false') where id = $1`, [f.shopId]);
    expect(await facts(id)).toMatchObject({ enabled: false });
    await getPool().query(`update shops set settings = jsonb_set(settings, '{modules,ga4}', 'true') where id = $1`, [f.shopId]);
  });

  it("ga4_order_facts は service_role だけ。API シークレットの箱は integrations の項目で ga4_mp を保存できる", async () => {
    expect(await expectDbError(() => asAnon((c) => c.query("select ga4_order_facts(gen_random_uuid(), $1)", [f.shopId])))).toMatch(/permission denied/);
    expect(await expectDbError(() => asUser(f.ownerId, (c) => c.query("select ga4_order_facts(gen_random_uuid(), $1)", [f.shopId])))).toMatch(/permission denied/);
    await asUser(f.ownerId, (c) => c.query("select shop_secret_save($1, 'ga4_mp', 'v1.abc.def')", [f.shopId]));
    expect((await getPool().query("select secret_box from shop_secret_boxes where shop_id = $1 and purpose = 'ga4_mp'", [f.shopId])).rows).toEqual([{ secret_box: "v1.abc.def" }]);
    expect(await expectDbError(() => asUser(f.ownerId, (c) => c.query("select shop_secret_save($1, 'other', 'v1.abc.def')", [f.shopId])))).toMatch(/invalid_purpose/);
    // 運営者にも暗号文の列は読ませない
    expect(await expectDbError(() => asUser(f.ownerId, (c) => c.query("select secret_box from shop_secret_boxes")))).toMatch(/permission denied/);
    await asUser(f.ownerId, (c) => c.query("select shop_secret_save($1, 'ga4_mp', null)", [f.shopId]));
    expect((await getPool().query("select 1 from shop_secret_boxes where shop_id = $1 and purpose = 'ga4_mp'", [f.shopId])).rows).toHaveLength(0);
  });
});
