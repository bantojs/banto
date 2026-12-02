import { describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { BASE, Browser, appWith } from "./helpers";
import { BUNDLED_MIGRATIONS } from "../src/db/migrations";
import { generateApiToken, hashApiToken, tokenPrefix } from "../src/api/tokens";
import { couponCursorOf, readCouponCursor } from "../src/coupons/customer-grants";

/**
 * 会員の詳細の「クーポン」と AI 用 API の GET /customers/{id}/coupons（0191、メンテナの決定 2026-12-02）。
 * 状態の決め方・権限・注文の結びつきの DB の正しさは test/db/customer-coupon-grants.test.ts
 */
const CID = "00000000-0000-4000-a000-000000000001";
const OTHER = "00000000-0000-4000-a000-000000000002";
const gid = (n: number) => `00000000-0000-4000-c000-${String(n).padStart(12, "0")}`;

function setup(opts: { coupons?: boolean; migrations?: string[] } = {}) {
  const sb = new FakeSupabase(opts.migrations ? { appliedMigrations: opts.migrations } : {});
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "マイショップ", settings: { members_enabled: true, modules: { coupons: opts.coupons ?? true } } });
  sb.tables.customers.push({ id: CID, shop_id: shop.id, email: "hanako@example.com", name: "佐藤 花子", attributes: {}, created_at: "2026-10-01T00:00:00Z" });
  sb.tables.customers.push({ id: OTHER, shop_id: shop.id, email: "taro@example.com", name: "山田 太郎", attributes: {}, created_at: "2026-10-02T00:00:00Z" });
  sb.tables.coupon_campaigns.push({ id: "camp-1", shop_id: shop.id, name: "お誕生日クーポン", kind: "fixed", value: 500, active: true, ends_at: null });
  sb.tables.coupon_campaigns.push({ id: "camp-2", shop_id: shop.id, name: "春の感謝祭", kind: "percent", value: 10, active: false, ends_at: null });
  sb.tables.orders.push({ id: "00000000-0000-4000-b000-000000000001", shop_id: shop.id, number: 1001, status: "paid", total_jpy: 4500, shipping_jpy: 0, customer_id: CID, reservation_id: "res-1", shipping_address: {}, tags: [], created_at: "2026-11-05T03:00:00Z" });
  sb.addGrant(shop.id, "camp-1", { id: gid(1), code: "BDAY-USED", customer_id: CID, status: "used", reservation_id: "res-1", used_at: "2026-11-05T03:00:00Z", created_at: "2026-11-01T00:00:00Z" });
  sb.addGrant(shop.id, "camp-1", { id: gid(2), code: "BDAY-OLD", customer_id: CID, expires_at: "2026-11-10T00:00:00Z", created_at: "2026-11-02T00:00:00Z" });
  sb.addGrant(shop.id, "camp-2", { id: gid(3), code: "SPRING-OFF", customer_id: CID, created_at: "2026-11-03T00:00:00Z" });
  sb.addGrant(shop.id, "camp-1", { id: gid(4), code: "BDAY-REV", customer_id: CID, status: "revoked", created_at: "2026-11-04T00:00:00Z" });
  sb.addGrant(shop.id, "camp-1", { id: gid(5), code: "BDAY-NEW", customer_id: CID, expires_at: "2099-01-01T00:00:00Z", created_at: "2026-11-05T00:00:00Z" });
  sb.addGrant(shop.id, "camp-1", { id: gid(6), code: "TARO-ONLY", customer_id: OTHER, created_at: "2026-11-06T00:00:00Z" });
  const staff = (email: string, perms: string[]) => {
    const org = String(sb.tables.shops.find((s) => s["id"] === shop.id)!["org_id"]);
    const u = sb.addUser(email, "password-123");
    sb.orgMembers.push({ org_id: org, user_id: u.id, role: "member", created_at: new Date().toISOString() });
    sb.orgMemberShops.push({ org_id: org, user_id: u.id, shop_id: shop.id, perms });
    return Browser.loggedIn(app, email, "password-123");
  };
  const app = appWith(sb);
  return { sb, shop, app, staff, detail: `/admin/shops/${shop.id}/customers/${CID}` };
}

const codesIn = (html: string) => [...html.matchAll(/<code>([A-Z-]+)<\/code>/g)].map((m) => m[1]);

describe("会員の詳細のクーポン（0191）", () => {
  it("状態を問わず新しい順に、キャンペーン名・状態・期限を出す。期限切れ・キャンペーンが無効は見分けがつく。ほかの会員のものは出ない", async () => {
    const { app, detail } = setup();
    const b = await Browser.loggedIn(app, "owner@example.com", "password-123");
    const html = await (await b.get(detail)).text();
    expect(codesIn(html)).toEqual(["BDAY-NEW", "BDAY-REV", "SPRING-OFF", "BDAY-OLD", "BDAY-USED"]);
    for (const s of ["お誕生日クーポン", "春の感謝祭", "使える", "取り消し", "キャンペーンが無効", "期限切れ", "使用済み"]) expect(html).toContain(s);
    // 使ったものは注文へのリンク
    expect(html).toContain(">#1001</a>");
    // 取り消しのボタンは「使える」ものだけ
    expect(html).toContain(`/coupons/${gid(5)}/revoke`);
    for (const n of [1, 2, 3, 4]) expect(html).not.toContain(`/coupons/${gid(n)}/revoke`);
  });

  it("項目 customers だけの人: 見える・取り消しのボタンと注文のリンクは無い。customers の無い人には画面ごと見えない", async () => {
    const { detail, staff } = setup();
    const cs = await staff("cs@example.com", ["customers"]);
    const html = await (await cs.get(detail)).text();
    expect(codesIn(html)).toHaveLength(5);
    expect(html).not.toMatch(/\/coupons\/[^"]+\/revoke/);
    expect(html).not.toContain(">#1001</a>");
    // 取り消しを直接送っても取り消さない
    const res = await cs.post(`${detail}/coupons/${gid(5)}/revoke`, {});
    expect(res.headers.get("location")).toContain("error=coupon_revoke_failed");
    const mkt = await staff("mkt@example.com", ["marketing"]);
    expect((await mkt.get(detail)).status).toBe(403);
  });

  it("項目 marketing もある人は取り消せる。ほかの会員のクーポンの id では取り消さない", async () => {
    const { sb, detail, staff } = setup();
    const b = await staff("both@example.com", ["customers", "marketing"]);
    const bad = await b.post(`${detail}/coupons/${gid(6)}/revoke`, {});
    expect(bad.headers.get("location")).toContain("error=coupon_revoke_failed");
    expect(sb.tables.coupon_grants.find((g) => g["id"] === gid(6))!["status"]).toBe("available");
    const ok = await b.post(`${detail}/coupons/${gid(5)}/revoke`, {});
    expect(ok.headers.get("location")).toContain("flash=coupon_revoked");
    expect(sb.tables.coupon_grants.find((g) => g["id"] === gid(5))!["status"]).toBe("revoked");
  });

  it("51 件目からは「もっと見る」で続きを出す", async () => {
    const { sb, shop, app, detail } = setup();
    for (let i = 0; i < 50; i++) sb.addGrant(shop.id, "camp-1", { id: gid(100 + i), code: `MASS-${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(65 + Math.floor(i / 26))}`, customer_id: CID, created_at: `2026-11-20T00:${String(i).padStart(2, "0")}:00.000Z` });
    const b = await Browser.loggedIn(app, "owner@example.com", "password-123");
    const html = await (await b.get(detail)).text();
    expect(codesIn(html)).toHaveLength(50);
    const more = /href="([^"]*coupons_after=[^"#]*)#coupons"/.exec(html)?.[1];
    expect(more).toBeTruthy();
    const next = await (await b.get(more!.replace(/&amp;/g, "&"))).text();
    expect(codesIn(next)).toEqual(["BDAY-NEW", "BDAY-REV", "SPRING-OFF", "BDAY-OLD", "BDAY-USED"]);
    expect(next).toContain("新しいものに戻る");
    // 形の違う印は無いものとして最初のページ
    expect((await b.get(`${detail}?coupons_after=1~${gid(1)}`)).status).toBe(200);
  });

  it("モジュール coupons が OFF・0191 の前は欄を出さない", async () => {
    for (const s of [setup({ coupons: false }), setup({ migrations: BUNDLED_MIGRATIONS.filter((v) => v !== "0191_customer_coupon_grants") })]) {
      const b = await Browser.loggedIn(s.app, "owner@example.com", "password-123");
      const html = await (await b.get(s.detail)).text();
      expect(html).not.toContain("BDAY-NEW");
      expect(html).not.toContain('id="coupons"');
    }
  });

  it("キャンペーンの発行済みの一覧: 「会員（1 人）」は項目 customers のある人にだけ会員の詳細へのリンク（名前・メールは出さない）", async () => {
    const { shop, app, staff } = setup();
    const page = `/admin/shops/${shop.id}/modules/coupons/camp-1`;
    const owner = await Browser.loggedIn(app, "owner@example.com", "password-123");
    const html = await (await owner.get(page)).text();
    expect(html).toContain(`href="/admin/shops/${shop.id}/customers/${CID}#coupons"`);
    expect(html).not.toContain("佐藤 花子");
    expect(html).not.toContain("hanako@example.com");
    const mkt = await staff("mkt2@example.com", ["marketing"]);
    const html2 = await (await mkt.get(page)).text();
    expect(html2).toContain("会員（1 人）");
    expect(html2).not.toContain(`/customers/${CID}`);
  });
});

describe("REST GET /api/v1/customers/{id}/coupons（0191）", () => {
  const issue = async (sb: FakeSupabase, shopId: string, ownerId: string, scopes: string[]) => {
    const raw = generateApiToken();
    sb.tables.api_tokens.push({ id: `tok-${sb.tables.api_tokens.length + 1}`, shop_id: shopId, owner_id: ownerId, name: "t", token_hash: await hashApiToken(raw), prefix: tokenPrefix(raw), scopes, expires_at: null, revoked_at: null, last_used_at: null, created_at: "" });
    return raw;
  };
  const get = async (app: ReturnType<typeof appWith>, token: string, path: string) => {
    const res = await app.request(`${BASE}/api/v1${path}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, json: (await res.json()) as { items?: { code: string; state: string; order: unknown }[]; cursor?: string | null; error?: { code: string } } };
  };

  it("coupons:read で状態を問わず新しい順。注文は orders:read もあるときだけ。続きは cursor → after", async () => {
    const { sb, shop, app } = setup();
    const ownerId = String(sb.tables.shops.find((s) => s["id"] === shop.id)!["owner_id"]);
    const tok = await issue(sb, shop.id, ownerId, ["coupons:read"]);
    const r = await get(app, tok, `/customers/${CID}/coupons`);
    expect(r.status).toBe(200);
    expect(r.json.items!.map((i) => [i.code, i.state])).toEqual([["BDAY-NEW", "available"], ["BDAY-REV", "revoked"], ["SPRING-OFF", "inactive"], ["BDAY-OLD", "expired"], ["BDAY-USED", "used"]]);
    expect(r.json.items![4]!.order).toBe(null);
    const withOrders = await get(app, await issue(sb, shop.id, ownerId, ["coupons:read", "orders:read"]), `/customers/${CID}/coupons`);
    expect(withOrders.json.items![4]!.order).toMatchObject({ number: 1001 });
    const p1 = await get(app, tok, `/customers/${CID}/coupons?limit=2`);
    expect(p1.json.items!.map((i) => i.code)).toEqual(["BDAY-NEW", "BDAY-REV"]);
    // 返った cursor をそのまま URL に置いて続きが読める
    const p2 = await get(app, tok, `/customers/${CID}/coupons?limit=2&after=${p1.json.cursor!}`);
    expect(p2.json.items!.map((i) => i.code)).toEqual(["SPRING-OFF", "BDAY-OLD"]);
    expect((await get(app, tok, `/customers/${CID}/coupons?after=nope`)).status).toBe(400);
  });

  it("スコープが無い・ほかの会員の形でない id・モジュールが OFF・0191 の前は断る", async () => {
    const { sb, shop, app } = setup();
    const ownerId = String(sb.tables.shops.find((s) => s["id"] === shop.id)!["owner_id"]);
    expect((await get(app, await issue(sb, shop.id, ownerId, ["customers:read"]), `/customers/${CID}/coupons`)).status).toBe(401);
    const tok = await issue(sb, shop.id, ownerId, ["coupons:read"]);
    expect((await get(app, tok, `/customers/not-a-uuid/coupons`)).status).toBe(404);
    expect((await get(app, tok, `/customers/00000000-0000-4000-a000-000000000099/coupons`)).status).toBe(404);
    const off = setup({ coupons: false });
    const offOwner = String(off.sb.tables.shops[0]!["owner_id"]);
    expect((await get(off.app, await issue(off.sb, off.shop.id, offOwner, ["coupons:read"]), `/customers/${CID}/coupons`)).json.error?.code).toBe("conflict");
    const old = setup({ migrations: BUNDLED_MIGRATIONS.filter((v) => v !== "0191_customer_coupon_grants") });
    const oldOwner = String(old.sb.tables.shops[0]!["owner_id"]);
    expect((await get(old.app, await issue(old.sb, old.shop.id, oldOwner, ["coupons:read"]), `/customers/${CID}/coupons`)).json.error?.code).toBe("migration_required");
  });

  it("続きの印は作った日時と id の組。形の違うものは読まない", () => {
    const at = "2026-11-05T00:00:00.123456+00:00";
    expect(readCouponCursor(couponCursorOf({ created_at: at, id: gid(1) }))).toEqual({ created_at: at, id: gid(1) });
    const cur = couponCursorOf({ created_at: at, id: gid(1) })!;
    expect(cur).not.toMatch(/[+/=~]/);
    for (const bad of ["", "x", `${at}~${gid(1)}`, couponCursorOf({ created_at: "1", id: gid(1) })!, couponCursorOf({ created_at: at, id: "nope" })!]) expect(readCouponCursor(bad)).toBe(null);
  });
});
