import { expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { Browser, appWith } from "./helpers";
/** 列を選ばない会員の CSV は今までのまま（列と値の書き方を固定する） */
it("会員の CSV（列を選ばない今までのリンク）の見出しと値", async () => {
  const sb = new FakeSupabase();
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "マイショップ", settings: { members_enabled: true, marketing_consent: true, customer_fields: [{ key: "rank", label: "ランク", type: "select", options: ["gold", "silver"] }, { key: "memo", label: "メモ", type: "text" }] } });
  const now = "2026-01-01T00:00:00.000Z";
  sb.tables.customers.push(
    { id: "c1", shop_id: shop.id, email: "a@example.com", name: "山田, \"太郎\"", default_address: { postal_code: "1000001", state: "東京都", city: "千代田区", line1: "1-1", line2: "ビル" , phone: "0312345678"}, attributes: { rank: "gold", memo: "=cmd" }, marketing_consent: true, marketing_consent_source: "checkout", marketing_consent_at: now, external_ref: "x1", created_at: now, last_login_at: now },
    { id: "c2", shop_id: shop.id, email: "b@example.com", name: null, default_address: {}, attributes: {}, marketing_consent: false, created_at: now },
  );
  const b = await Browser.loggedIn(appWith(sb), "owner@example.com", "password-123");
  const r = await b.get("/admin/shops/" + shop.id + "/customers.csv");
  expect(r.headers.get("content-disposition")).toBe('attachment; filename="customers-my-shop.csv"');
  const rows = (await r.text()).replace(/^\uFEFF/, "").trim().split("\r\n");
  expect(rows).toEqual([
    "id,email,name,phone,postal_code,state,city,line1,line2,created_at,last_login_at,marketing_consent,marketing_consent_at,marketing_consent_source,external_provider,external_id,rank,memo,orders_count,total_spent_jpy,last_order_at,note",
    "c2,b@example.com,,,,,,,,2026/01/01 09:00,,no,,,,,,,0,0,,",
    'c1,a@example.com,"山田, ""太郎""",0312345678,1000001,東京都,千代田区,1-1,ビル,2026/01/01 09:00,2026/01/01 09:00,yes,2026/01/01 09:00,checkout,,,gold,\'=cmd,0,0,,',
  ]);
});
