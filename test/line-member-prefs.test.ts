import { afterEach, describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { BASE, Browser, appWith, memberLogin, memberMail } from "./helpers";
import { recordLineFriend } from "../src/line/friend";
import { lineBuyerNotify } from "../src/plugins/line_buyer";
import type { PluginContext } from "../src/plugins/types";
import type { PrivilegedDb } from "../src/db/privileged";

/**
 * 0194（メンテナの決定 2026-12-04、docs/line.md）: LINE の友だちの状態・お知らせを「メールだけ」で受け取る・LINE の案内の同意。
 * 判定の本体は DB（test/db/line-member-prefs.test.ts）。ここは Worker の流れと画面
 */
let dispose: (() => void) | null = null;
afterEach(() => {
  dispose?.();
  dispose = null;
});

describe("LINE の友だちの状態を確かめる", () => {
  const run = async (status: number | "throw", token: string | null = "tok") => {
    const calls: string[] = [];
    const recorded: boolean[] = [];
    await recordLineFriend(
      {
        fetch: (async (url: string) => {
          calls.push(url);
          if (status === "throw") throw new Error("network");
          return new Response("{}", { status });
        }) as unknown as typeof fetch,
        db: { shopSecret: async () => null, memberLineFriendRecord: async (_s, _c, f) => (recorded.push(f), true) },
        secret: null,
        config: { secret: () => { if (!token) throw new Error("missing"); return token; } },
      },
      "shop-1",
      "cust-1",
      "U/abc",
    );
    return { calls, recorded };
  };

  it("200 は友だち、404 は友だちでない。ほかの応答・通信の失敗・トークンが無いときは書かない", async () => {
    const ok = await run(200);
    expect(ok.recorded).toEqual([true]);
    expect(ok.calls[0]).toBe("https://api.line.me/v2/bot/profile/U%2Fabc");
    expect((await run(404)).recorded).toEqual([false]);
    for (const s of [401, 500, "throw"] as const) expect((await run(s)).recorded).toEqual([]);
    const none = await run(200, null);
    expect(none.calls).toEqual([]);
    expect(none.recorded).toEqual([]);
  });
});

describe("LINE で購入者に知らせる: メールだけのお客様", () => {
  it("notice_mail_only の知らせは送らない（LINE の API を呼ばない）", async () => {
    const calls: string[] = [];
    const ctx: PluginContext = {
      envelope: { id: "d1", event: "order.paid", created_at: "2026-12-04T00:00:00Z", shop_id: "shop-1", attempt: 1, data: { order_id: "o1", notice_mail_only: true } },
      settings: {},
      config: { get: () => undefined, secret: () => "tok" },
      fetch: (async (u: string) => (calls.push(u), new Response("{}"))) as unknown as typeof fetch,
      privileged: { shopSecret: async () => null, orderLineRecipient: async () => ({ line_user_id: "U1", number: 1001, total_jpy: 1, shop_name: "s", status: "paid" }), shopNoticeTexts: async () => [] } as unknown as PrivilegedDb,
    };
    await expect(lineBuyerNotify.handle!(ctx)).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });
});

function setup() {
  const sb = new FakeSupabase();
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "マイショップ", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c", settings: { members_enabled: true, headless: { return_origins: ["https://wp.example.com"] } } });
  const mail = memberMail(sb, shop.id);
  dispose = mail.dispose;
  const app = appWith(sb, { RESEND_API_KEY: "re_test" });
  const linkLine = (email: string) => {
    const c = sb.tables.customers.find((x) => x["email"] === email)!;
    sb.memberIdentities.push({ shop_id: shop.id, customer_id: c["id"], provider: "line", subject: "Uline" });
    return c;
  };
  return { sb, shop, mail, app, linkLine };
}

describe("会員ページ・ヘッドレス・管理画面", () => {
  it("会員ページ: LINE と結びついた会員にメールだけの選択肢と LINE の案内の同意。外すと断った記録、結びつきが無ければ出さない", async () => {
    const { mail, app, linkLine } = setup();
    const b = new Browser(app);
    await memberLogin(b, mail, "/my-shop", "m@example.com");
    let page = await (await b.get("/my-shop/account")).text();
    expect(page).not.toContain('id="line-marketing"');
    expect(page).not.toContain('value="mail"');
    const c = linkLine("m@example.com");
    page = await (await b.get("/my-shop/account")).text();
    expect(page).toContain('id="line-marketing"');
    expect(page).toContain('value="mail"');
    expect(page).toMatch(/name="line_marketing_consent" value="1" checked/);
    await b.post("/my-shop/account/line-marketing-consent", {});
    expect(c["line_marketing_consent"]).toBe(false);
    expect(c["line_marketing_consent_source"]).toBe("account");
    await b.post("/my-shop/account/line-marketing-consent", { line_marketing_consent: "1" });
    expect(c["line_marketing_consent"]).toBe(true);
    await b.post("/my-shop/account/notice-channel", { channel: "mail" });
    expect(c["notice_channel"]).toBe("mail");
  });

  it("ヘッドレス: /me の項目と、LINE の案内の同意を選ぶ口（結びつきが無ければ 409）", async () => {
    const { sb, mail, app, linkLine } = setup();
    const call = async (path: string, body?: unknown, token?: string) => {
      const res = await app.request(`${BASE}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { origin: "https://wp.example.com", ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    const r = await call("/api/shops/my-shop/members/login", { email: "m@example.com" });
    const v = await call("/api/shops/my-shop/members/verify", { challenge_id: r.json["challenge_id"], code: mail.code("m@example.com") });
    const t = String(v.json["access_token"]);
    expect((await call("/api/shops/my-shop/members/line-marketing-consent", { consent: false }, t)).status).toBe(409);
    const c = linkLine("m@example.com");
    c["line_friend"] = true;
    expect((await call("/api/shops/my-shop/members/me", undefined, t)).json).toMatchObject({ line_friend: true, line_marketing_consent: true, notice_mail_available: true });
    expect(await call("/api/shops/my-shop/members/line-marketing-consent", { consent: "no" }, t)).toMatchObject({ status: 400 });
    expect((await call("/api/shops/my-shop/members/line-marketing-consent", { consent: false }, t)).status).toBe(200);
    expect(c["line_marketing_consent"]).toBe(false);
    expect((await call("/api/shops/my-shop/members/notice-channel", { channel: "mail" }, t)).status).toBe(200);
    expect(sb.tables.customers[0]!["notice_channel"]).toBe("mail");
  });

  it("管理画面の会員の詳細: 友だちの状態と LINE の案内の同意を見て、同意を外せる（付けられない）", async () => {
    const { shop, mail, app, linkLine } = setup();
    await memberLogin(new Browser(app), mail, "/my-shop", "m@example.com");
    const c = linkLine("m@example.com");
    c["line_friend"] = false;
    c["notice_channel"] = "mail";
    const admin = await Browser.loggedIn(app, "owner@example.com", "password-123");
    const path = `/admin/shops/${shop.id}/customers/${c["id"]}`;
    const page = await (await admin.get(path)).text();
    expect(page).toContain("友だちではない");
    expect(page).toContain("メールだけで受け取る");
    expect(page).toContain("LINE の案内の同意を外す");
    expect(page).not.toContain("Uline");
    const res = await admin.post(`${path}/line-consent/withdraw`, {});
    expect(res.headers.get("location")).toBe(`${path}?flash=line_consent_withdrawn`);
    expect(c["line_marketing_consent"]).toBe(false);
    expect(c["line_marketing_consent_source"]).toBe("admin");
    expect(await (await admin.get(path)).text()).not.toContain("LINE の案内の同意を外す");
  });
});
