import { describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { Browser, appWith } from "./helpers";
import { bundledPluginUrl } from "../src/plugins";
import { HOOK_RETRY_MIGRATION } from "../src/routes/admin/hooks";

/** 失敗した配信を連携の画面から送り直す（0186）。DB の判定は test/db/hook-retry.test.ts */

function setup(applied?: string[]) {
  const sb = new FakeSupabase(applied ? { appliedMigrations: applied } : {});
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "s", name: "S", published: true });
  sb.tables.hook_endpoints.push({ id: "ep-crm", shop_id: shop.id, name: "CRM", url: "https://crm.example/hook", events: ["order.paid"], enabled: true, manifest: null, settings: {}, created_at: "" });
  sb.tables.hook_endpoints.push({ id: "ep-off", shop_id: shop.id, name: "止めた", url: bundledPluginUrl("email_resend"), events: ["order.paid"], enabled: false, manifest: null, settings: {}, created_at: "" });
  const add = (endpoint: string, status: string, n: number) => {
    const id = crypto.randomUUID();
    sb.tables.hook_deliveries.push({ id, shop_id: shop.id, endpoint_id: endpoint, event: "order.paid", payload: { order_id: `o${n}` }, status, attempts: status === "failed" ? 5 : 1, next_attempt_at: new Date().toISOString(), last_status: 503, last_error: "busy", created_at: new Date(Date.now() - n * 1000).toISOString() });
    return id;
  };
  const f1 = add("ep-crm", "failed", 1);
  const f2 = add("ep-crm", "failed", 2);
  const ok = add("ep-crm", "delivered", 3);
  const off = add("ep-off", "failed", 4);
  return { sb, shop, app: appWith(sb, {}), f1, f2, ok, off };
}
const row = (sb: FakeSupabase, id: string) => sb.tables.hook_deliveries.find((d) => d["id"] === id)!;
const form = (fields: [string, string][]) => Object.fromEntries(fields) as Record<string, string>;

describe("失敗した配信を送り直す（0186）", () => {
  it("連携の画面に失敗した配信のチェックと送り直すボタン。選んだものだけ回数を 0 に戻して pending に", async () => {
    const s = setup();
    const b = await Browser.loggedIn(s.app, "owner@example.com", "password-123");
    const html = await (await b.get(`/admin/shops/${s.shop.id}/hooks/ep-crm`)).text();
    expect(html).toContain(`name="ids" value="${s.f1}"`);
    expect(html).not.toContain(`name="ids" value="${s.ok}"`);
    expect(html).toContain("選んだ配信を送り直す");
    // 一覧から連携の画面へ
    const list = await (await b.get(`/admin/shops/${s.shop.id}/hooks`)).text();
    expect(list).toContain(`href="/admin/shops/${s.shop.id}/hooks/ep-crm#deliveries">送り直す</a>`);
    const res = await b.post(`/admin/shops/${s.shop.id}/hooks/ep-crm/retry`, form([["ids", s.f1]]));
    expect(res.headers.get("location")).toBe(`/admin/shops/${s.shop.id}/hooks/ep-crm?flash=retried&n=1&skipped=0#deliveries`);
    expect(row(s.sb, s.f1)).toMatchObject({ status: "pending", attempts: 0 });
    expect(row(s.sb, s.f2)).toMatchObject({ status: "failed" });
    const done = await (await b.get(`/admin/shops/${s.shop.id}/hooks/ep-crm?flash=retried&n=1&skipped=0`)).text();
    expect(done).toContain("1 件の配信を送り直します");
  });

  it("すべて送り直す。止めた連携・選ばずに送った・0186 の前は送り直さない", async () => {
    const s = setup();
    const b = await Browser.loggedIn(s.app, "owner@example.com", "password-123");
    const all = await b.post(`/admin/shops/${s.shop.id}/hooks/ep-crm/retry`, { all: "1" });
    expect(all.headers.get("location")).toContain("flash=retried&n=2");
    expect(row(s.sb, s.f2)).toMatchObject({ status: "pending" });
    expect((await b.post(`/admin/shops/${s.shop.id}/hooks/ep-crm/retry`, {})).headers.get("location")).toContain("flash=retry_none");
    expect((await b.post(`/admin/shops/${s.shop.id}/hooks/ep-off/retry`, { all: "1" })).headers.get("location")).toContain("flash=retry_disabled");
    expect(row(s.sb, s.off)).toMatchObject({ status: "failed" });
    const old = setup(new FakeSupabase().appliedMigrations.filter((m) => m !== HOOK_RETRY_MIGRATION));
    const ob = await Browser.loggedIn(old.app, "owner@example.com", "password-123");
    expect(await (await ob.get(`/admin/shops/${old.shop.id}/hooks/ep-crm`)).text()).not.toContain("送り直す</button>");
    await ob.post(`/admin/shops/${old.shop.id}/hooks/ep-crm/retry`, { all: "1" });
    expect(row(old.sb, old.f1)).toMatchObject({ status: "failed" });
  });

  it("メールへ配り直し済みの LINE だけの知らせは送り直さない（件数で知らせる）", async () => {
    const s = setup();
    s.sb.tables.hook_deliveries.push({ id: crypto.randomUUID(), shop_id: s.shop.id, endpoint_id: "ep-crm", event: "order.paid", payload: { fallback_of: s.f2 }, status: "delivered", attempts: 1, next_attempt_at: new Date().toISOString(), created_at: new Date().toISOString() });
    const b = await Browser.loggedIn(s.app, "owner@example.com", "password-123");
    const res = await b.post(`/admin/shops/${s.shop.id}/hooks/ep-crm/retry`, { all: "1" });
    expect(res.headers.get("location")).toContain("flash=retried&n=1&skipped=1");
    expect(row(s.sb, s.f2)).toMatchObject({ status: "failed" });
    // 選んだものがすべて送り直さないものなら、そう知らせる
    const only = await b.post(`/admin/shops/${s.shop.id}/hooks/ep-crm/retry`, { ids: s.f2 });
    expect(only.headers.get("location")).toContain("flash=retry_skipped&skipped=1");
    expect(await (await b.get(`/admin/shops/${s.shop.id}/hooks/ep-crm?flash=retry_skipped&skipped=1`)).text()).toContain("選んだ 1 件は送り直しませんでした");
  });

  it("表の 20 件より古い失敗にも「すべて送り直す」を出す。止めた連携の失敗には一覧のリンクを出さない。監査ログの画面に名前と件数", async () => {
    const s = setup();
    for (let i = 0; i < 25; i++) s.sb.tables.hook_deliveries.push({ id: crypto.randomUUID(), shop_id: s.shop.id, endpoint_id: "ep-crm", event: "order.paid", payload: {}, status: "delivered", attempts: 1, next_attempt_at: new Date().toISOString(), created_at: new Date(Date.now() + 1000 + i).toISOString() });
    const b = await Browser.loggedIn(s.app, "owner@example.com", "password-123");
    const html = await (await b.get(`/admin/shops/${s.shop.id}/hooks/ep-crm`)).text();
    expect(html).not.toContain('name="ids"');
    expect(html).toContain("失敗した配信をすべて送り直す");
    const list = await (await b.get(`/admin/shops/${s.shop.id}/hooks`)).text();
    expect(list).not.toContain(`hooks/ep-off#deliveries`);
  });
});
