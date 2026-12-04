import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, closePool, createShopFixture, dbAvailable, expectDbError, getPool, resetDatabase, withRole, type Fixture } from "./harness";

const sha = (t: string) => createHash("sha256").update(t).digest("hex");

/**
 * 0194_line_member_prefs（メンテナの決定 2026-12-04、docs/line.md）:
 *   A. LINE の友だちの状態（customers.line_friend）: 書くのは Worker の確かめ（member_line_friend_record）と line:send の結果のトリガー。
 *      LINE の結びつき・ショップのトークンが無くなったら分からない（null）に戻す
 *   B. お知らせを「メールだけ」: メールで確かに送れるときだけ notice_mail_only の印。LINE で購入者に知らせるは印のある知らせを送らない
 *   C. LINE の案内の同意（customers.line_marketing_consent）: null は送る、true は本人だけ、false はだれからでも。断った会員への line:send は declined（月の数に入れない）
 */
describe.skipIf(!dbAvailable)("LINE の会員の設定（0194）", () => {
  let f: Fixture;
  let member: string;
  let order: string;
  let request: string;
  let lineEp: string;
  let mailEp: string;
  let tok: string;
  const LINE_URL = "https://banto.invalid/plugins/line_buyer_notify";
  const MAIL_URL = "https://banto.invalid/plugins/email_resend";
  const svc = <T>(sql: string, args: unknown[]) => asService(async (c) => (await c.query<{ r: T }>(sql, args)).rows[0]!.r);
  const rpc = <T = unknown>(fn: string, args: unknown[]) => svc<T>(`select ${fn}(${args.map((_, i) => `$${i + 1}`).join(", ")}) as r`, args);
  const cust = async () => (await getPool().query<Record<string, unknown>>("select * from customers where id = $1", [member])).rows[0]!;
  const mark = async (event: string, payload: Record<string, unknown>) => {
    await rpc("enqueue_hook", [f.shopId, event, payload]);
    return (await getPool().query<{ payload: Record<string, unknown> }>("select payload from hook_deliveries where shop_id = $1 and event = $2 order by created_at desc, id desc limit 1", [f.shopId, event])).rows[0]!.payload;
  };

  beforeAll(async () => {
    await resetDatabase();
    f = await createShopFixture({ email: "lmp-owner@example.com", slug: "lmp-shop", publish: true });
    const pool = getPool();
    member = (await pool.query<{ id: string }>("insert into customers (shop_id, email, name) values ($1, 'm@example.com', '会員') returning id", [f.shopId])).rows[0]!.id;
    order = (await pool.query<{ id: string }>(
      "insert into orders (shop_id, number, status, total_jpy, shipping_jpy, customer_email, customer_name, payment_provider, payment_ref, customer_id) values ($1, 1001, 'paid', 100, 0, 'm@example.com', '会員', 'stripe', 'pi_1', $2) returning id",
      [f.shopId, member],
    )).rows[0]!.id;
    const orgId = (await pool.query<{ org_id: string }>("select org_id from shops where id = $1", [f.shopId])).rows[0]!.org_id;
    const store = (await pool.query<{ id: string }>("insert into stores (org_id, name) values ($1, '本店') returning id", [orgId])).rows[0]!.id;
    request = (await pool.query<{ id: string }>("insert into tryon_requests (shop_id, store_id, number, customer_email, customer_name, customer_id) values ($1, $2, 1, 'm@example.com', '会員', $3) returning id", [f.shopId, store, member])).rows[0]!.id;
    lineEp = (await pool.query<{ id: string }>("insert into hook_endpoints (shop_id, name, url, events) values ($1, 'LINE', $2, '{order.paid,order.shipped,tryon.requested}') returning id", [f.shopId, LINE_URL])).rows[0]!.id;
    mailEp = (await pool.query<{ id: string }>("insert into hook_endpoints (shop_id, name, url, events) values ($1, 'メール', $2, '{order.paid,order.shipped,tryon.requested}') returning id", [f.shopId, MAIL_URL])).rows[0]!.id;
    const raw = `banto_${randomBytes(32).toString("base64url")}`;
    tok = sha(raw);
    await asUser(f.ownerId, (c) => c.query("insert into api_tokens (shop_id, owner_id, name, token_hash, prefix, scopes) values ($1, $2, 't', $3, $4, $5)", [f.shopId, f.ownerId, tok, raw.slice(0, 12), ["line:send", "customers:read", "customers:write"]]));
  });
  afterAll(closePool);

  describe("A. 友だちの状態", () => {
    it("LINE と結びついていない会員には書かない。結びついたら書け、line:send の結果でも変わる", async () => {
      expect(await rpc<boolean>("member_line_friend_record", [f.shopId, member, true])).toBe(false);
      await getPool().query("insert into member_identities (shop_id, provider, subject, customer_id) values ($1, 'line', 'U-lmp', $2)", [f.shopId, member]);
      expect(await rpc<boolean>("member_line_friend_record", [f.shopId, member, true])).toBe(true);
      expect(await cust()).toMatchObject({ line_friend: true });
      expect((await cust())["line_friend_checked_at"]).not.toBeNull();
      const b = await rpc<Record<string, unknown>>("api_line_message_begin", [tok, member, "key-friend-01"]);
      await rpc("api_line_message_finish", [tok, b["id"], "not_friend"]);
      expect((await cust())["line_friend"]).toBe(false);
      const b2 = await rpc<Record<string, unknown>>("api_line_message_begin", [tok, member, "key-friend-02"]);
      await rpc("api_line_message_finish", [tok, b2["id"], "sent"]);
      expect((await cust())["line_friend"]).toBe(true);
    });

    it("関数は service_role だけ。null は断る", async () => {
      await expect(rpc("member_line_friend_record", [f.shopId, member, null])).rejects.toThrow(/invalid_line_friend/);
      for (const role of ["anon", "authenticated"] as const)
        expect(await expectDbError(() => withRole(role, role === "anon" ? {} : { sub: f.ownerId }, (c) => c.query("select member_line_friend_record($1, $2, true)", [f.shopId, member])))).toMatch(/permission denied/);
    });

    it("友だちの状態を書いても会員の updated_at は動かない（AI 用 API の updated_since に出さない）", async () => {
      const pool = getPool();
      await pool.query("update customers set updated_at = '2026-01-01T00:00:00Z' where id = $1", [member]);
      await rpc("member_line_friend_record", [f.shopId, member, false]);
      const b = await rpc<Record<string, unknown>>("api_line_message_begin", [tok, member, "key-friend-03"]);
      await rpc("api_line_message_finish", [tok, b["id"], "sent"]);
      const c = await cust();
      expect(c["line_friend"]).toBe(true);
      expect(new Date(String(c["updated_at"])).toISOString()).toBe("2026-01-01T00:00:00.000Z");
      // ほかの列の変更は今までどおり動かす
      await pool.query("update customers set name = '会員2' where id = $1", [member]);
      expect(new Date(String((await cust())["updated_at"])).getTime()).toBeGreaterThan(Date.parse("2026-01-02T00:00:00Z"));
    });

    it("ショップのトークンを消したら・入れ直したら・LINE の結びつきが外れたら分からない（null）に戻す", async () => {
      const pool = getPool();
      await pool.query("insert into shop_secret_boxes (shop_id, purpose, secret_box) values ($1, 'line_messaging', 'v1.a.b')", [f.shopId]);
      expect((await cust())["line_friend"]).toBe(true);
      await pool.query("update shop_secret_boxes set secret_box = 'v1.a.b' where shop_id = $1 and purpose = 'line_messaging'", [f.shopId]);
      expect((await cust())["line_friend"]).toBe(true);
      await pool.query("update shop_secret_boxes set secret_box = 'v1.c.d' where shop_id = $1 and purpose = 'line_messaging'", [f.shopId]);
      expect((await cust())["line_friend"]).toBeNull();
      await pool.query("delete from shop_secret_boxes where shop_id = $1 and purpose = 'line_messaging'", [f.shopId]);
      await rpc("member_line_friend_record", [f.shopId, member, true]);
      await pool.query("insert into shop_secret_boxes (shop_id, purpose, secret_box) values ($1, 'line_messaging', 'v1.a.b')", [f.shopId]);
      await pool.query("delete from shop_secret_boxes where shop_id = $1 and purpose = 'line_messaging'", [f.shopId]);
      expect((await cust())["line_friend"]).toBeNull();
      await rpc("member_line_friend_record", [f.shopId, member, false]);
      await pool.query("delete from member_identities where customer_id = $1", [member]);
      expect((await cust())["line_friend"]).toBeNull();
      await pool.query("insert into member_identities (shop_id, provider, subject, customer_id) values ($1, 'line', 'U-lmp', $2)", [f.shopId, member]);
    });
  });

  describe("B. メールだけ", () => {
    it("選べるのは LINE と結びつき、メールで送れる会員だけ。結果の種類", async () => {
      expect(await rpc<string>("member_set_notice_channel", [f.shopId, member, 0, "mail"])).toBe("ok");
      const rec = await rpc<{ customer: Record<string, unknown> }>("member_get", [f.shopId, member, 0]);
      expect(rec.customer).toMatchObject({ notice_channel: "mail", notice_mail_available: true, line_marketing_consent: null });
      await getPool().query("update hook_endpoints set settings = '{\"skip_orders\":\"true\"}' where id = $1", [mailEp]);
      expect(await rpc<string>("member_set_notice_channel", [f.shopId, member, 0, "mail"])).toBe("mail_unavailable");
      await getPool().query("update hook_endpoints set settings = '{}' where id = $1", [mailEp]);
      expect(await rpc<string>("member_set_notice_channel", [f.shopId, member, 9, "mail"])).toBe("invalid");
    });

    it("印はメールで確かに送れる知らせにだけ（アドレス・止めた設定・受け取らない出来事・止めたプラグイン）", async () => {
      const pool = getPool();
      expect(await mark("order.paid", { order_id: order })).toMatchObject({ notice_mail_only: true });
      expect(await mark("order.paid", { order_id: order })).not.toHaveProperty("notice_line_only");
      expect(await mark("tryon.requested", { request_id: request })).toMatchObject({ notice_mail_only: true });
      await pool.query("update hook_endpoints set settings = '{\"skip_tryon\":\"true\"}' where id = $1", [mailEp]);
      expect(await mark("tryon.requested", { request_id: request })).not.toHaveProperty("notice_mail_only");
      expect(await mark("order.paid", { order_id: order })).toMatchObject({ notice_mail_only: true });
      await pool.query("update hook_endpoints set settings = '{\"skip_orders\":\"true\"}' where id = $1", [mailEp]);
      expect(await mark("order.paid", { order_id: order })).not.toHaveProperty("notice_mail_only");
      await pool.query("update hook_endpoints set settings = '{}', events = '{order.paid}' where id = $1", [mailEp]);
      expect(await mark("order.shipped", { order_id: order })).not.toHaveProperty("notice_mail_only");
      await pool.query("update hook_endpoints set events = '{order.paid,order.shipped,tryon.requested}', enabled = false where id = $1", [mailEp]);
      expect(await mark("order.paid", { order_id: order })).not.toHaveProperty("notice_mail_only");
      await pool.query("update hook_endpoints set enabled = true where id = $1", [mailEp]);
      await pool.query("update customers set email = '' where id = $1", [member]);
      expect(await mark("order.paid", { order_id: order })).not.toHaveProperty("notice_mail_only");
      await pool.query("update customers set email = 'm@example.com' where id = $1", [member]);
    });

    it("LINE だけは今までどおり notice_line_only。すべては印なし", async () => {
      expect(await rpc<string>("member_set_notice_channel", [f.shopId, member, 0, "line"])).toBe("ok");
      const p = await mark("order.paid", { order_id: order });
      expect(p).toMatchObject({ notice_line_only: true });
      expect(p).not.toHaveProperty("notice_mail_only");
      expect(await rpc<string>("member_set_notice_channel", [f.shopId, member, 0, "all"])).toBe("ok");
      const q = await mark("order.paid", { order_id: order });
      expect(q).not.toHaveProperty("notice_mail_only");
      expect(q).not.toHaveProperty("notice_line_only");
      void lineEp;
    });
  });

  describe("C. LINE の案内の同意", () => {
    it("本人は付け外しできる（LINE と結びついているときだけ）。運営者・API は外すだけ", async () => {
      expect(await rpc<boolean>("member_set_line_marketing_consent", [f.shopId, member, 0, false])).toBe(true);
      expect(await cust()).toMatchObject({ line_marketing_consent: false, line_marketing_consent_source: "account" });
      expect(await rpc<boolean>("member_set_line_marketing_consent", [f.shopId, member, 0, true])).toBe(true);
      expect((await cust())["line_marketing_consent"]).toBe(true);
      expect(await asUser(f.ownerId, async (c) => (await c.query<{ r: boolean }>("select customer_line_marketing_consent_withdraw($1, $2) as r", [f.shopId, member])).rows[0]!.r)).toBe(true);
      expect(await cust()).toMatchObject({ line_marketing_consent: false, line_marketing_consent_source: "admin" });
      // 運営者も本人のふりをして付けられない（関数は service_role だけ）
      expect(await expectDbError(() => asUser(f.ownerId, (c) => c.query("select member_set_line_marketing_consent($1, $2, 0, true)", [f.shopId, member])))).toMatch(/permission denied/);
      expect(await expectDbError(() => rpc("api_customer_update", [tok, member, { line_marketing_consent: true }]))).toMatch(/consent_requires_person/);
      expect(await expectDbError(() => rpc("api_customer_update", [tok, member, { line_marketing_consent: "no" }]))).toMatch(/invalid_line_marketing_consent/);
      await rpc("member_set_line_marketing_consent", [f.shopId, member, 0, true]);
      const r = await rpc<Record<string, unknown>>("api_customer_update", [tok, member, { line_marketing_consent: false }]);
      expect(r).toMatchObject({ line_marketing_consent: false });
      expect((await cust())["line_marketing_consent_source"]).toBe("api");
      // 結びつきの無い会員は選べない
      const other = (await getPool().query<{ id: string }>("insert into customers (shop_id, email) values ($1, 'x@example.com') returning id", [f.shopId])).rows[0]!.id;
      expect(await expectDbError(() => rpc("member_set_line_marketing_consent", [f.shopId, other, 0, true]))).toMatch(/line_unavailable/);
    });

    it("断った会員への line:send は declined（送らない・月の数に入れない・同じキーでも declined）", async () => {
      const before = await rpc<Record<string, unknown>>("api_line_usage", [tok]);
      const d = await rpc<Record<string, unknown>>("api_line_message_begin", [tok, member, "key-declined-1"]);
      expect(d).toMatchObject({ status: "declined", done: true });
      expect(d).not.toHaveProperty("line_user_id");
      expect(await rpc<Record<string, unknown>>("api_line_message_begin", [tok, member, "key-declined-1"])).toMatchObject({ status: "declined", done: true });
      expect((await rpc<Record<string, unknown>>("api_line_usage", [tok]))["count"]).toBe(before["count"]);
      // 付け直せば送れる
      await rpc("member_set_line_marketing_consent", [f.shopId, member, 0, true]);
      expect(await rpc<Record<string, unknown>>("api_line_message_begin", [tok, member, "key-declined-2"])).toMatchObject({ status: "pending", done: false });
    });
  });
});
