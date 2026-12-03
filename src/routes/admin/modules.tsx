import { Hono } from "hono";
import type { AppEnv } from "../../app";
import { DbError } from "../../db/client";
import { t, tf, type MessageKey } from "../../i18n";
import { AdminLayout, PageHead } from "./layout";
import { formFields, owner, param, type AdminContext } from "./context";
import { requireOwner } from "./auth";
import { loadShop } from "./shops";
import { can } from "./access";
import { MODULES, MODULE_CATEGORIES, moduleEnabled, type ModuleDef } from "../../modules/registry";
import { migrated } from "../../db/migration-state";
import { wooImport } from "../../modules/woo-import/admin";
import { couponsAdmin } from "../../modules/coupons/admin";
import { couponImport } from "../../modules/coupons/import";
import { socialLoginAdmin } from "../../modules/social-login/admin";
import { productFeedAdmin } from "../../modules/product-feed/admin";
import { ga4Admin } from "../../modules/ga4/admin";
import { receiptAdmin } from "../../modules/receipt/admin";
import { packingSlipAdmin } from "../../modules/packing-slip/admin";
import { deliveryAdmin } from "../../modules/delivery-time/admin";
import { labelsAdmin } from "../../modules/shipping-labels/admin";
import { tryonAdmin } from "../../modules/store-tryon/admin";
import { inquiriesAdmin } from "../../modules/inquiries/admin";
import { pagesAdmin } from "../../modules/pages/admin";
import { blogAdmin } from "../../modules/blog/admin";
import { embedAdmin } from "../../modules/embed/admin";
import { sizeChartsAdmin } from "../../modules/size-charts/admin";
import { careLabelsAdmin } from "../../modules/care-labels/admin";
import { audiencesAdmin } from "../../modules/audiences/admin";
import { dialogsAdmin } from "../../modules/dialogs/admin";
import { memberNewsAdmin } from "../../modules/member-news/admin";
import { codAdmin } from "../../modules/cod/admin";
import { priceRulesAdmin } from "../../modules/audiences/prices";
import { NotSavedNotice, failCode, updateShop } from "./shop-save";

/**
 * 同梱モジュールの ON/OFF（shops.settings.modules）。/admin/shops/:shopId/modules
 * モジュールの画面は ON のときだけ開ける（各モジュールの側でも確かめる）。
 * 切り替えは settings の項目に加えて、そのモジュールの項目（registry の perm）も要る。DB の banto_shops_guard（0129）と同じ判定で、
 * 項目の無い人には切り替えのボタンを出さず、何が要るかを出す（押してから DB に断られて「エラー」とだけ出るのを防ぐ）
 */
export const modules = new Hono<AppEnv>();

/** マイグレーションが当たっているモジュールだけ（当たる前は一覧に出さず、ON にもできない。CLAUDE.md §11） */
async function availableModules(c: AdminContext): Promise<ModuleDef[]> {
  const deps = { db: owner(c).db, cache: c.get("adapters").cache };
  const ok = await Promise.all(MODULES.map((m) => (m.migration ? migrated(deps, m.migration) : true)));
  return MODULES.filter((_, i) => ok[i]);
}

modules.get("/:shopId/modules", requireOwner, async (c: AdminContext) => {
  const shop = await loadShop(c, param(c, "shopId"), "settings");
  if (!shop) return c.text(t("shop.not_found"), 404);
  const saved = c.req.query("flash") === "saved";
  const failed = c.req.query("flash") === "generic";
  const forbidden = c.req.query("flash") === "forbidden";
  const access = c.get("shopAccess");
  const available = await availableModules(c);
  return c.html(
    <AdminLayout
      title={`${shop.name} · ${t("modules.title")}`}
      nav
      crumbs={[{ label: shop.name, href: `/admin/shops/${shop.id}` }, { label: t("modules.title") }]}
      shopTabs={{ shop: { id: shop.id, name: shop.name, settings: shop.settings }, access: c.get("shopAccess"), active: "modules" }}
    >
      <PageHead title={t("modules.title")} sub={t("modules.intro")} />
      {saved ? <p class="notice">{t("modules.saved")}</p> : null}
      {failed ? <p class="error">{t("modules.save_failed")}</p> : null}
      {forbidden ? <p class="error">{t("access.forbidden")}</p> : null}
      <NotSavedNotice flash={c.req.query("flash")} />
      {/* 使う仕事ごとのまとまり（メンテナの決定 2026-11-08「機能を追加は ON / OFF だけ」。設定は ON にした機能の画面で） */}
      {MODULE_CATEGORIES.map((cat) => {
        const list = available.filter((m) => m.category === cat);
        if (list.length === 0) return null;
        return (
          <section class="module-group" aria-labelledby={`modcat-${cat}`}>
            <h2 id={`modcat-${cat}`}>{t(`modcat.${cat}`)}</h2>
            <div class="grid">
              {list.map((m) => {
                const on = moduleEnabled(shop.settings, m.id);
                const allowed = can(access, m.perm);
                return (
                  <section class="card" data-module={m.id}>
                    <div class="card-head">
                      <strong>{t(m.name)}</strong>
                      <span class={`status ${on ? "on" : "off"}`}>{on ? t("modules.on") : t("modules.off")}</span>
                    </div>
                    <p class="muted">{t(m.description)}</p>
                    <div class="card-foot">
                      {allowed ? (
                        <form method="post" action={`/admin/shops/${shop.id}/modules/${m.id}/enabled`}>
                          <input type="hidden" name="enabled" value={on ? "off" : "on"} />
                          <button type="submit" class={on ? "secondary small" : "small"}>
                            {on ? t("modules.disable") : t("modules.enable")}
                          </button>
                        </form>
                      ) : (
                        <span class="muted">{tf("modules.perm_required", { perm: t(`perm.${m.perm}` as MessageKey) })}</span>
                      )}
                      {on && m.adminPath ? (
                        <a class="btn secondary small" href={`/admin/shops/${shop.id}/modules/${m.adminPath}`}>
                          {t("modules.open")}
                        </a>
                      ) : null}
                    </div>
                  </section>
                );
              })}
            </div>
          </section>
        );
      })}
    </AdminLayout>,
  );
});

/**
 * ON/OFF の切り替え。モジュールの画面（/modules/<adminPath>）とは別の URL にする。
 * 以前は /modules/<id> に POST していたため、id と adminPath が同じ「coupons」で、クーポンの作成（POST /modules/coupons）と衝突し、
 * OFF のまま切り替えられずに 404 になっていた（2026-10-16 の本番確認）。各モジュールの画面より先に登録する
 */
modules.post("/:shopId/modules/:moduleId/enabled", requireOwner, async (c: AdminContext) => {
  const shopId = param(c, "shopId");
  const shop = await loadShop(c, shopId, "settings");
  const mod = (await availableModules(c)).find((m) => m.id === param(c, "moduleId"));
  if (!shop || !mod) return c.text(t("shop.not_found"), 404);
  // DB（banto_shops_guard）も断るが、ここで先に止める（画面にボタンを出さないのと同じ判定）
  if (!can(c.get("shopAccess"), mod.perm)) return c.redirect(`/admin/shops/${shopId}/modules?flash=forbidden`);
  const f = await formFields(c);
  const current = (shop.settings ?? {})["modules"];
  const mods = { ...(current && typeof current === "object" ? (current as Record<string, unknown>) : {}), [mod.id]: f.enabled === "on" };
  try {
    await updateShop(c, shopId, { settings: { ...(shop.settings ?? {}), modules: mods } });
  } catch (e) {
    if (e instanceof DbError) return c.redirect(`/admin/shops/${shopId}/modules?flash=${failCode(e)}`);
    throw e;
  }
  return c.redirect(`/admin/shops/${shopId}/modules?flash=saved`);
});

// モジュールの画面（ON/OFF の切り替えより後に登録する）
modules.route("/:shopId/modules/woo-import", wooImport);
modules.route("/:shopId/modules/coupons/import", couponImport);
modules.route("/:shopId/modules/coupons", couponsAdmin);
modules.route("/:shopId/modules/line-login", socialLoginAdmin("line"));
modules.route("/:shopId/modules/google-login", socialLoginAdmin("google"));
modules.route("/:shopId/modules/product-feed", productFeedAdmin);
modules.route("/:shopId/modules/receipt", receiptAdmin);
modules.route("/:shopId/modules/packing-slip", packingSlipAdmin);
modules.route("/:shopId/modules/delivery-time", deliveryAdmin);
modules.route("/:shopId/modules/cod", codAdmin);
modules.route("/:shopId/modules/shipping-labels", labelsAdmin);
modules.route("/:shopId/modules/store-tryon", tryonAdmin);
modules.route("/:shopId/modules/ga4", ga4Admin);
modules.route("/:shopId/modules/inquiries", inquiriesAdmin);
modules.route("/:shopId/modules/pages", pagesAdmin);
modules.route("/:shopId/modules/blog", blogAdmin);
modules.route("/:shopId/modules/embed", embedAdmin);
modules.route("/:shopId/modules/size-charts", sizeChartsAdmin);
modules.route("/:shopId/modules/care-labels", careLabelsAdmin);
modules.route("/:shopId/modules/dialogs", dialogsAdmin);
modules.route("/:shopId/modules/member-news", memberNewsAdmin);
// 会員価格（0099）は条件の /:id より先に
modules.route("/:shopId/modules/audiences/prices", priceRulesAdmin);
modules.route("/:shopId/modules/audiences", audiencesAdmin);
