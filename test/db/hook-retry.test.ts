import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { asAnon, asUser, closePool, createAuthUser, createShopFixture, dbAvailable, expectDbError, getPool, resetDatabase, withRole, type Fixture } from "./harness";

const hash = (t: string) => createHash("sha256").update(t).digest("hex");

/** 0186: 失敗した配信を送り直す（hook_deliveries_retry）。integrations の項目の人だけ、その連携の failed だけ、監査ログ */
describe.skipIf(!dbAvailable)("失敗した配信を送り直す（0186）", () => {
  let f: Fixture;
  let other: Fixture;
  let ep: string;
  let epOff: string;
  let integ: string;
  let catalogOnly: string;
  const delivery = async (shopId: string, endpointId: string, status: string, payload: Record<string, unknown> = {}) =>
    (await getPool().query<{ id: string }>("insert into hook_deliveries (shop_id, endpoint_id, event, payload, status, attempts, last_error) values ($1, $2, 'order.paid', $3, $4::hook_delivery_status, 5, 'busy') returning id", [shopId, endpointId, JSON.stringify(payload), status])).rows[0]!.id;
  const statusOf = async (id: string) => (await getPool().query<{ status: string; attempts: number }>("select status, attempts from hook_deliveries where id = $1", [id])).rows[0]!;
  const retry = (uid: string, shopId: string, endpointId: string, ids: string[] | null) =>
    asUser(uid, async (c) => (await c.query<{ r: { retried: number; skipped: number } }>("select hook_deliveries_retry($1, $2, $3::uuid[]) as r", [shopId, endpointId, ids])).rows[0]!.r);

  beforeAll(async () => {
    await resetDatabase();
    f = await createShopFixture({ email: "hr-owner@example.com", slug: "hr-shop", publish: true });
    other = await createShopFixture({ email: "hr-other@example.com", slug: "hr-other", publish: true });
    const pool = getPool();
    ep = (await pool.query<{ id: string }>("insert into hook_endpoints (shop_id, name, url, events, enabled) values ($1, 'CRM', 'https://crm.example/hook', '{order.paid}', true) returning id", [f.shopId])).rows[0]!.id;
    epOff = (await pool.query<{ id: string }>("insert into hook_endpoints (shop_id, name, url, events, enabled) values ($1, 'OFF', 'https://off.example/hook', '{order.paid}', false) returning id", [f.shopId])).rows[0]!.id;
    const orgId = (await pool.query<{ org_id: string }>("select org_id from shops where id = $1", [f.shopId])).rows[0]!.org_id;
    integ = await createAuthUser("hr-integ@example.com");
    catalogOnly = await createAuthUser("hr-catalog@example.com");
    for (const [uid, email, perms] of [[integ, "hr-integ@example.com", ["integrations"]], [catalogOnly, "hr-catalog@example.com", ["catalog"]]] as const) {
      await asUser(f.ownerId, (c) => c.query("select org_invite($1, $2, 'member', $3::jsonb, $4)", [orgId, email, JSON.stringify([{ shop_id: f.shopId, perms }]), hash(`t-${email}`)]));
      await withRole("authenticated", { sub: uid, email }, (c) => c.query("select org_invitation_accept($1)", [hash(`t-${email}`)]));
    }
  });
  afterAll(closePool);

  it("選んだ failed の配信だけ pending に戻し回数を 0 に。届いた配信・ほかの連携・ほかのショップのものは変えない。監査ログに件数", async () => {
    const a = await delivery(f.shopId, ep, "failed");
    const b = await delivery(f.shopId, ep, "failed");
    const done = await delivery(f.shopId, ep, "delivered");
    expect(await retry(integ, f.shopId, ep, [a, done])).toEqual({ retried: 1, skipped: 0 });
    expect(await statusOf(a)).toEqual({ status: "pending", attempts: 0 });
    expect(await statusOf(b)).toMatchObject({ status: "failed" });
    expect(await statusOf(done)).toMatchObject({ status: "delivered" });
    const log = (await getPool().query<{ action: string; target_id: string; detail: { count: number }; actor_id: string }>("select action, target_id, detail, actor_id from audit_log where action = 'hook_delivery.retried' order by id desc limit 1")).rows[0]!;
    expect(log).toMatchObject({ target_id: ep, detail: { count: 1 }, actor_id: integ });
    // 選ばなければその連携の failed をすべて
    expect(await retry(f.ownerId, f.shopId, ep, null)).toEqual({ retried: 1, skipped: 0 });
    expect(await statusOf(b)).toMatchObject({ status: "pending" });
  });

  it("integrations の項目が無い人・匿名・ほかのショップの連携・止めた連携は断る。100 件まで", async () => {
    const x = await delivery(f.shopId, ep, "failed");
    expect(await expectDbError(() => retry(catalogOnly, f.shopId, ep, [x]))).toMatch(/not_permitted/);
    expect(await expectDbError(() => asAnon((c) => c.query("select hook_deliveries_retry($1, $2, null)", [f.shopId, ep])))).toMatch(/permission denied/);
    expect(await expectDbError(() => retry(other.ownerId, other.shopId, ep, [x]))).toMatch(/not_found/);
    expect(await expectDbError(() => retry(other.ownerId, f.shopId, ep, [x]))).toMatch(/not_permitted/);
    await delivery(f.shopId, epOff, "failed");
    expect(await expectDbError(() => retry(f.ownerId, f.shopId, epOff, null))).toMatch(/endpoint_disabled/);
    expect(await expectDbError(() => retry(f.ownerId, f.shopId, ep, Array.from({ length: 101 }, () => crypto.randomUUID())))).toMatch(/too_many_deliveries/);
    expect(await statusOf(x)).toMatchObject({ status: "failed" });
  });

  it("メールへ配り直し済みの配信は戻さない（skipped に数える）", async () => {
    const lineFailed = await delivery(f.shopId, ep, "failed");
    await delivery(f.shopId, ep, "delivered", { fallback_of: lineFailed });
    const r = await retry(f.ownerId, f.shopId, ep, [lineFailed]);
    expect(r).toEqual({ retried: 0, skipped: 1 });
    expect(await statusOf(lineFailed)).toMatchObject({ status: "failed" });
  });

  it("LINE を止めたときに失敗にした配信・今は受け取らない出来事は戻さない。前の結果の文は消す", async () => {
    const pool = getPool();
    const lineOff = await delivery(f.shopId, ep, "failed");
    await pool.query("update hook_deliveries set last_error = 'line_disabled: the LINE plugin was turned off' where id = $1", [lineOff]);
    const other = (await pool.query<{ id: string }>("insert into hook_deliveries (shop_id, endpoint_id, event, payload, status, attempts) values ($1, $2, 'product.updated', '{}', 'failed', 5) returning id", [f.shopId, ep])).rows[0]!.id;
    const ok = await delivery(f.shopId, ep, "failed");
    expect(await retry(f.ownerId, f.shopId, ep, [lineOff, other, ok])).toEqual({ retried: 1, skipped: 2 });
    expect(await statusOf(lineOff)).toMatchObject({ status: "failed" });
    expect(await statusOf(other)).toMatchObject({ status: "failed" });
    const r = (await pool.query<{ last_error: string | null; last_status: number | null }>("select last_error, last_status from hook_deliveries where id = $1", [ok])).rows[0]!;
    expect(r).toEqual({ last_error: null, last_status: null });
  });

  it("選ばなければ新しいものから 100 件まで", async () => {
    const pool = getPool();
    await pool.query("update hook_deliveries set status = 'delivered' where endpoint_id = $1", [ep]);
    await pool.query("insert into hook_deliveries (shop_id, endpoint_id, event, payload, status, attempts, created_at) select $1, $2, 'order.paid', '{}', 'failed', 5, now() - make_interval(secs => g) from generate_series(1, 105) g", [f.shopId, ep]);
    expect(await retry(f.ownerId, f.shopId, ep, null)).toEqual({ retried: 100, skipped: 0 });
    const left = (await pool.query<{ n: number }>("select count(*)::int as n from hook_deliveries where endpoint_id = $1 and status = 'failed'", [ep])).rows[0]!.n;
    expect(left).toBe(5);
    // 残ったのは古いもの
    const oldest = (await pool.query<{ ok: boolean }>("select min(created_at) filter (where status = 'pending') > max(created_at) filter (where status = 'failed') as ok from hook_deliveries where endpoint_id = $1", [ep])).rows[0]!.ok;
    expect(oldest).toBe(true);
  });

  it("LINE だけの知らせを送り直して、また失敗してもメールへの配り直しは 1 回だけ", async () => {
    const pool = getPool();
    const line = (await pool.query<{ id: string }>("insert into hook_endpoints (shop_id, name, url, events, enabled) values ($1, 'LINE', 'https://banto.invalid/plugins/line_buyer_notify', '{order.paid}', true) returning id", [f.shopId])).rows[0]!.id;
    await pool.query("insert into hook_endpoints (shop_id, name, url, events, enabled) values ($1, 'メール', 'https://banto.invalid/plugins/email_resend', '{order.paid}', true)", [f.shopId]);
    const d = (await pool.query<{ id: string }>("insert into hook_deliveries (shop_id, endpoint_id, event, payload, status, attempts) values ($1, $2, 'order.paid', '{\"notice_line_only\": true}', 'pending', 5) returning id", [f.shopId, line])).rows[0]!.id;
    // 失敗 → メールへ配り直し（0176 のトリガー）
    await pool.query("update hook_deliveries set status = 'failed', last_error = 'busy' where id = $1", [d]);
    const fallbacks = async () => (await pool.query<{ n: number }>("select count(*)::int as n from hook_deliveries where payload->>'fallback_of' = $1", [d])).rows[0]!.n;
    expect(await fallbacks()).toBe(1);
    // 配り直し済みなら送り直さない
    expect(await retry(f.ownerId, f.shopId, line, [d])).toEqual({ retried: 0, skipped: 1 });
    // 配り直しが無かった（メール通知が無い・受け取らない構成）なら送り直せる。また失敗しても配り直しは 1 回だけ
    await pool.query("delete from hook_deliveries where payload->>'fallback_of' = $1", [d]);
    expect(await retry(f.ownerId, f.shopId, line, [d])).toEqual({ retried: 1, skipped: 0 });
    await pool.query("update hook_deliveries set status = 'failed' where id = $1", [d]);
    expect(await fallbacks()).toBe(1);
    expect(await retry(f.ownerId, f.shopId, line, [d])).toEqual({ retried: 0, skipped: 1 });
  });
});
