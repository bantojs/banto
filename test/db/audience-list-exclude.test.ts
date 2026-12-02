import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, closePool, createShopFixture, createAuthUser, dbAvailable, expectDbError, getPool, resetDatabase, type Fixture } from "./harness";

/** 0190: ふつうの一覧に混ぜない会員の条件（shops.settings.audiences_list_exclude）と、その条件の商品だけの一覧 */
describe.skipIf(!dbAvailable)("ふつうの一覧に混ぜない会員の条件（0190）", () => {
  let a: Fixture;
  let gold: string;
  let app: string;
  let goldCid: string;
  let goldSid: string;
  let silverCid: string;
  let silverSid: string;
  const svc = <T>(sql: string, args: unknown[]) => asService(async (c) => (await c.query<{ r: T }>(sql, args)).rows[0]!.r);
  // p_list / p_audience は名前で渡す（ほかの引数は既定）
  const list = async (cid: string, sid: string, opts: { list?: boolean; audience?: string; q?: string; count?: boolean } = {}) => {
    const r = await svc<{ items: { slug: string }[]; total?: number }>(
      "select product_member_list($1, $2, 0, $3, p_q => $4, p_count => $5, p_list => $6, p_audience => $7) as r",
      [a.shopId, cid, sid, opts.q ?? null, opts.count ?? false, opts.list ?? false, opts.audience ?? null],
    );
    return { slugs: r.items.map((i) => i.slug).sort(), total: r.total };
  };
  const setExclude = (ids: unknown) => getPool().query("update shops set settings = settings || jsonb_build_object('audiences_list_exclude', $2::jsonb) where id = $1", [a.shopId, JSON.stringify(ids)]);

  beforeAll(async () => {
    await resetDatabase();
    a = await createShopFixture({ email: "le-a@example.com", slug: "le-a", publish: true, stock: 5 });
    const pool = getPool();
    await pool.query("update shops set settings = jsonb_build_object('modules', jsonb_build_object('audiences', true), 'members_enabled', true, 'customer_fields', $2::jsonb) where id = $1", [
      a.shopId,
      JSON.stringify([{ key: "rank", label: "ランク", type: "select", options: ["gold", "silver"] }, { key: "app", label: "アプリ", type: "select", options: ["yes"] }]),
    ]);
    gold = (await pool.query<{ id: string }>("insert into audiences (shop_id, name, condition) values ($1, 'ゴールド', $2) returning id", [a.shopId, JSON.stringify({ all: [{ member: true }, { attr: "rank", in: ["gold"] }] })])).rows[0]!.id;
    app = (await pool.query<{ id: string }>("insert into audiences (shop_id, name, condition) values ($1, 'アプリ', $2) returning id", [a.shopId, JSON.stringify({ all: [{ member: true }, { attr: "app", in: ["yes"] }] })])).rows[0]!.id;
    for (const [slug, aud, mode] of [["vip", gold, "hide"], ["early", gold, "buy"], ["apponly", app, "hide"]] as const) {
      await pool.query("insert into products (shop_id, slug, name, published, audience_id, audience_mode) values ($1, $2, $2 || ' knit', true, $3, $4)", [a.shopId, slug, aud, mode]);
    }
    await pool.query("update products set name = 'tee knit' where shop_id = $1 and slug = 'tee'", [a.shopId]);
    goldCid = (await pool.query<{ id: string }>("insert into customers (shop_id, email, attributes) values ($1, 'g@example.com', '{\"rank\":\"gold\",\"app\":\"yes\"}') returning id", [a.shopId])).rows[0]!.id;
    silverCid = (await pool.query<{ id: string }>("insert into customers (shop_id, email, attributes) values ($1, 's@example.com', '{\"rank\":\"silver\"}') returning id", [a.shopId])).rows[0]!.id;
    goldSid = await svc<string>("select member_session_start($1, $2, 0, 'web', 'x', 3600) as r", [a.shopId, goldCid]);
    silverSid = await svc<string>("select member_session_start($1, $2, 0, 'web', 'x', 3600) as r", [a.shopId, silverCid]);
  });
  afterAll(closePool);

  it("ふつうの一覧（p_list）は選んだ条件の見せない商品を足さない。件数もその後の数。p_list の無い読み取りは今までどおり", async () => {
    await setExclude([gold]);
    expect(await list(goldCid, goldSid, { list: true, count: true })).toEqual({ slugs: ["apponly", "early", "tee"], total: 3 });
    expect((await list(goldCid, goldSid, { list: true, q: "knit" })).slugs).toEqual(["apponly", "early", "tee"]);
    expect((await list(goldCid, goldSid)).slugs).toEqual(["apponly", "early", "tee", "vip"]);
    // 2 つ選ぶ
    await setExclude([gold, app]);
    expect((await list(goldCid, goldSid, { list: true })).slugs).toEqual(["early", "tee"]);
    // 設定が無い・空なら今までどおり
    await setExclude([]);
    expect((await list(goldCid, goldSid, { list: true })).slugs).toEqual(["apponly", "early", "tee", "vip"]);
    // 合わない会員は今までどおり（もともと出ない）
    await setExclude([gold]);
    expect((await list(silverCid, silverSid, { list: true })).slugs).toEqual(["early", "tee"]);
  });

  it("その条件の商品だけ（p_audience）: 会員がその条件に合うときだけ、その条件の商品（buy も）。合わない・セッションが無効なら空", async () => {
    await setExclude([gold]);
    expect((await list(goldCid, goldSid, { audience: gold, count: true }))).toEqual({ slugs: ["early", "vip"], total: 2 });
    expect((await list(silverCid, silverSid, { audience: gold })).slugs).toEqual([]);
    expect((await list(goldCid, silverSid, { audience: gold })).slugs).toEqual([]);
    expect((await list(goldCid, goldSid, { audience: "00000000-0000-4000-8000-000000000000" })).slugs).toEqual([]);
  });

  it("設定の形はトリガーが確かめる（このショップの条件だけ・重ならない・並び）。書けるのは項目 marketing", async () => {
    const other = await createShopFixture({ email: "le-b@example.com", slug: "le-b", publish: true, stock: 1 });
    const foreign = (await getPool().query<{ id: string }>("insert into audiences (shop_id, name, condition) values ($1, 'よそ', $2) returning id", [other.shopId, JSON.stringify({ member: true })])).rows[0]!.id;
    for (const bad of [[foreign], [gold, gold], "x", ["not-a-uuid"]]) {
      expect(await expectDbError(() => setExclude(bad))).toMatch(/invalid_audiences_list_exclude/);
    }
    // 運営者の JWT（owner）は書ける。項目 marketing の無いメンバーは書けない
    await asUser(a.ownerId, (c) => c.query("update shops set settings = settings || jsonb_build_object('audiences_list_exclude', $2::jsonb) where id = $1", [a.shopId, JSON.stringify([app])]));
    expect((await getPool().query("select settings->'audiences_list_exclude' as v from shops where id = $1", [a.shopId])).rows[0].v).toEqual([app]);
    const member = async (email: string, perms: string[]) => {
      const uid = await createAuthUser(email);
      const org = (await getPool().query<{ org_id: string }>("select org_id from shops where id = $1", [a.shopId])).rows[0]!.org_id;
      await getPool().query("insert into org_members (org_id, user_id, role) values ($1, $2, 'member')", [org, uid]);
      await getPool().query("insert into org_member_shops (org_id, user_id, shop_id, perms) values ($1, $2, $3, $4)", [org, uid, a.shopId, perms]);
      return uid;
    };
    const staff = await member("le-staff@example.com", ["settings"]);
    const marketer = await member("le-mkt@example.com", ["marketing", "settings"]);
    await asUser(marketer, (c) => c.query("update shops set settings = settings || jsonb_build_object('audiences_list_exclude', $2::jsonb) where id = $1", [a.shopId, JSON.stringify([gold])]));
    expect((await getPool().query("select settings->'audiences_list_exclude' as v from shops where id = $1", [a.shopId])).rows[0].v).toEqual([gold]);
    const err = await expectDbError(() => asUser(staff, (c) => c.query("update shops set settings = settings || jsonb_build_object('audiences_list_exclude', $2::jsonb) where id = $1", [a.shopId, JSON.stringify([app])])));
    expect(err).toMatch(/marketing_required/);
  });
});
