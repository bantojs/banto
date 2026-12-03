import { Hono } from "hono";
import type { AppEnv } from "../../app";
import { DbError } from "../../db/client";
import type { OrderItemRow, ProductRow, ShopRow, SkuRow } from "../../db/types";
import { t } from "../../i18n";
import { AdminLayout, PageHead } from "../../routes/admin/layout";
import { formFields, owner, param, type AdminContext } from "../../routes/admin/context";
import { requireOwner } from "../../routes/admin/auth";
import { loadShop } from "../../routes/admin/shops";
import { moduleEnabled } from "../registry";
import { selectIn } from "../../db/select-in";
import { NotSavedNotice, failCode, updateShop } from "../../routes/admin/shop-save";
import { PACKING_SLIP_MODULE, packingSlipSettings, pricesOf, renderPackingSlips, type SlipOrder } from "./render";

/**
 * 同梱モジュール「納品書」（docs/packing-slip.md）。
 *   GET/POST /admin/shops/:shopId/modules/packing-slip                     設定（金額の既定・差出人・ひとこと。項目 settings）
 *   GET      /admin/shops/:shopId/orders/:orderId/packing-slip?prices=     1 件（routes/admin/orders.tsx から。項目 orders）
 *   GET      /admin/shops/:shopId/packing-slips?<一覧の条件>&prices=        一覧に出ている注文をまとめて（同上）
 */
export const packingSlipAdmin = new Hono<AppEnv>();

async function scope(c: AdminContext): Promise<ShopRow | null> {
  const shop = await loadShop(c, param(c, "shopId"), "settings");
  return shop && moduleEnabled(shop.settings, PACKING_SLIP_MODULE) ? shop : null;
}

packingSlipAdmin.get("/", requireOwner, async (c: AdminContext) => {
  const shop = await scope(c);
  if (!shop) return c.notFound();
  const s = packingSlipSettings(shop);
  const raw = ((shop.settings ?? {})["packing_slip"] ?? {}) as Record<string, unknown>;
  const flash = c.req.query("flash");
  return c.html(
    <AdminLayout title={`${shop.name} · ${t("slip.title")}`} nav crumbs={[{ label: shop.name, href: `/admin/shops/${shop.id}` }, { label: t("slip.title") }]} shopTabs={{ shop: { id: shop.id, name: shop.name, settings: shop.settings }, access: c.get("shopAccess"), active: "settings", here: "packing-slip" }}>
      <PageHead title={t("slip.title")} />
      {flash === "saved" ? <p class="notice">{t("receipt.saved")}</p> : null}
      <NotSavedNotice flash={flash} />
      <p>{t("slip.intro")}</p>
      <form method="post" action={`/admin/shops/${shop.id}/modules/packing-slip`}>
        <fieldset>
          <legend>{t("slip.prices_label")}</legend>
          <label>
            <input type="radio" name="prices" value="1" checked={s.prices} /> {t("slip.with_prices")}
          </label>
          <label>
            <input type="radio" name="prices" value="0" checked={!s.prices} /> {t("slip.without_prices")}
          </label>
          <p class="muted">{t("slip.prices_hint")}</p>
        </fieldset>
        <label for="from">{t("slip.from_label")}</label>
        <textarea id="from" name="from" rows={4} maxlength={300} placeholder={shop.name}>
          {typeof raw["from"] === "string" ? raw["from"] : ""}
        </textarea>
        <label for="message">{t("slip.message_label")}</label>
        <textarea id="message" name="message" rows={3} maxlength={500} placeholder={t("slip.message_default")}>
          {typeof raw["message"] === "string" ? raw["message"] : ""}
        </textarea>
        <p>
          <button type="submit">{t("receipt.save")}</button>
        </p>
      </form>
      <p class="muted">{t("slip.where")}</p>
    </AdminLayout>,
  );
});

packingSlipAdmin.post("/", requireOwner, async (c: AdminContext) => {
  const shop = await scope(c);
  if (!shop) return c.notFound();
  const f = await formFields(c);
  const base = `/admin/shops/${shop.id}/modules/packing-slip`;
  const packing_slip = { prices: f.prices !== "0", from: (f.from ?? "").trim().slice(0, 300), message: (f.message ?? "").trim().slice(0, 500) };
  try {
    await updateShop(c, shop.id, { settings: { ...(shop.settings ?? {}), packing_slip } });
  } catch (e) {
    if (e instanceof DbError) return c.redirect(`${base}?flash=${failCode(e)}`);
    throw e;
  }
  return c.redirect(`${base}?flash=saved`);
});

/** 納品書に載せる注文の列（取り消し・返金の注文は載せない） */
export type SlipOrderRow = Omit<SlipOrder, "items"> & { id: string; status: string };
const PRINTABLE = ["paid", "pending", "shipped"];

/** 注文（owner の JWT、RLS の経路で読んだもの）を納品書にする。明細・SKU・商品は載せる注文の分だけ読む */
export async function packingSlipResponse(c: AdminContext, shop: ShopRow, rows: SlipOrderRow[], toggle: (prices: boolean) => string): Promise<Response> {
  const { db } = owner(c);
  const orders = rows.filter((o) => PRINTABLE.includes(o.status));
  const items = await selectIn<OrderItemRow & { tax_rate?: number | string | null; discount_jpy?: number | null }>(db, "order_items", "order_id,sku_id,qty,item_name,item_variant,unit_price_jpy,tax_rate,discount_jpy", shop.id, "order_id", orders.map((o) => o.id));
  const skus = await selectIn<SkuRow>(db, "skus", "id,code,name,product_id,gtin", shop.id, "id", items.map((i) => i.sku_id).filter((id): id is string => Boolean(id)));
  const products = await selectIn<ProductRow>(db, "products", "id,name", shop.id, "id", skus.map((k) => k.product_id));
  const skuById = new Map(skus.map((k) => [k.id, k]));
  const nameOf = new Map(products.map((p) => [p.id, p.name]));
  const slips: SlipOrder[] = orders.map((o) => ({
    ...o,
    items: items
      .filter((i) => i.order_id === o.id)
      .map((i) => {
        const sku = i.sku_id ? skuById.get(i.sku_id) : undefined;
        // 取り込んだ過去の注文は取り込んだ時点の品名（0023）
        const name = [i.item_name ?? (sku && nameOf.get(sku.product_id)), i.item_variant ?? sku?.name].filter(Boolean).join(" / ");
        return { code: sku?.code ?? null, gtin: sku?.gtin?.trim() || null, name, qty: i.qty, unit_price_jpy: i.unit_price_jpy, tax_rate: i.tax_rate ?? null, discount_jpy: i.discount_jpy ?? 0 };
      }),
  }));
  const settings = packingSlipSettings(shop);
  c.header("Cache-Control", "no-store");
  return c.html(renderPackingSlips({ shopName: shop.name, settings, shopSettings: shop.settings, orders: slips, prices: pricesOf(c.req.query("prices"), settings), toggle }));
}

/** 1 件の納品書 */
export async function adminPackingSlip(c: AdminContext): Promise<Response> {
  const shopId = param(c, "shopId");
  const shop = await loadShop(c, shopId, "orders");
  if (!shop || !moduleEnabled(shop.settings, PACKING_SLIP_MODULE)) return c.notFound();
  const order = await owner(c).db.from<SlipOrderRow>("orders").selectOne("*", { eq: { id: param(c, "orderId"), shop_id: shopId } });
  if (!order || !PRINTABLE.includes(order.status)) return c.notFound();
  return packingSlipResponse(c, shop, [order], (p) => `?prices=${p ? 1 : 0}`);
}
