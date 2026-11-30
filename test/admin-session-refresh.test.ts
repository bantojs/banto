import { afterEach, describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { Browser, appWith, externalHosts } from "./helpers";
import { openSession, sealSession } from "../src/auth/session";

/**
 * 管理画面のセッションの refresh（src/routes/admin/auth.ts の loadSession）。
 * refresh_token が断られたらログアウト、Supabase Auth の一時的な失敗ではログアウトさせない
 */

const SECRET = "test-session-secret";

afterEach(() => externalHosts.clear());

async function setup() {
  const sb = new FakeSupabase();
  sb.addUser("owner@example.com", "password-123", { owner: true });
  const app = appWith(sb);
  const b = await Browser.loggedIn(app, "owner@example.com", "password-123");
  // 最初の画面で世代が Cookie に入る
  expect((await b.get("/admin")).status).toBe(200);
  return { sb, app, b };
}

/** Cookie の access_token の残りを secondsLeft 秒にする */
async function expireIn(b: Browser, secondsLeft: number): Promise<void> {
  const data = await openSession(SECRET, b.cookies.get("banto_admin"));
  if (!data) throw new Error("no session cookie");
  b.cookies.set("banto_admin", await sealSession(SECRET, { ...data, expires_at: Math.floor(Date.now() / 1000) + secondsLeft }));
}

function failRefresh(sb: FakeSupabase, status: number): void {
  externalHosts.set(`${sb.url}/auth/v1/token?grant_type=refresh_token`, () => new Response(JSON.stringify({ msg: "unavailable" }), { status }));
}

describe("管理画面のセッションの refresh", () => {
  it("期限が近ければ refresh して Cookie を入れ替える（世代は引き継ぐ）", async () => {
    const { b } = await setup();
    const before = await openSession(SECRET, b.cookies.get("banto_admin"));
    await expireIn(b, -10);
    expect((await b.get("/admin")).status).toBe(200);
    const after = await openSession(SECRET, b.cookies.get("banto_admin"));
    expect(after?.refresh_token).not.toBe(before?.refresh_token);
    expect(after?.epoch).toBe(before?.epoch);
    expect(after!.expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000) + 600);
  });

  it("refresh_token が断られた（失効・使い回し）ならログインへ戻して Cookie を消す", async () => {
    const { sb, b } = await setup();
    await expireIn(b, -10);
    failRefresh(sb, 400);
    const res = await b.get("/admin");
    expect(res.headers.get("location")).toBe("/admin/login");
    expect(b.cookies.has("banto_admin")).toBe(false);
  });

  it("Supabase Auth の一時的な失敗（503・429）で access_token が切れていれば 500 にし、Cookie は消さない。直れば続けられる", async () => {
    const { sb, b } = await setup();
    await expireIn(b, -10);
    const cookie = b.cookies.get("banto_admin");
    for (const status of [503, 429]) {
      failRefresh(sb, status);
      const res = await b.get("/admin");
      expect(res.status).toBe(500);
      expect(b.cookies.get("banto_admin")).toBe(cookie);
    }
    externalHosts.clear();
    expect((await b.get("/admin")).status).toBe(200);
    expect(b.cookies.get("banto_admin")).not.toBe(cookie);
  });

  it("一時的な失敗でも access_token がまだ使えれば、そのまま使う（次のリクエストでもう一度 refresh する）", async () => {
    const { sb, b } = await setup();
    await expireIn(b, 30);
    const cookie = b.cookies.get("banto_admin");
    failRefresh(sb, 502);
    expect((await b.get("/admin")).status).toBe(200);
    expect(b.cookies.get("banto_admin")).toBe(cookie);
  });

  it("refresh が一時的に失敗していてもログアウトはこの端末の Cookie を消す", async () => {
    const { sb, b } = await setup();
    await expireIn(b, -10);
    failRefresh(sb, 503);
    await b.post("/admin/logout", {});
    expect(b.cookies.has("banto_admin")).toBe(false);
  });
});

describe("管理画面のセッションの refresh（ほかの画面）", () => {
  it("一時的な失敗でもセットアップの画面は出す（未ログインとして描く）。refresh の応答の形が壊れていても 500 にするだけで Cookie は残す", async () => {
    const { sb, b } = await setup();
    await expireIn(b, -10);
    failRefresh(sb, 503);
    expect((await b.get("/admin/setup")).status).toBe(200);
    const cookie = b.cookies.get("banto_admin");
    externalHosts.set(`${sb.url}/auth/v1/token?grant_type=refresh_token`, () => new Response(JSON.stringify({ access_token: "x" }), { status: 200 }));
    expect((await b.get("/admin")).status).toBe(500);
    expect(b.cookies.get("banto_admin")).toBe(cookie);
  });
});
