import { afterEach, describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { Browser, appWith, externalHosts } from "./helpers";

/**
 * 連携（hooks の送信先）の URL は、新規の登録でも更新でも公開のアドレスだけを受け付ける（docs/hooks.md §5）。
 * 私設の IP・localhost・社内の名前には書き換えられず、同梱プラグインの内部 URL（banto.invalid）にも変えられない。
 * 登録の検査を通らずに入った行（直叩き・復元）があっても、テスト送信は行き先を確かめて送らない。
 */
afterEach(() => externalHosts.clear());

function setup() {
  const sb = new FakeSupabase();
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "マイショップ", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c" });
  return { sb, shop, app: appWith(sb) };
}

describe("連携の URL の行き先", () => {
  it("更新でも私設のアドレス・banto.invalid には書き換えられない。テスト送信は公開の行き先にだけ届く", async () => {
    const { sb, shop, app } = setup();
    const received: string[] = [];
    externalHosts.set("https://plugin.example/", async (req) => {
      received.push(`${req.method} ${req.url}`);
      return req.method === "GET" ? new Response(JSON.stringify({ name: "CRM", events: ["order.paid"] }), { status: 200 }) : new Response("ok");
    });
    externalHosts.set("http://10.0.0.5/", async (req) => {
      received.push(`${req.method} ${req.url}`);
      return new Response("ok", { status: 200 });
    });
    const b = await Browser.loggedIn(app, "owner@example.com", "password-123");

    // 新規登録は私設のアドレスを断る
    let res = await b.post(`/admin/shops/${shop.id}/hooks`, { url: "http://10.0.0.5/hook", name: "x", events: "order.paid", enabled: "on" });
    expect(res.headers.get("location")).toBe(`/admin/shops/${shop.id}/hooks?flash=invalid_url`);
    expect(received).toEqual([]);

    // 公開の URL で登録
    res = await b.post(`/admin/shops/${shop.id}/hooks`, { url: "https://plugin.example/banto", name: "CRM", events: "order.paid", enabled: "on" });
    const ep = sb.tables.hook_endpoints[0]!;
    expect(res.headers.get("location")).toBe(`/admin/shops/${shop.id}/hooks/${ep["id"]}?flash=saved`);

    // 更新で私設のアドレス・localhost・社内の名前・banto.invalid に書き換えようとしても保存されない
    for (const url of ["http://10.0.0.5/hook", "http://localhost:8080/hook", "http://crm.internal/hook", "http://[::1]/hook", "https://banto.invalid/plugins/email_resend"]) {
      res = await b.post(`/admin/shops/${shop.id}/hooks/${ep["id"]}`, { url, name: "CRM", events: "order.paid", enabled: "on" });
      expect(res.headers.get("location")).toBe(`/admin/shops/${shop.id}/hooks/${ep["id"]}?flash=invalid_url`);
      expect(ep["url"]).toBe("https://plugin.example/banto");
    }

    // 公開の別の URL には変えられる
    res = await b.post(`/admin/shops/${shop.id}/hooks/${ep["id"]}`, { url: "https://plugin.example/banto2", name: "CRM", events: "order.paid", enabled: "on" });
    expect(res.headers.get("location")).toBe(`/admin/shops/${shop.id}/hooks/${ep["id"]}?flash=saved`);
    expect(ep["url"]).toBe("https://plugin.example/banto2");

    // テスト送信は公開の行き先に署名付きで届く
    received.length = 0;
    res = await b.post(`/admin/shops/${shop.id}/hooks/${ep["id"]}/test`, {});
    expect(res.headers.get("location")).toContain("flash=test_ok");
    expect(received).toEqual(["POST https://plugin.example/banto2"]);

    // 登録の検査を通らずに入った行（直叩き・復元）は、テスト送信でも送らない
    received.length = 0;
    ep["url"] = "http://10.0.0.5/hook";
    res = await b.post(`/admin/shops/${shop.id}/hooks/${ep["id"]}/test`, {});
    expect(res.headers.get("location")).toContain("flash=test_failed");
    // 更新の画面でも、マニフェストを取りに行かない
    res = await b.post(`/admin/shops/${shop.id}/hooks/${ep["id"]}`, { url: "https://plugin.example/banto2", name: "CRM", events: "order.paid", enabled: "on" });
    expect(res.headers.get("location")).toBe(`/admin/shops/${shop.id}/hooks/${ep["id"]}?flash=saved`);
    expect(received).toEqual([]);
  });
});

describe("連携の URL の形（0142）", () => {
  it("前からある形の合わない送信先も、URL を変えなければ出来事・有効 / 無効を保存できる。変えるときは今の決まり", async () => {
    const { sb, shop, app } = setup();
    externalHosts.set("https://old.example/", async () => new Response("{}", { status: 404 }));
    sb.tables.hook_endpoints.push({ id: "ep-old", shop_id: shop.id, name: "old", url: "https://user:pw@old.example/h", events: ["order.paid"], enabled: true, manifest: null, settings: {}, created_at: "" });
    const b = await Browser.loggedIn(app, "owner@example.com", "password-123");
    const path = `/admin/shops/${shop.id}/hooks/ep-old`;
    let res = await b.post(path, { url: "https://user:pw@old.example/h", name: "old", events: "order.shipped" });
    expect(res.headers.get("location")).toBe(`${path}?flash=saved`);
    expect(sb.tables.hook_endpoints[0]).toMatchObject({ url: "https://user:pw@old.example/h", enabled: false, events: ["order.shipped"] });
    res = await b.post(path, { url: "https://user:pw@old.example/h2", name: "old", events: "order.shipped" });
    expect(res.headers.get("location")).toBe(`${path}?flash=invalid_url`);
  });

  it("国際化ドメインは xn-- の形に直して保存する。下線を含むホスト名は受けない（行き先の判定が前から受けない）", async () => {
    const { sb, shop, app } = setup();
    externalHosts.set("https://xn--r8jz45g.jp/", async () => new Response(JSON.stringify({ name: "P", events: ["order.paid"] }), { status: 200 }));
    const b = await Browser.loggedIn(app, "owner@example.com", "password-123");
    const bad = await b.post(`/admin/shops/${shop.id}/hooks`, { url: "https://my_app.example.com/h", name: "a", events: "order.paid", enabled: "on" });
    expect(bad.headers.get("location")).toContain("flash=invalid_url");
    await b.post(`/admin/shops/${shop.id}/hooks`, { url: "https://例え.jp/hook", name: "b", events: "order.paid", enabled: "on" });
    expect(sb.tables.hook_endpoints.map((e) => e["url"])).toEqual(["https://xn--r8jz45g.jp/hook"]);
  });
});

describe("連携の URL のポート", () => {
  it("80・443・8080・8443 以外のポートは登録できない。前からある送信先は一覧で知らせ、URL を変えなければほかは保存できる", async () => {
    const { sb, shop, app } = setup();
    externalHosts.set("https://old.example:9000/", async () => new Response("{}", { status: 404 }));
    const b = await Browser.loggedIn(app, "owner@example.com", "password-123");
    const bad = await b.post(`/admin/shops/${shop.id}/hooks`, { url: "https://plugin.example:9000/h", name: "a", events: "order.paid", enabled: "on" });
    expect(bad.headers.get("location")).toContain("flash=invalid_url");
    expect(sb.tables.hook_endpoints).toHaveLength(0);
    sb.tables.hook_endpoints.push({ id: "ep-port", shop_id: shop.id, name: "old", url: "https://old.example:9000/h", events: ["order.paid"], enabled: true, manifest: null, settings: {}, created_at: "" });
    const html = await (await b.get(`/admin/shops/${shop.id}/hooks`)).text();
    expect(html).toContain("この URL には送れません");
    expect(await (await b.get(`/admin/shops/${shop.id}/hooks/ep-port`)).text()).toContain("この URL には送れません");
    const path = `/admin/shops/${shop.id}/hooks/ep-port`;
    const res = await b.post(path, { url: "https://old.example:9000/h", name: "old", events: "order.shipped" });
    expect(res.headers.get("location")).toBe(`${path}?flash=saved`);
  });
});
