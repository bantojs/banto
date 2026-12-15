import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, closePool, dbAvailable, expectDbError, createShopFixture, getPool, resetDatabase, type Fixture } from "./harness";

type J = Record<string, unknown>;

/**
 * 0195_security_hardening_7: 守りの締め直し 7（v0.14.0 のコードとセキュリティの見直し）。
 * - 運営者が積む hooks から notice_mail_only も外す
 * - 0 円の注文の支払い方法の手数料は 0（KOMOJU に手数料のあるショップでも 100% 引きの注文を確定できる）
 * - 会員のメールアドレスの変更の記録は 2 日で消す
 * - 注文の JSON・会員のクーポンを組み立てる関数は service_role からも直接は呼べない
 */
describe.skipIf(!dbAvailable)("セキュリティの締め直し 7（0195_security_hardening_7）", () => {
  let f: Fixture;
  let price: number;

  async function reserve(opts: { shipping?: number; method?: string } = {}): Promise<string> {
    const resId = await asService(async (c) => (await c.query<{ id: string }>("select reserve_stock($1, $2::jsonb) as id", [f.shopId, JSON.stringify([{ sku_id: f.skuId, qty: 1 }])])).rows[0]!.id);
    await asService((c) =>
      c.query("select attach_reservation_customer($1, $2, $3::jsonb)", [
        resId,
        f.shopId,
        JSON.stringify({ customer_email: "buyer7@example.com", customer_name: "買い手", shipping_address: {}, shipping_jpy: opts.shipping ?? 500, ...(opts.method ? { payment_method: opts.method } : {}) }),
      ]),
    );
    return resId;
  }
  const confirm = (resId: string, order: J) =>
    asService(async (c) => (await c.query<{ id: string }>("select confirm_reservation($1, $2, $3::jsonb) as id", [resId, f.shopId, JSON.stringify({ currency: "jpy", payment_ref: `pay_${resId}`, ...order })])).rows[0]!.id);

  beforeAll(async () => {
    await resetDatabase();
    f = await createShopFixture({ email: "h7-owner@example.com", slug: "h7-shop", publish: true, stock: 20 });
    price = (await getPool().query<{ price_jpy: number }>("select price_jpy from skus where id = $1", [f.skuId])).rows[0]!.price_jpy;
  });
  afterAll(closePool);

  it("運営者が積む order.shipped から notice_mail_only を外す（service_role はそのまま）", async () => {
    const order = await confirm(await reserve(), { payment_provider: "stripe", amount_paid_jpy: price + 500 });
    await asUser(f.ownerId, (c) => c.query("insert into hook_endpoints (shop_id, name, url, events) values ($1, 'crm', 'https://crm.example/h', '{order.shipped}')", [f.shopId]));
    await getPool().query("delete from hook_deliveries");
    await asUser(f.ownerId, (c) => c.query("select enqueue_hook($1, 'order.shipped', $2::jsonb)", [f.shopId, JSON.stringify({ order_id: order, notice_mail_only: true, notice_line_only: true })]));
    const rows = (await getPool().query<{ payload: J }>("select payload from hook_deliveries where event = 'order.shipped'")).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload["notice_mail_only"]).toBeUndefined();
    expect(rows[0]!.payload["notice_line_only"]).toBeUndefined();
  });

  it("0 円の注文: KOMOJU の種類を選んでも手数料は 0 として確かめ、決済なしで確定できる", async () => {
    await getPool().query("update shops set settings = settings || $2::jsonb where id = $1", [f.shopId, JSON.stringify({ payment_fees: { konbini: { fee_type: "flat", fee_jpy: 220 }, bank_transfer: { fee_type: "tiers", fee_tiers: [{ upto: 100000, fee: 330 }] } } })]);
    for (const method of ["komoju:konbini", "komoju:bank_transfer"]) {
      const res = await reserve({ shipping: 0, method });
      await getPool().query("update reservations set discount_jpy = $2 where id = $1", [res, price]);
      expect(await asService(async (c) => (await c.query<{ fee: number }>("select reservation_payment_fee_check($1, $2) as fee", [res, f.shopId])).rows[0]!.fee)).toBe(0);
      const order = await confirm(res, { payment_provider: "free", payment_ref: `free-${res}`, amount_paid_jpy: 0 });
      expect((await getPool().query<{ total_jpy: number; fee_jpy: number }>("select total_jpy, fee_jpy from orders where id = $1", [order])).rows[0]).toMatchObject({ total_jpy: 0, fee_jpy: 0 });
    }
    // 0 円でない注文は今までどおり決まりの額
    const paid = await reserve({ method: "komoju:konbini" });
    expect(await expectDbError(() => asService((c) => c.query("select reservation_payment_fee_check($1, $2)", [paid, f.shopId])))).toMatch(/amount_mismatch/);
  });

  it("メールアドレスの変更の記録は 2 日を過ぎたら member_login_cleanup で消す", async () => {
    const cid = (await getPool().query<{ id: string }>("insert into customers (shop_id, email) values ($1, 'mover7@example.com') returning id", [f.shopId])).rows[0]!.id;
    const ins = (age: string) =>
      getPool().query(
        "insert into member_email_changes (shop_id, customer_id, new_email, code_hash, session_id, epoch, created_at, expires_at) values ($1, $2, 'new7@example.com', repeat('a', 64), gen_random_uuid(), 0, now() - $3::interval, now())",
        [f.shopId, cid, age],
      );
    await ins("3 days");
    await ins("1 hour");
    await asService((c) => c.query("select member_login_cleanup()"));
    expect((await getPool().query<{ n: number }>("select count(*)::int as n from member_email_changes where customer_id = $1", [cid])).rows[0]!.n).toBe(1);
  });

  it("注文の JSON・個人情報の判定・会員のクーポンを組み立てる関数は、どのロールからも直接は呼べない", async () => {
    const fns = (await getPool().query<{ fn: string }>("select p.oid::regprocedure::text as fn from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname in ('api_order_json', 'banto_order_pii', 'banto_customer_coupon_grants')")).rows.map((r) => r.fn);
    expect(fns.length).toBeGreaterThanOrEqual(3);
    for (const fn of fns) {
      for (const role of ["anon", "authenticated", "service_role"]) {
        const ok = (await getPool().query<{ ok: boolean }>("select has_function_privilege($1, $2, 'execute') as ok", [role, fn])).rows[0]!.ok;
        expect([fn, role, ok]).toEqual([fn, role, false]);
      }
    }
  });
});
