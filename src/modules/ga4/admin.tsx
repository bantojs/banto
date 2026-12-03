import { Hono } from "hono";
import type { AppEnv } from "../../app";
import { DbError } from "../../db/client";
import type { ShopRow } from "../../db/types";
import { t } from "../../i18n";
import { AdminLayout, PageHead } from "../../routes/admin/layout";
import { formFields, owner, param, type AdminContext } from "../../routes/admin/context";
import { can } from "../../routes/admin/access";
import { migrated } from "../../db/migration-state";
import { sealSecret } from "../../members/secret-box";
import { bundledPluginUrl } from "../../plugins/types";
import { GA4_MP_EVENTS, GA4_MP_MIGRATION, GA4_MP_PLUGIN, GA4_MP_PURPOSE, ga4Mp, ga4MpOn } from "./mp";
import { requireOwner } from "../../routes/admin/auth";
import { loadShop } from "../../routes/admin/shops";
import { moduleEnabled } from "../registry";
import { GA4_ID_RE, GA4_MODULE, ga4Id } from "./ga4";
import { NotSavedNotice, failCode, updateShop } from "../../routes/admin/shop-save";

/**
 * 同梱モジュール「Google アナリティクス（GA4）」の設定（測定 ID。shops.settings.analytics.ga4_id）。docs/ga4.md
 *   GET/POST /admin/shops/:shopId/modules/ga4
 *   POST     /admin/shops/:shopId/modules/ga4/mp(/delete)   サーバーから購入を送る（0193、API シークレット。項目 settings と integrations）
 * 測定 ID はお客様の画面に出す値なので、公開の settings に入る（0041）。
 */
export const ga4Admin = new Hono<AppEnv>();

async function scope(c: AdminContext): Promise<ShopRow | null> {
  const shop = await loadShop(c, param(c, "shopId"), "settings");
  return shop && moduleEnabled(shop.settings, GA4_MODULE) ? shop : null;
}

ga4Admin.get("/", requireOwner, async (c: AdminContext) => {
  const shop = await scope(c);
  if (!shop) return c.notFound();
  const flash = c.req.query("flash");
  const id = ga4Id(shop.settings);
  // サーバーから送る（0193）: 秘密の保存は integrations、設定の印は settings（この画面）の項目
  const mpAvailable = can(c.get("shopAccess"), "integrations") && can(c.get("shopAccess"), "settings") && (await migrated({ db: owner(c).db, cache: c.get("adapters").cache }, GA4_MP_MIGRATION));
  const mpOn = ga4MpOn(shop.settings);
  return c.html(
    <AdminLayout title={`${shop.name} · ${t("mod.ga4.name")}`} nav crumbs={[{ label: shop.name, href: `/admin/shops/${shop.id}` }, { label: t("modules.title"), href: `/admin/shops/${shop.id}/modules` }, { label: t("mod.ga4.name") }]} shopTabs={{ shop: { id: shop.id, name: shop.name, settings: shop.settings }, access: c.get("shopAccess"), active: "modules", here: "ga4" }}>
      <PageHead title={t("mod.ga4.name")} />
      {flash === "saved" ? <p class="notice">{t("ga4.saved")}</p> : null}
      {flash === "invalid" ? <p class="error">{t("ga4.invalid")}</p> : null}
      {flash === "generic" ? <p class="error">{t("error.generic")}</p> : null}
      <NotSavedNotice flash={flash} />
      <p>{t("ga4.intro")}</p>
      <form method="post" action={`/admin/shops/${shop.id}/modules/ga4`}>
        <label for="ga4_id">{t("ga4.id")}</label>
        <input id="ga4_id" type="text" name="ga4_id" value={id ?? ""} placeholder="G-XXXXXXXXXX" pattern="[Gg]-[A-Za-z0-9]{4,20}" style="width:14rem" />
        <p class="muted">{t("ga4.id_hint")}</p>
        <p>
          <button type="submit">{t("shop.save")}</button>
        </p>
      </form>
      <p class="muted">{id ? t("ga4.status_on") : t("ga4.status_off")}</p>
      <p class="muted">{t("ga4.privacy")}</p>
      {mpAvailable ? (
        <section class="card" id="mp">
          <h2>{t("ga4.mp_title")}</h2>
          {flash === "mp_saved" ? <p class="notice">{t("ga4.mp_saved")}</p> : null}
          {flash === "mp_deleted" ? <p class="notice">{t("ga4.mp_deleted")}</p> : null}
          {flash === "mp_invalid" ? <p class="error">{t("ga4.mp_invalid")}</p> : null}
          {flash === "mp_need_id" ? <p class="error">{t("ga4.mp_need_id")}</p> : null}
          <p>{t("ga4.mp_intro")}</p>
          <p class={mpOn ? "notice" : "muted"}>{mpOn ? t("ga4.mp_on") : t("ga4.mp_off")}</p>
          <form method="post" action={`/admin/shops/${shop.id}/modules/ga4/mp`}>
            <label for="api_secret">{t("ga4.mp_secret")}</label>
            <input id="api_secret" name="api_secret" type="password" maxlength={100} autocomplete="new-password" required style="width:100%;max-width:24rem" />
            <p class="muted">{t("ga4.mp_secret_hint")}</p>
            <p>
              <button type="submit">{t("ga4.mp_save")}</button>
            </p>
          </form>
          {mpOn ? (
            <form method="post" action={`/admin/shops/${shop.id}/modules/ga4/mp/delete`}>
              <button type="submit">{t("ga4.mp_delete")}</button>
            </form>
          ) : null}
        </section>
      ) : null}
    </AdminLayout>,
  );
});

ga4Admin.post("/", requireOwner, async (c: AdminContext) => {
  const shop = await scope(c);
  if (!shop) return c.notFound();
  const base = `/admin/shops/${shop.id}/modules/ga4`;
  const raw = ((await formFields(c)).ga4_id ?? "").trim().toUpperCase();
  if (raw && !GA4_ID_RE.test(raw)) return c.redirect(`${base}?flash=invalid`);
  const current = shop.settings ?? {};
  const analytics = { ...(current["analytics"] && typeof current["analytics"] === "object" && !Array.isArray(current["analytics"]) ? (current["analytics"] as Record<string, unknown>) : {}), ga4_id: raw || null };
  try {
    await updateShop(c, shop.id, { settings: { ...current, analytics } });
  } catch (e) {
    if (e instanceof DbError) return c.redirect(`${base}?flash=${failCode(e, "invalid")}`);
    throw e;
  }
  return c.redirect(`${base}?flash=saved`);
});

/** サーバーから送る（0193）。秘密を開ける鍵はサイトの秘密（DB に鍵は無い）、受け手は同梱プラグイン ga4_mp の送信先 */
async function mpScope(c: AdminContext): Promise<ShopRow | null> {
  const shop = await loadShop(c, param(c, "shopId"), "integrations");
  if (!shop || !moduleEnabled(shop.settings, GA4_MODULE) || !can(c.get("shopAccess"), "settings")) return null;
  return (await migrated({ db: owner(c).db, cache: c.get("adapters").cache }, GA4_MP_MIGRATION)) ? shop : null;
}

const analyticsOf = (settings: Record<string, unknown> | null | undefined): Record<string, unknown> => {
  const a = settings?.["analytics"];
  return a && typeof a === "object" && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
};

type EndpointRow = { id: string; enabled: boolean };

ga4Admin.post("/mp", requireOwner, async (c: AdminContext) => {
  const shop = await mpScope(c);
  if (!shop) return c.notFound();
  const base = `/admin/shops/${shop.id}/modules/ga4`;
  if (!ga4Id(shop.settings)) return c.redirect(`${base}?flash=mp_need_id#mp`);
  const raw = ((await formFields(c)).api_secret ?? "").trim();
  const site = c.get("sessionSecret");
  if (!site || !/^[A-Za-z0-9_-]{8,100}$/.test(raw)) return c.redirect(`${base}?flash=mp_invalid#mp`);
  const { db } = owner(c);
  const url = bundledPluginUrl(GA4_MP_PLUGIN);
  try {
    await db.rpc("shop_secret_save", { p_shop_id: shop.id, p_purpose: GA4_MP_PURPOSE, p_secret_box: await sealSecret(site, shop.id, GA4_MP_PURPOSE, raw) });
    const existing = await db.from<EndpointRow>("hook_endpoints").selectOne("id,enabled", { eq: { shop_id: shop.id, url } });
    if (existing) await db.from<EndpointRow>("hook_endpoints").update({ enabled: true, events: [...GA4_MP_EVENTS] } as unknown as Partial<EndpointRow>, { id: existing.id });
    else await db.from<EndpointRow>("hook_endpoints").insert({ shop_id: shop.id, name: ga4Mp.manifest.name, url, events: [...GA4_MP_EVENTS], enabled: true, manifest: ga4Mp.manifest, settings: {} } as unknown as Partial<EndpointRow>);
    const current = shop.settings ?? {};
    const a = analyticsOf(current);
    // 送り始めた時刻（それより前の注文の取り消しは送らない）。入れ直しでは変えない
    const since = a["mp"] === true && typeof a["mp_since"] === "string" ? a["mp_since"] : new Date().toISOString();
    await updateShop(c, shop.id, { settings: { ...current, analytics: { ...a, mp: true, mp_since: since } } });
  } catch (e) {
    if (e instanceof DbError) return c.redirect(`${base}?flash=${failCode(e, "generic")}#mp`);
    throw e;
  }
  return c.redirect(`${base}?flash=mp_saved#mp`);
});

ga4Admin.post("/mp/delete", requireOwner, async (c: AdminContext) => {
  const shop = await mpScope(c);
  if (!shop) return c.notFound();
  const base = `/admin/shops/${shop.id}/modules/ga4`;
  const { db } = owner(c);
  try {
    // 先にブラウザから送る形へ戻す（秘密を消してから印を外すと、そのあいだの購入がどこからも送られない）
    const current = shop.settings ?? {};
    const { mp: _mp, mp_since: _since, ...rest } = analyticsOf(current);
    await updateShop(c, shop.id, { settings: { ...current, analytics: rest } });
    const existing = await db.from<EndpointRow>("hook_endpoints").selectOne("id,enabled", { eq: { shop_id: shop.id, url: bundledPluginUrl(GA4_MP_PLUGIN) } });
    if (existing) await db.from<EndpointRow>("hook_endpoints").update({ enabled: false }, { id: existing.id });
    await db.rpc("shop_secret_save", { p_shop_id: shop.id, p_purpose: GA4_MP_PURPOSE, p_secret_box: null });
  } catch (e) {
    if (e instanceof DbError) return c.redirect(`${base}?flash=${failCode(e, "generic")}#mp`);
    throw e;
  }
  return c.redirect(`${base}?flash=mp_deleted#mp`);
});
