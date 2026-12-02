import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONFIRM_SQL, asAnon, asService, asUser, closePool, createAuthUser, createShopFixture, dbAvailable, expectDbError, getPool, resetDatabase, type Fixture } from "./harness";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

type Item = { id: string; code: string; status: string; state: string; campaign: { id: string; name: string; active: boolean }; expires_at: string | null; order: { id: string; number: number } | null };
type Page = { items: Item[]; next: { created_at: string; id: string } | null };

/** 0191: 会員ごとの発行済みのクーポン（管理画面の customer_coupon_grants と AI 用 API の api_customer_coupons） */
describe.skipIf(!dbAvailable)("会員ごとの発行済みのクーポン（0191）", () => {
  let a: Fixture;
  let b: Fixture;
  let orgId: string;
  let cid: string;
  let other: string;
  let active: string;
  let stopped: string;
  let orderNumber: number;
  const grant = (campaign: string, code: string, fields: Record<string, unknown> = {}, customer = cid, shop = a.shopId) =>
    getPool()
      .query<{ id: string }>(
        `insert into coupon_grants (shop_id, campaign_id, code, customer_id, status, expires_at, reservation_id, used_at, created_at)
         values ($1, $2, $3, $4, coalesce($5, 'available'), $6, $7, $8, coalesce($9, now())) returning id`,
        [shop, campaign, code, customer, fields["status"] ?? null, fields["expires_at"] ?? null, fields["reservation_id"] ?? null, fields["used_at"] ?? null, fields["created_at"] ?? null],
      )
      .then((r) => r.rows[0]!.id);
  const adminList = (uid: string, opts: { limit?: number; before?: unknown; customer?: string; shop?: string } = {}) =>
    asUser(uid, async (c) => (await c.query<{ r: Page }>("select customer_coupon_grants($1, $2, $3, $4) as r", [opts.shop ?? a.shopId, opts.customer ?? cid, opts.limit ?? 50, opts.before === undefined ? null : JSON.stringify(opts.before)])).rows[0]!.r);
  const member = async (email: string, perms: string[]) => {
    const uid = await createAuthUser(email);
    await getPool().query("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [orgId, uid]);
    await getPool().query("insert into org_member_shops (org_id, user_id, shop_id, perms) values ($1, $2, $3, $4)", [orgId, uid, a.shopId, perms]);
    return uid;
  };
  const token = (uid: string, scopes: string[], shop = a.shopId) => {
    const raw = `banto_${randomBytes(32).toString("base64url")}`;
    const hash = sha(raw);
    return asUser(uid, (c) => c.query("insert into api_tokens (shop_id, owner_id, name, token_hash, prefix, scopes) values ($1, $2, 't', $3, $4, $5)", [shop, uid, hash, raw.slice(0, 12), scopes])).then(() => hash);
  };
  const apiList = (hash: string, customer = cid) => asService(async (c) => (await c.query<{ r: Page }>("select api_customer_coupons($1, $2) as r", [hash, customer])).rows[0]!.r);

  beforeAll(async () => {
    await resetDatabase();
    a = await createShopFixture({ email: "ccg-a@example.com", slug: "ccg-a", publish: true, stock: 5 });
    b = await createShopFixture({ email: "ccg-b@example.com", slug: "ccg-b", publish: true, stock: 5 });
    const pool = getPool();
    for (const s of [a, b]) await pool.query(`update shops set settings = settings || '{"modules":{"coupons":true},"members_enabled":true}'::jsonb where id = $1`, [s.shopId]);
    orgId = (await pool.query<{ org_id: string }>("select org_id from shops where id = $1", [a.shopId])).rows[0]!.org_id;
    cid = (await pool.query<{ id: string }>("insert into customers (shop_id, email) values ($1, 'm@example.com') returning id", [a.shopId])).rows[0]!.id;
    other = (await pool.query<{ id: string }>("insert into customers (shop_id, email) values ($1, 'o@example.com') returning id", [a.shopId])).rows[0]!.id;
    active = (await pool.query<{ id: string }>("insert into coupon_campaigns (shop_id, name, kind, value) values ($1, 'お礼', 'fixed', 100) returning id", [a.shopId])).rows[0]!.id;
    stopped = (await pool.query<{ id: string }>("insert into coupon_campaigns (shop_id, name, kind, value, active) values ($1, '止めた', 'percent', 10, false) returning id", [a.shopId])).rows[0]!.id;
    // 使った 1 枚は注文に結ぶ
    const res = await asService(async (c) => (await c.query<{ id: string }>("select reserve_stock($1, $2::jsonb, 900, null, null, null) as id", [a.shopId, JSON.stringify([{ sku_id: a.skuId, qty: 1 }])])).rows[0]!.id);
    const orderId = await asService(async (c) => (await c.query<{ id: string }>(CONFIRM_SQL, [res, a.shopId, JSON.stringify({ payment_provider: "stripe", payment_ref: "pi_ccg" })])).rows[0]!.id);
    orderNumber = (await pool.query<{ number: number }>("select number from orders where id = $1", [orderId])).rows[0]!.number;
    const t = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
    await grant(active, "USED1", { status: "used", reservation_id: res, used_at: t(5), created_at: t(60) });
    await grant(active, "REV1", { status: "revoked", created_at: t(50) });
    await grant(active, "OLD1", { expires_at: t(1), created_at: t(40) });
    await grant(stopped, "STOP1", { created_at: t(30) });
    await grant(active, "OK1", { expires_at: new Date(Date.now() + 86400_000).toISOString(), created_at: t(20) });
    await grant(active, "OTHER1", { created_at: t(10) }, other);
  });
  afterAll(closePool);

  it("状態を問わず新しい順。期限切れ・キャンペーンが止まったものは見分けがつく。使ったものは注文に結ぶ。ほかの会員のものは出ない", async () => {
    const r = await adminList(a.ownerId);
    expect(r.items.map((i) => [i.code, i.state])).toEqual([
      ["OK1", "available"],
      ["STOP1", "inactive"],
      ["OLD1", "expired"],
      ["REV1", "revoked"],
      ["USED1", "used"],
    ]);
    expect(r.items[1]!.campaign).toMatchObject({ name: "止めた", active: false });
    expect(r.items[4]!.order).toMatchObject({ number: orderNumber });
    expect(r.items[0]!.order).toBe(null);
    expect(r.next).toBe(null);
  });

  it("ページ送り（キーセット）。形の違うカーソルは断る", async () => {
    const p1 = await adminList(a.ownerId, { limit: 2 });
    expect(p1.items.map((i) => i.code)).toEqual(["OK1", "STOP1"]);
    const p2 = await adminList(a.ownerId, { limit: 2, before: p1.next });
    expect(p2.items.map((i) => i.code)).toEqual(["OLD1", "REV1"]);
    const p3 = await adminList(a.ownerId, { limit: 2, before: p2.next });
    expect(p3.items.map((i) => i.code)).toEqual(["USED1"]);
    expect(p3.next).toBe(null);
    expect(await expectDbError(() => adminList(a.ownerId, { before: { created_at: "x", id: "y" } }))).toMatch(/invalid_cursor/);
  });

  it("読めるのは項目 customers。注文の番号は項目 orders もある人だけ。ほかのショップの持ち主・匿名は読めない", async () => {
    const support = await member("ccg-cs@example.com", ["customers"]);
    const r = await adminList(support);
    expect(r.items).toHaveLength(5);
    expect(r.items.find((i) => i.code === "USED1")!.order).toBe(null);
    const both = await member("ccg-cs2@example.com", ["customers", "orders"]);
    expect((await adminList(both)).items.find((i) => i.code === "USED1")!.order).toMatchObject({ number: orderNumber });
    const marketer = await member("ccg-mkt@example.com", ["marketing"]);
    expect(await expectDbError(() => adminList(marketer))).toMatch(/shop_not_found/);
    expect(await expectDbError(() => adminList(b.ownerId))).toMatch(/shop_not_found/);
    expect(await expectDbError(() => asAnon((c) => c.query("select customer_coupon_grants($1, $2)", [a.shopId, cid])))).toMatch(/permission denied/);
    // 別のショップの id で引いても、そのショップの会員でなければ空
    expect((await adminList(b.ownerId, { shop: b.shopId })).items).toEqual([]);
  });

  it("AI 用 API: coupons:read で読める。注文は orders:read もあるときだけ。ほかのショップの会員は not_found、モジュールが OFF なら module_disabled", async () => {
    const r = await apiList(await token(a.ownerId, ["coupons:read"]));
    expect(r.items.map((i) => i.state)).toEqual(["available", "inactive", "expired", "revoked", "used"]);
    expect(r.items[4]!.order).toBe(null);
    expect((await apiList(await token(a.ownerId, ["coupons:read", "orders:read"]))).items[4]!.order).toMatchObject({ number: orderNumber });
    expect(await expectDbError(async () => apiList(await token(a.ownerId, ["customers:read"])))).toMatch(/unauthorized|scope/);
    const bTok = await token(b.ownerId, ["coupons:read"], b.shopId);
    expect(await expectDbError(() => apiList(bTok))).toMatch(/not_found/);
    await getPool().query(`update shops set settings = settings || '{"modules":{"coupons":false}}'::jsonb where id = $1`, [a.shopId]);
    try {
      expect(await expectDbError(async () => apiList(await token(a.ownerId, ["coupons:read"])))).toMatch(/module_disabled/);
    } finally {
      await getPool().query(`update shops set settings = settings || '{"modules":{"coupons":true}}'::jsonb where id = $1`, [a.shopId]);
    }
    expect(await expectDbError(() => asUser(a.ownerId, (c) => c.query("select api_customer_coupons('x', $1)", [cid])))).toMatch(/permission denied/);
  });
});
