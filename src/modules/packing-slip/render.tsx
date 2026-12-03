/**
 * 納品書（同梱モジュール packing_slip、docs/packing-slip.md）。荷物に入れる紙をブラウザで印刷する HTML（1 注文 1 枚、まとめて印刷は改ページ）。
 * 金額は「あり / なし」をショップの既定で決め、印刷のたびに切り替えられる（ギフトは金額なし）。
 * 金額ありのときの税の内訳は src/commerce/tax.ts の orderTaxBreakdown だけ。データ取得はしない。
 */
import { raw } from "hono/html";
import { t, tf } from "../../i18n";
import { feeLabelFor } from "../../commerce/payment-fees";
import { formatDateTime } from "../../i18n/time";
import { orderTaxBreakdown } from "../../commerce/tax";
import { deliveryText } from "../delivery-time";
import { yen } from "../../routes/common";

export const PACKING_SLIP_MODULE = "packing_slip";

/** まとめて印刷する上限（管理画面の一覧の 1 ページと同じ） */
export const PACKING_SLIP_MAX = 50;

export interface PackingSlipSettings {
  /** 既定で金額を載せるか */
  prices: boolean;
  /** 差出人（複数行。空ならショップ名） */
  from: string;
  /** お客様へのひとこと */
  message: string;
}

export interface SlipOrder {
  number: number;
  created_at: string;
  customer_name: string | null;
  shipping_address: Record<string, unknown> | null;
  delivery?: { date?: string | null; slot?: string | null } | null;
  total_jpy: number;
  shipping_jpy?: number | null;
  fee_jpy?: number | null;
  payment_provider?: string | null;
  discount_jpy?: number | null;
  discounts?: { code?: string; amount_jpy?: number }[] | null;
  shipping_tax_rate?: number | string | null;
  tax_rounding?: string | null;
  items: { code: string | null; gtin?: string | null; name: string; qty: number; unit_price_jpy: number; tax_rate?: number | string | null; discount_jpy?: number | null }[];
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

export function packingSlipSettings(shop: { name: string; settings?: Record<string, unknown> | null }): PackingSlipSettings {
  const r = (shop.settings ?? {})["packing_slip"];
  const o = r && typeof r === "object" ? (r as Record<string, unknown>) : {};
  return { prices: o["prices"] !== false, from: str(o["from"], 300) || shop.name, message: str(o["message"], 500) || t("slip.message_default") };
}

/** 印刷のたびの切り替え（?prices=1 / 0）。無ければショップの既定 */
export const pricesOf = (q: string | undefined, s: PackingSlipSettings) => (q === "1" ? true : q === "0" ? false : s.prices);

const css = `body{font-family:-apple-system,BlinkMacSystemFont,"Hiragino Sans","Yu Gothic",Meiryo,sans-serif;color:#111;margin:0;background:#f4f5f7;font-size:14px}
.sheet{max-width:720px;margin:24px auto;background:#fff;padding:40px 48px;box-shadow:0 1px 4px rgba(0,0,0,.08)}
h1{text-align:center;letter-spacing:.4em;margin:0 0 24px;font-size:26px}.pre{white-space:pre-line}
.meta{display:flex;justify-content:space-between;gap:24px}.to{font-size:16px}.r{text-align:right}
table{width:100%;border-collapse:collapse;margin:16px 0}th,td{border-bottom:1px solid #ddd;padding:6px 4px;text-align:left}.n{text-align:right}
.tools{max-width:720px;margin:16px auto;padding:0 8px;display:flex;gap:12px;align-items:center}
@media print{body{background:#fff}.sheet{box-shadow:none;margin:0;padding:0;break-after:page}.sheet:last-child{break-after:auto}.tools{display:none}}`;

function addressLines(a: Record<string, unknown> | null): string {
  const g = (k: string) => (typeof a?.[k] === "string" ? (a[k] as string) : "");
  return [g("postal_code") ? `〒${g("postal_code")}` : "", `${g("state")}${g("city")}${g("line1")}`, g("line2")].filter(Boolean).join("\n");
}

function Slip(p: { o: SlipOrder; s: PackingSlipSettings; prices: boolean; shopSettings: Record<string, unknown> | null | undefined }) {
  const { o, s, prices } = p;
  const to = typeof o.shipping_address?.["name"] === "string" ? (o.shipping_address["name"] as string) : (o.customer_name ?? "");
  // JAN の列は、明細のどれかに JAN があるときだけ
  const jan = o.items.some((i) => i.gtin);
  const cols = (prices ? 4 : 2) + (jan ? 1 : 0);
  const row = (label: string, v: string) => (
    <tr>
      <td colspan={cols}>{label}</td>
      <td class="n">{v}</td>
    </tr>
  );
  return (
    <div class="sheet">
      <h1>{t("slip.title")}</h1>
      <div class="meta">
        <div class="to">
          <div class="pre">{addressLines(o.shipping_address)}</div>
          <div>{tf("receipt.to", { name: to })}</div>
          {typeof o.shipping_address?.["phone"] === "string" && o.shipping_address["phone"] ? <div>{tf("slip.phone", { phone: o.shipping_address["phone"] as string })}</div> : null}
          {o.customer_name && o.customer_name !== to ? <div>{tf("slip.buyer", { name: o.customer_name })}</div> : null}
        </div>
        <div class="r">
          <div>{tf("receipt.order_number", { number: o.number })}</div>
          <div>{tf("slip.order_date", { date: formatDateTime(o.created_at, { dateOnly: true }) })}</div>
          {deliveryText(o.delivery) ? <div>{`${t("delivery.request")} ${deliveryText(o.delivery)}`}</div> : null}
          <div class="pre" style="margin-top:12px">{s.from}</div>
        </div>
      </div>
      <p class="pre">{s.message}</p>
      <table>
        <thead>
          <tr>
            <th>{t("sku.code")}</th>
            {jan ? <th>{t("slip.jan")}</th> : null}
            <th>{t("receipt.item")}</th>
            {prices ? <th class="n">{t("receipt.unit_price")}</th> : null}
            <th class="n">{t("receipt.qty")}</th>
            {prices ? <th class="n">{t("receipt.line_total")}</th> : null}
          </tr>
        </thead>
        <tbody>
          {o.items.map((i) => (
            <tr>
              <td>{i.code ?? ""}</td>
              {jan ? <td>{i.gtin ?? ""}</td> : null}
              <td>{i.name}</td>
              {prices ? <td class="n">{yen(i.unit_price_jpy)}</td> : null}
              <td class="n">{i.qty}</td>
              {prices ? <td class="n">{yen(i.unit_price_jpy * i.qty)}</td> : null}
            </tr>
          ))}
          {prices ? (
            <>
              {o.shipping_jpy ? row(t("receipt.shipping"), yen(o.shipping_jpy)) : null}
              {o.fee_jpy ? row(feeLabelFor(o.payment_provider), yen(o.fee_jpy)) : null}
              {(o.discounts ?? []).map((d) => row(tf("receipt.discount", { code: String(d.code ?? "") }), `−${yen(Number(d.amount_jpy ?? 0))}`))}
              {row(t("receipt.total"), yen(o.total_jpy))}
              {orderTaxBreakdown(o, p.shopSettings)
                .filter((g) => g.rate > 0)
                .map((g) => row(`${tf("receipt.rate", { rate: g.rate })} ${yen(g.amount_jpy)}`, `${t("receipt.tax_amount")} ${yen(g.tax_jpy)}`))}
            </>
          ) : (
            <tr>
              <th colspan={cols}>{t("slip.count")}</th>
              <th class="n">{o.items.reduce((n, i) => n + i.qty, 0)}</th>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

/** 納品書の HTML（1 枚以上）。toggle は金額あり / なしを切り替えるリンク（今の URL の prices だけを変えたもの） */
export function renderPackingSlips(p: { shopName: string; settings: PackingSlipSettings; shopSettings: Record<string, unknown> | null | undefined; orders: SlipOrder[]; prices: boolean; toggle: (prices: boolean) => string }): string {
  const html = (
    <html lang="ja">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{`${t("slip.title")} · ${p.shopName}`}</title>
        <style>{raw(css)}</style>
      </head>
      <body>
        <div class="tools">
          <span>{tf("slip.count_orders", { n: p.orders.length })}</span>
          {p.prices ? <a href={p.toggle(false)}>{t("slip.without_prices")}</a> : <a href={p.toggle(true)}>{t("slip.with_prices")}</a>}
          <button type="button" onclick="window.print()">
            {t("receipt.print")}
          </button>
        </div>
        {p.orders.length === 0 ? <p class="tools">{t("slip.none")}</p> : p.orders.map((o) => <Slip o={o} s={p.settings} prices={p.prices} shopSettings={p.shopSettings} />)}
      </body>
    </html>
  );
  return `<!doctype html>${html}`;
}
