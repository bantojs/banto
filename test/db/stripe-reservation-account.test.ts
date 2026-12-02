import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asAnon, asService, asUser, closePool, createShopFixture, dbAvailable, expectDbError, getPool, resetDatabase, type Fixture } from "./harness";

/** 0189: Stripe Connect の決済ページを作ったアカウントを予約に残す（書くのは未確定でまだ無い予約だけ・service_role だけ） */
describe.skipIf(!dbAvailable)("予約の Stripe のアカウント（0189）", () => {
  let f: Fixture;
  const reserve = () =>
    asService(async (c) => (await c.query<{ id: string }>("select reserve_stock($1, $2::jsonb, 900, null, null, null) as id", [f.shopId, JSON.stringify([{ sku_id: f.skuId, qty: 1 }])])).rows[0]!.id);
  const set = (id: string, account: string, shop = f.shopId) =>
    asService(async (c) => (await c.query<{ r: boolean }>("select reservation_set_stripe_account($1, $2, $3) as r", [id, shop, account])).rows[0]!.r);
  const get = (id: string, shop = f.shopId) =>
    asService(async (c) => (await c.query<{ r: string | null }>("select reservation_stripe_account($1, $2) as r", [id, shop])).rows[0]!.r);

  beforeAll(async () => {
    await resetDatabase();
    f = await createShopFixture({ email: "sra@example.com", slug: "sra-shop", publish: true, stock: 10 });
  });
  afterAll(closePool);

  it("未確定の予約に 1 回だけ残せる（付け替えさせない）。ほかのショップの ID では読めず書けない", async () => {
    const id = await reserve();
    expect(await get(id)).toBe(null);
    expect(await set(id, "acct_1AbC")).toBe(true);
    expect(await set(id, "acct_other")).toBe(false);
    expect(await get(id)).toBe("acct_1AbC");
    const other = await createShopFixture({ email: "sra2@example.com", slug: "sra-shop2", publish: true, stock: 1 });
    expect(await get(id, other.shopId)).toBe(null);
    expect(await set(id, "acct_x", other.shopId)).toBe(false);
  });

  it("解放・確定した予約には書けない。形の違う値は断る", async () => {
    const id = await reserve();
    await asService((c) => c.query("select release_reservation($1, $2)", [id, f.shopId]));
    expect(await set(id, "acct_late")).toBe(false);
    const id2 = await reserve();
    expect(await expectDbError(() => set(id2, "not-an-account"))).toMatch(/stripe_account/);
    expect(await get(id2)).toBe(null);
  });

  it("service_role だけが呼べる", async () => {
    const id = await reserve();
    for (const run of [asAnon, (fn: Parameters<typeof asUser>[1]) => asUser(f.ownerId, fn)]) {
      expect(await expectDbError(() => run((c) => c.query("select reservation_set_stripe_account($1, $2, 'acct_1')", [id, f.shopId])))).toMatch(/service_role only|permission denied/);
      expect(await expectDbError(() => run((c) => c.query("select reservation_stripe_account($1, $2)", [id, f.shopId])))).toMatch(/service_role only|permission denied/);
    }
    expect((await getPool().query("select stripe_account from reservations where id = $1", [id])).rows[0].stripe_account).toBe(null);
  });
});
