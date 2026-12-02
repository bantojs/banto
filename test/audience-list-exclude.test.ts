import { afterEach, describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { BASE, Browser, appWith, memberLogin, memberMail } from "./helpers";
import { issueTokens } from "../src/members/auth";
import { BUNDLED_MIGRATIONS } from "../src/db/migrations";
import { productBlocksOf, productsLine } from "../src/pages/blocks";
import { markdownToHtml } from "../src/pages/markdown";
import { pageEditorClient } from "../src/content/editor-client";

/** 0190: 会員限定の商品をふつうの一覧に混ぜない会員の条件と、その条件の商品だけの一覧（docs/audiences.md「会員限定の商品」） */

const GOLD = "11111111-1111-4111-8111-111111111111";
const APP = "22222222-2222-4222-8222-222222222222";
let dispose: (() => void) | null = null;
afterEach(() => {
  dispose?.();
  dispose = null;
});

function setup(opts: { applied?: string[]; exclude?: string[] } = {}) {
  const sb = new FakeSupabase(opts.applied ? { appliedMigrations: opts.applied } : {});
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, {
    slug: "my-shop", name: "S", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c",
    settings: { members_enabled: true, modules: { audiences: true }, customer_fields: [{ key: "rank", label: "ランク", type: "select", options: ["gold", "silver"] }, { key: "app", label: "アプリ", type: "select", options: ["yes"] }], ...(opts.exclude ? { audiences_list_exclude: opts.exclude } : {}) },
  });
  sb.tables.audiences.push({ id: GOLD, shop_id: shop.id, name: "ゴールド", condition: { all: [{ member: true }, { attr: "rank", in: ["gold"] }] } });
  sb.tables.audiences.push({ id: APP, shop_id: shop.id, name: "アプリ会員", condition: { all: [{ member: true }, { attr: "app", in: ["yes"] }] } });
  const knit = sb.addCategory(shop.id, { slug: "knitwear", name: "ニット" });
  const add = (slug: string, fields: Record<string, unknown>) => {
    const p = sb.addProduct(shop.id, { slug, name: `${slug.toUpperCase()} knit`, published: true, category_id: knit.id, ...fields });
    const k = sb.addSku(shop.id, p.id, { code: `${slug}-1`, price_jpy: 5000, available: 3 });
    return { p, k };
  };
  const tee = add("tee", {});
  const vip = add("vip", { audience_id: GOLD, audience_mode: "hide", tags: ["vip"] });
  const early = add("early", { audience_id: GOLD, audience_mode: "buy" });
  const appOnly = add("apponly", { audience_id: APP, audience_mode: "hide" });
  sb.tables.customers.push({ id: crypto.randomUUID(), shop_id: shop.id, email: "gold@example.com", session_epoch: 0, attributes: { rank: "gold", app: "yes" } });
  sb.tables.customers.push({ id: crypto.randomUUID(), shop_id: shop.id, email: "silver@example.com", session_epoch: 0, attributes: { rank: "silver" } });
  const mail = memberMail(sb, shop.id);
  dispose = mail.dispose;
  const app = appWith(sb, { RESEND_API_KEY: "re_test" });
  return { sb, shop, app, mail, tee, vip, early, appOnly };
}

const slugsIn = (html: string) => [...html.matchAll(/\/my-shop\/products\/([a-z]+)"/g)].map((m) => m[1]!).filter((v, i, a) => a.indexOf(v) === i).sort();

describe("ふつうの一覧に混ぜない会員の条件（0190）", () => {
  it("選んだ条件の見せない商品は、合う会員にもすべての商品・検索・タグの一覧に出ない。選んでいない条件・だれにでも見せる商品は今までどおり", async () => {
    const { app, mail } = setup({ exclude: [GOLD] });
    const gold = new Browser(app, BASE);
    await memberLogin(gold, mail, "/my-shop", "gold@example.com");
    expect(slugsIn(await (await gold.get("/my-shop/products")).text())).toEqual(["apponly", "early", "tee"]);
    expect(slugsIn(await (await gold.get("/my-shop/products?q=knit")).text())).toEqual(["apponly", "early", "tee"]);
    expect(slugsIn(await (await gold.get("/my-shop/products?tag=vip")).text())).toEqual([]);
    expect(slugsIn(await (await gold.get("/my-shop/categories/knitwear")).text())).toEqual(["apponly", "early", "tee"]);
    // 商品ページ・カートは今までどおり
    expect(await (await gold.get("/my-shop/products/vip")).text()).toContain("カートに入れる");
  });

  it("その条件の商品だけの一覧（?audience=）: 合う会員にだけ、その条件の商品（だれにでも見せるものも）。合わない会員・ゲストは空", async () => {
    const { app, mail } = setup({ exclude: [GOLD] });
    const gold = new Browser(app, BASE);
    await memberLogin(gold, mail, "/my-shop", "gold@example.com");
    expect(slugsIn(await (await gold.get(`/my-shop/products?audience=${GOLD}`)).text())).toEqual(["early", "vip"]);
    // タグと組み合わせる
    expect(slugsIn(await (await gold.get(`/my-shop/products?audience=${GOLD}&tag=vip`)).text())).toEqual(["vip"]);
    const silver = new Browser(app, BASE);
    await memberLogin(silver, mail, "/my-shop", "silver@example.com");
    expect(slugsIn(await (await silver.get(`/my-shop/products?audience=${GOLD}`)).text())).toEqual([]);
    expect(slugsIn(await (await new Browser(app, BASE).get(`/my-shop/products?audience=${GOLD}`)).text())).toEqual([]);
    // 形の違う値は無いのと同じ（すべての商品）
    expect(slugsIn(await (await gold.get("/my-shop/products?audience=nope")).text())).toEqual(["apponly", "early", "tee"]);
  });

  it("設定が無ければ今までどおり合う会員の一覧に足す。ゲスト・合わない会員の見え方は変わらない", async () => {
    const { app, mail } = setup();
    const gold = new Browser(app, BASE);
    await memberLogin(gold, mail, "/my-shop", "gold@example.com");
    expect(slugsIn(await (await gold.get("/my-shop/products")).text())).toEqual(["apponly", "early", "tee", "vip"]);
    expect(slugsIn(await (await new Browser(app, BASE).get("/my-shop/products")).text())).toEqual(["early", "tee"]);
  });

  it("条件を 2 つ選べばどちらも外す", async () => {
    const { app, mail } = setup({ exclude: [GOLD, APP] });
    const gold = new Browser(app, BASE);
    await memberLogin(gold, mail, "/my-shop", "gold@example.com");
    expect(slugsIn(await (await gold.get("/my-shop/products")).text())).toEqual(["early", "tee"]);
  });

  it("0190 の前は今までどおり（混ぜない設定は効かず、?audience= は空）", async () => {
    const { app, mail } = setup({ exclude: [GOLD], applied: BUNDLED_MIGRATIONS.filter((v) => v !== "0190_list_exclude_audiences") });
    const gold = new Browser(app, BASE);
    await memberLogin(gold, mail, "/my-shop", "gold@example.com");
    expect(slugsIn(await (await gold.get("/my-shop/products")).text())).toEqual(["apponly", "early", "tee", "vip"]);
    expect(slugsIn(await (await gold.get(`/my-shop/products?audience=${GOLD}`)).text())).toEqual([]);
  });

  it("ヘッドレス: 会員トークンの一覧も外し、件数もその後の数。audience= はその条件だけ。形の違う audience は 400", async () => {
    const { app, shop, sb } = setup({ exclude: [GOLD] });
    const goldId = String(sb.tables.customers.find((c) => c["email"] === "gold@example.com")!["id"]);
    const sid = crypto.randomUUID();
    sb.memberSessions.push({ id: sid, shop_id: shop.id, customer_id: goldId, session_epoch: 0, kind: "api", label: null, refresh_gen: 0, rotated_at: null, created_at: new Date().toISOString(), last_seen_at: new Date().toISOString(), expires_at: Date.now() + 3600_000, revoked_at: null });
    const tok = (await issueTokens("test-session-secret", shop.id, goldId, 0, { sid, gen: 0, expiresAt: Math.floor(Date.now() / 1000) + 3600 })).access_token;
    const get = async (path: string, token?: string) => app.request(`${BASE}/api/shops/my-shop${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    const list = (await (await get("/products", tok)).json()) as { products: { slug: string }[]; total: number };
    expect(list.products.map((p) => p.slug).sort()).toEqual(["apponly", "early", "tee"]);
    expect(list.total).toBe(3);
    const only = (await (await get(`/products?audience=${GOLD}`, tok)).json()) as { products: { slug: string }[] };
    expect(only.products.map((p) => p.slug).sort()).toEqual(["early", "vip"]);
    expect(((await (await get(`/products?audience=${GOLD}`)).json()) as { products: unknown[] }).products).toEqual([]);
    expect((await get("/products?audience=nope", tok)).status).toBe(400);
  });

  it("管理画面: 条件に印を付けて保存する。0190 の前は欄を出さない", async () => {
    const { app, shop, sb } = setup();
    const b = await Browser.loggedIn(app, "owner@example.com", "password-123");
    const base = `/admin/shops/${shop.id}/modules/audiences`;
    const html = await (await b.get(base)).text();
    expect(html).toContain("ふつうの一覧に混ぜない条件");
    expect(html).toContain(`?audience=${GOLD}`);
    const res = await b.post(`${base}/list-exclude`, { [`ex_${GOLD}`]: "on", "ex_33333333-3333-4333-8333-333333333333": "on" });
    expect(res.headers.get("location")).toContain("flash=list_saved");
    expect((sb.tables.shops[0]!["settings"] as Record<string, unknown>)["audiences_list_exclude"]).toEqual([GOLD]);
    await b.post(`${base}/list-exclude`, {});
    expect((sb.tables.shops[0]!["settings"] as Record<string, unknown>)["audiences_list_exclude"]).toEqual([]);
    const before = setup({ applied: BUNDLED_MIGRATIONS.filter((v) => v !== "0190_list_exclude_audiences") });
    const b2 = await Browser.loggedIn(before.app, "owner@example.com", "password-123");
    expect(await (await b2.get(`/admin/shops/${before.shop.id}/modules/audiences`)).text()).not.toContain("ふつうの一覧に混ぜない条件");
  });

  it("本文の ::: products audience=<条件> を読み書きできる（似た商品とは組み合わせない・形の違う値は受けない）", () => {
    const [b] = productBlocksOf(`::: products audience=${GOLD} tag=vip limit=4`);
    expect(b).toMatchObject({ audience: GOLD, tag: "vip", limit: 4 });
    expect(productsLine(b!)).toContain(`audience=${GOLD}`);
    expect(productBlocksOf("::: products audience=nope")).toEqual([]);
    expect(productBlocksOf(`::: products related=@product audience=${GOLD}`)).toEqual([]);
  });

  it("見たままの編集: 書式 → 編集の HTML（data-audience）→ 書式で audience= が残る", () => {
    const html = markdownToHtml(`::: products audience=${GOLD} tag=vip limit=4`, { mediaBase: "https://m.example" });
    expect(html).toContain(`data-audience="${GOLD}"`);
    type N = { nodeType: number; nodeName: string; childNodes: N[]; textContent: string; getAttribute?: (k: string) => string | null };
    const attrs = Object.fromEntries([...html.matchAll(/(data-[a-z-]+)="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
    const box: N = { nodeType: 1, nodeName: "DIV", childNodes: [], textContent: "", getAttribute: (k) => attrs[k] ?? null };
    const root: N = { nodeType: 1, nodeName: "DIV", childNodes: [box], textContent: "", getAttribute: () => null };
    expect(pageEditorClient().toMarkdown(root as never)).toBe(`::: products tag=vip audience=${GOLD} limit=4 layout=grid sort=new`);
  });
});
