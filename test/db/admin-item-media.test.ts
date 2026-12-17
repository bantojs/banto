import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { asAnon, asUser, closePool, createAuthUser, createShopFixture, dbAvailable, expectDbError, getPool, resetDatabase, withRole, type Fixture } from "./harness";
import { createHash } from "node:crypto";

const hash = (t: string) => createHash("sha256").update(t).digest("hex");

/** 0196 admin_item_media: 管理画面の明細の商品名と写真。orders・stores・実店舗の tryon で読める、写真はショップの設定が ON のときだけ */
describe.skipIf(!dbAvailable)("管理画面の明細の商品名と写真（0196）", () => {
  let f: Fixture;
  let other: Fixture;
  let staff: string;
  let catalogOnly: string;
  beforeAll(async () => {
    await resetDatabase();
    f = await createShopFixture({ email: "aim@example.com", slug: "aim-shop", publish: true });
    other = await createShopFixture({ email: "aim-o@example.com", slug: "aim-other", publish: true });
    await getPool().query("insert into product_images (shop_id, product_id, storage_key, thumb_key, sort_order) values ($1, $2, 'products/a.webp', 'products/a-thumb.webp', 0)", [f.shopId, f.productId]);
    const orgId = (await getPool().query<{ org_id: string }>("select org_id from shops where id = $1", [f.shopId])).rows[0]!.org_id;
    const store = (await asUser(f.ownerId, (c) => c.query<{ id: string }>("insert into stores (org_id, name) values ($1, '渋谷店') returning id", [orgId]))).rows[0]!.id;
    await asUser(f.ownerId, (c) => c.query("insert into shop_stores (shop_id, store_id) values ($1, $2)", [f.shopId, store]));
    staff = await createAuthUser("aim-staff@example.com");
    await asUser(f.ownerId, (c) => c.query("select org_invite($1, 'aim-staff@example.com', 'member', $2::jsonb, $3)", [orgId, JSON.stringify([{ store_id: store, perms: ["tryon"] }]), hash("t-aim")]));
    await withRole("authenticated", { sub: staff, email: "aim-staff@example.com" }, (c) => c.query("select org_invitation_accept($1)", [hash("t-aim")]));
    catalogOnly = await createAuthUser("aim-cat@example.com");
    await asUser(f.ownerId, (c) => c.query("select org_invite($1, 'aim-cat@example.com', 'member', $2::jsonb, $3)", [orgId, JSON.stringify([{ shop_id: f.shopId, perms: ["catalog"] }]), hash("t-cat")]));
    await withRole("authenticated", { sub: catalogOnly, email: "aim-cat@example.com" }, (c) => c.query("select org_invitation_accept($1)", [hash("t-cat")]));
  });
  afterAll(closePool);

  type R = { images: boolean; items: { sku_id: string; product_name: string; image_candidates?: { storage_key: string }[] }[] } | null;
  const call = (uid: string, email: string, shopId: string, skus: string[]) =>
    withRole("authenticated", { sub: uid, email }, async (c) => (await c.query<{ r: R }>("select admin_item_media($1, $2::uuid[]) as r", [shopId, skus])).rows[0]!.r);

  it("商品名は返し、写真の候補は設定が ON のときだけ。ほかのショップの SKU は返さない", async () => {
    const off = await call(f.ownerId, "aim@example.com", f.shopId, [f.skuId, other.skuId]);
    expect(off!.images).toBe(false);
    expect(off!.items.map((i) => i.sku_id)).toEqual([f.skuId]);
    expect(off!.items[0]!.product_name).toBeTruthy();
    expect(off!.items[0]!.image_candidates).toBeUndefined();
    await getPool().query("update shops set settings = settings || '{\"admin_item_images\": true}'::jsonb where id = $1", [f.shopId]);
    const on = await call(f.ownerId, "aim@example.com", f.shopId, [f.skuId]);
    expect(on!.images).toBe(true);
    expect(on!.items[0]!.image_candidates!.map((i) => i.storage_key)).toEqual(["products/a.webp"]);
  });

  it("実店舗のスタッフ（tryon）は読める。catalog だけの人・ほかのショップの人は null、anon は呼べない", async () => {
    expect((await call(staff, "aim-staff@example.com", f.shopId, [f.skuId]))!.items).toHaveLength(1);
    expect(await call(catalogOnly, "aim-cat@example.com", f.shopId, [f.skuId])).toBeNull();
    expect(await call(other.ownerId, "aim-o@example.com", f.shopId, [f.skuId])).toBeNull();
    expect(await expectDbError(() => asAnon((c) => c.query("select admin_item_media($1, $2::uuid[])", [f.shopId, [f.skuId]])))).toMatch(/permission denied/);
  });
});
