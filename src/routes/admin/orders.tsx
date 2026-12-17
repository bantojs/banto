import { Hono } from "hono";
import type { AppEnv } from "../../app";
import { DbError } from "../../db/client";
import { ADMIN_PAGE_SIZE, Pager, olderThan, readAfter, searchRows, splitPage, type PagePosition } from "./paging";
import { selectIn, selectInPaged } from "../../db/select-in";
import type { OrderItemRow, OrderRow, SkuRow } from "../../db/types";
import { t, tf, type MessageKey } from "../../i18n";
import { feeLabelFor } from "../../commerce/payment-fees";
import { formatDateTime } from "../../i18n/time";
import { mediaBaseUrl, yen } from "../common";
import { AdminLayout, PageHead } from "./layout";
import { formFields, owner, param, type AdminContext } from "./context";
import { createPrivilegedDb } from "../../db/privileged";
import { CancelError, cancelOrderWithRefund } from "../../orders/cancel";
import { actorHeader } from "../../audit";
import { requireOwner } from "./auth";
import { CarrierSelect, loadShop } from "./shops";
import { orderTaxBreakdown } from "../../commerce/tax";
import { transactionLines, type TxnLine } from "../../orders/transactions";
import { ADMIN_ITEM_MEDIA, ItemThumb, adminItemImages } from "./item-thumb";
import { adminItemMedia } from "../../orders/item-media";
import { migrated } from "../../db/migration-state";
import { optionLabel, optionNamesOf, type OptionNames } from "../../products/option-names";
import { moduleEnabled } from "../../modules/registry";
import { RECEIPT_MODULE, adminReceipt } from "../../modules/receipt/admin";
import { receiptAvailable } from "../../modules/receipt/data";
import { adminPackingSlip, packingSlipResponse, type SlipOrderRow } from "../../modules/packing-slip/admin";
import { PACKING_SLIP_MAX, PACKING_SLIP_MODULE } from "../../modules/packing-slip/render";
import { cancellable, payable, shippable, unpaid } from "../../orders/payment";
import { deliveryText } from "../../modules/delivery-time";
import { carrierLabel, defaultCarrier, isTrackingCarrier, normalizeTracking, trackingUrl } from "../../orders/tracking";
import { ORDER_NOTE_MAX_CHARS, orderTagsOf, parseOrderTags } from "../../orders/tags";
import { SearchBar, readSort, searchChips, searchHref, type SearchParams } from "./search";
import { ViewTabs, viewsOf } from "./views";
import { can } from "./access";
import { CsvExportPanel, csvBody, csvHeaders, csvName, csvNoColumns, readCsvChoice, stripConditions, type CsvColumn, type CsvPreset } from "./csv-export";
import { permLabel } from "./denied";

export const orders = new Hono<AppEnv>();

const STATUS_KEY: Record<OrderRow["status"], MessageKey> = {
  pending: "order.status.pending",
  paid: "order.status.paid",
  shipped: "order.status.shipped",
  cancelled: "order.status.cancelled",
  refunded: "order.status.refunded",
};

function statusLabel(s: OrderRow["status"]): string {
  return t(STATUS_KEY[s] ?? "order.status.paid");
}

const fmtDate = (iso: string): string => formatDateTime(iso);

/** 一覧と詳細の状態の点: 発送済み=緑、支払い済み（発送待ち）=青、ほか=灰 */
const statusDot = (s: OrderRow["status"]): string => (s === "shipped" ? "on" : s === "paid" || s === "pending" ? "info" : "off");

function flash(code: string | undefined): { kind: "ok" | "error"; text: string } | null {
  const map: Record<string, MessageKey> = { saved: "shop.saved", tags_invalid: "order.tags_invalid", masked: "order.mask_done", cancelled: "order.cancelled_ok", refunded: "order.refunded_ok", payment_recorded: "order.payment_recorded", refund_failed: "order.refund_failed", not_cancellable: "order.not_cancellable", generic: "error.generic", tracking_invalid: "tracking.invalid" };
  const key = code ? map[code] : undefined;
  if (!key) return null;
  return { kind: ["refund_failed", "not_cancellable", "generic", "tracking_invalid", "tags_invalid"].includes(code ?? "") ? "error" : "ok", text: t(key) };
}

interface OrderListRow extends OrderRow {
  number: number;
  shipping_jpy: number;
  /** 代引き手数料（0157） */
  fee_jpy?: number | null;
  /** 0017_tax */
  shipping_tax_rate?: number | string | null;
  tax_rounding?: string | null;
  /** 0018 */
  delivery?: { date?: string | null; slot?: string | null } | null;
  /** 0022 */
  tracking_carrier?: string | null;
  tracking_number?: string | null;
  /** 0106 */
  tags?: string[];
  note?: string | null;
}

/** CSV に入れる注文の上限（一覧と同じ条件の新しい順）。それより多いときは条件で絞る。全件のバックアップは docs/backup.md */
const CSV_MAX_ORDERS = 2000;

/** 書き出しの 1 行（注文ごと: item は null、明細ごと: その明細、取引明細: line がその行・商品の行なら item も） */
interface OrderCsvRow {
  o: OrderListRow;
  items: OrderItemRow[];
  item: OrderItemRow | null;
  line?: TxnLine<OrderItemRow> | null;
  ctx: { skuById: Map<string, SkuRow>; productName: Map<string, string>; product?: Map<string, TxnProduct>; categoryName?: Map<string, string>; optionNames?: OptionNames };
}
interface TxnProduct {
  id: string;
  name: string;
  brand?: string | null;
  category_id?: string | null;
}
const TXN_TYPE_LABEL: Record<TxnLine["type"], MessageKey> = { item: "csvx.txn_item", shipping: "csvx.txn_shipping", fee: "csvx.txn_fee", discount: "csvx.txn_discount", adjustment: "csvx.txn_adjustment" };
const txnSku = (r: OrderCsvRow) => (r.line?.item?.sku_id ? r.ctx.skuById.get(r.line.item.sku_id) : undefined);
const txnProduct = (r: OrderCsvRow) => {
  const sku = txnSku(r);
  return sku ? r.ctx.product?.get(sku.product_id) : undefined;
};
/** 取引明細の列の値（line が無い = 注文ごと・明細ごとの書き出しでは空） */
const txn = (f: (l: TxnLine<OrderItemRow>, r: OrderCsvRow) => unknown) => (r: OrderCsvRow) => (r.line ? f(r.line, r) : "");
const addr = (r: OrderCsvRow, k: string) => ((r.o.shipping_address ?? {}) as Record<string, unknown>)[k];
const itemCode = (r: OrderCsvRow, i: OrderItemRow) => (i.sku_id ? r.ctx.skuById.get(i.sku_id)?.code : undefined) ?? i.item_name ?? i.sku_id ?? "";
const itemProduct = (r: OrderCsvRow, i: OrderItemRow) => {
  const sku = i.sku_id ? r.ctx.skuById.get(i.sku_id) : undefined;
  return [i.item_name ?? (sku ? r.ctx.productName.get(sku.product_id) : undefined), i.item_variant ?? sku?.name].filter(Boolean).join(" / ");
};
/** 注文の書き出しの列（まとまりごと。明細の列は、注文ごとなら 1 つのセルにまとめる） */
const ORDER_CSV_COLUMNS: CsvColumn<OrderCsvRow>[] = [
  { key: "number", label: "注文番号", group: "csvx.g_order", value: (r) => r.o.number },
  { key: "date", label: "日時", group: "csvx.g_order", value: (r) => formatDateTime(r.o.created_at) },
  { key: "status", label: "状態", group: "csvx.g_order", value: (r) => r.o.status },
  { key: "payment", label: "決済", group: "csvx.g_order", value: (r) => r.o.payment_provider },
  { key: "payment_ref", label: "決済参照", group: "csvx.g_order", value: (r) => r.o.payment_ref },
  { key: "customer_id", label: "会員ID", group: "csvx.g_order", value: (r) => r.o.customer_id ?? "" },
  { key: "total", label: "合計", group: "csvx.g_amounts", value: (r) => r.o.total_jpy },
  { key: "shipping", label: "送料", group: "csvx.g_amounts", value: (r) => r.o.shipping_jpy },
  { key: "discount", label: "値引き", group: "csvx.g_amounts", value: (r) => r.o.discount_jpy ?? 0 },
  // 代引き手数料（0157）と入金の状態（0156。列が無い古い行は入金済み）
  { key: "fee", label: "手数料", group: "csvx.g_amounts", value: (r) => r.o.fee_jpy ?? 0 },
  { key: "payment_status", label: "入金", group: "csvx.g_amounts", value: (r) => (unpaid(r.o) ? "unpaid" : "paid") },
  { key: "coupon", label: "クーポン", group: "csvx.g_amounts", value: (r) => (r.o.discounts ?? []).map((d) => d.code).filter(Boolean).join(" ") },
  { key: "name", label: "氏名", group: "csvx.g_customer", pii: true, value: (r) => r.o.customer_name },
  { key: "email", label: "メール", group: "csvx.g_customer", pii: true, value: (r) => r.o.customer_email },
  { key: "phone", label: "電話", group: "csvx.g_customer", pii: true, value: (r) => addr(r, "phone") },
  { key: "postal_code", label: "郵便番号", group: "csvx.g_address", pii: true, value: (r) => addr(r, "postal_code") },
  { key: "state", label: "都道府県", group: "csvx.g_address", pii: true, value: (r) => addr(r, "state") },
  { key: "city", label: "市区町村", group: "csvx.g_address", pii: true, value: (r) => addr(r, "city") },
  { key: "line1", label: "番地", group: "csvx.g_address", pii: true, value: (r) => addr(r, "line1") },
  { key: "line2", label: "建物", group: "csvx.g_address", pii: true, value: (r) => addr(r, "line2") },
  { key: "sku", label: "品番", group: "csvx.g_items", units: ["order", "item"], value: (r) => (r.item ? itemCode(r, r.item) : r.items.map((i) => `${itemCode(r, i)} x${i.qty}`).join(" / ")) },
  { key: "product", label: "商品", group: "csvx.g_items", units: ["order", "item"], value: (r) => (r.item ? itemProduct(r, r.item) : r.items.map((i) => itemProduct(r, i)).join(" / ")) },
  { key: "qty", label: "数量", group: "csvx.g_items", units: ["order", "item"], value: (r) => (r.item ? r.item.qty : r.items.reduce((n, i) => n + i.qty, 0)) },
  { key: "unit_price", label: "単価", group: "csvx.g_items", units: ["item"], value: (r) => r.item?.unit_price_jpy ?? "" },
  { key: "subtotal", label: "小計", group: "csvx.g_items", units: ["order", "item"], value: (r) => (r.item ? r.item.unit_price_jpy * r.item.qty : r.items.reduce((n, i) => n + i.unit_price_jpy * i.qty, 0)) },
  // 取引明細（トラン）: 明細・送料・手数料を 1 行ずつ。値引きの後の金額を足すと注文の合計、税額を税率ごとに足すと注文の税の内訳（src/orders/transactions.ts）
  { key: "line_no", label: "行番号", group: "csvx.g_txn", units: ["txn"], value: txn((l) => l.no) },
  { key: "line_type", label: "行の種類", group: "csvx.g_txn", units: ["txn"], value: txn((l) => l.type) },
  { key: "line_type_label", label: "行の種類（表示）", group: "csvx.g_txn", units: ["txn"], value: txn((l) => t(TXN_TYPE_LABEL[l.type])) },
  { key: "txn_sku", label: "品番", group: "csvx.g_txn", units: ["txn"], value: txn((l, r) => (l.item ? itemCode(r, l.item) : "")) },
  { key: "txn_gtin", label: "JAN", group: "csvx.g_txn", units: ["txn"], value: txn((_l, r) => txnSku(r)?.gtin ?? "") },
  { key: "txn_product", label: "商品名", group: "csvx.g_txn", units: ["txn"], value: txn((l, r) => (l.item ? (l.item.item_name || txnProduct(r)?.name || "") : t(TXN_TYPE_LABEL[l.type]))) },
  { key: "txn_variant", label: "バリエーション", group: "csvx.g_txn", units: ["txn"], value: txn((l, r) => (l.item ? (l.item.item_variant || txnSku(r)?.name || "") : "")) },
  {
    key: "txn_options",
    label: "選択肢",
    group: "csvx.g_txn",
    units: ["txn"],
    value: txn((_l, r) =>
      Object.entries(txnSku(r)?.options ?? {})
        .map(([k, v]) => `${optionLabel(r.ctx.optionNames ?? {}, k)}=${v}`)
        .join(" / "),
    ),
  },
  { key: "txn_brand", label: "ブランド", group: "csvx.g_txn", units: ["txn"], value: txn((_l, r) => txnProduct(r)?.brand ?? "") },
  { key: "txn_category", label: "カテゴリー", group: "csvx.g_txn", units: ["txn"], value: txn((_l, r) => { const id = txnProduct(r)?.category_id; return id ? (r.ctx.categoryName?.get(id) ?? "") : ""; }) },
  { key: "txn_unit_price", label: "単価", group: "csvx.g_txn", units: ["txn"], value: txn((l) => (l.item ? l.item.unit_price_jpy : l.gross_jpy)) },
  { key: "txn_qty", label: "数量", group: "csvx.g_txn", units: ["txn"], value: txn((l) => (l.item ? l.item.qty : 1)) },
  { key: "txn_gross", label: "金額（値引き前）", group: "csvx.g_txn", units: ["txn"], value: txn((l) => l.gross_jpy) },
  { key: "txn_discount", label: "値引き", group: "csvx.g_txn", units: ["txn"], value: txn((l) => l.discount_jpy) },
  { key: "txn_net", label: "金額（税込）", group: "csvx.g_txn", units: ["txn"], value: txn((l) => l.net_jpy) },
  { key: "txn_tax_rate", label: "税率", group: "csvx.g_txn", units: ["txn"], value: txn((l) => l.tax_rate ?? "") },
  { key: "txn_tax", label: "うち消費税", group: "csvx.g_txn", units: ["txn"], value: txn((l) => l.tax_jpy ?? "") },
  { key: "txn_net_ex_tax", label: "金額（税抜）", group: "csvx.g_txn", units: ["txn"], value: txn((l) => (l.tax_jpy === null ? l.net_jpy : l.net_jpy - l.tax_jpy)) },
  { key: "shipped_at", label: "発送日時", group: "csvx.g_shipping", value: (r) => (r.o.shipped_at ? formatDateTime(r.o.shipped_at) : "") },
  { key: "carrier", label: "配送業者", group: "csvx.g_shipping", value: (r) => (r.o.tracking_carrier ? carrierLabel(r.o.tracking_carrier) : "") },
  { key: "tracking_number", label: "送り状番号", group: "csvx.g_shipping", value: (r) => r.o.tracking_number ?? "" },
  { key: "tags", label: "印", group: "csvx.g_notes", value: (r) => orderTagsOf(r.o).join(", ") },
  { key: "note", label: "メモ", group: "csvx.g_notes", pii: true, value: (r) => r.o.note ?? "" },
];
const ORDER_CSV_PRESETS: Record<string, CsvPreset> = {
  accounting: { label: "csvx.p_accounting", cols: ["number", "date", "status", "payment", "payment_ref", "total", "shipping", "discount", "fee", "payment_status", "coupon"], unit: "order" },
  shipping: { label: "csvx.p_shipping", cols: ["number", "name", "phone", "postal_code", "state", "city", "line1", "line2", "sku", "qty", "tracking_number"], unit: "order" },
  sold: { label: "csvx.p_sold", cols: ["number", "date", "sku", "product", "qty", "unit_price", "subtotal"], unit: "item" },
  txn: { label: "csvx.p_txn", cols: ["number", "date", "status", "payment", "payment_status", "customer_id", "line_no", "line_type", "txn_sku", "txn_gtin", "txn_product", "txn_variant", "txn_brand", "txn_category", "txn_unit_price", "txn_qty", "txn_gross", "txn_discount", "txn_net", "txn_tax_rate", "txn_tax", "txn_net_ex_tax"], unit: "txn" },
};
/** 列を選ばない今までの書き出しの列（見出しが違うものだけ名前を添える） */
const LEGACY_CSV: [string, string?][] = [["number"], ["date"], ["status"], ["total"], ["shipping"], ["name"], ["email"], ["phone"], ["postal_code"], ["state"], ["city"], ["line1"], ["line2"], ["sku", "明細"], ["payment"], ["payment_ref"], ["shipped_at"], ["discount"], ["coupon"], ["tags"], ["note"], ["fee", "代引き手数料"], ["payment_status"]];
/** 一覧の条件の名前（「すべて」で外すもの） */
const ORDER_CONDITIONS = ["q", "status", "tag", "payment", "paid", "from", "to", "min", "max", "sort"] as const;

/** 状態の選択肢。受付（pending）は 0156 から */
const ORDER_STATUSES = ["pending", "paid", "shipped", "cancelled", "refunded"] as const;
const ORDER_PAYMENTS = ["stripe", "komoju", "amazon_pay", "free"] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const YEN_RE = /^\d{1,9}$/;

/**
 * 一覧と CSV で共通の条件（URL の値）。形の違う値は捨てる（DB も無視する）
 */
function orderSearchParams(c: AdminContext): SearchParams {
  const v = (name: string) => (c.req.query(name) ?? "").trim();
  const status = v("status");
  const out: SearchParams = {
    q: v("q").slice(0, 100),
    status: (ORDER_STATUSES as readonly string[]).includes(status) ? status : "",
    tag: v("tag").slice(0, 40),
  };
  const payment = v("payment");
  out["payment"] = (ORDER_PAYMENTS as readonly string[]).includes(payment) ? payment : "";
  // 未入金（0156。それより前の DB では admin_search_ids が知らない条件として無視する）
  out["paid"] = v("paid") === "unpaid" ? "unpaid" : "";
  out["from"] = DATE_RE.test(v("from")) ? v("from") : "";
  out["to"] = DATE_RE.test(v("to")) ? v("to") : "";
  out["min"] = YEN_RE.test(v("min")) ? v("min") : "";
  out["max"] = YEN_RE.test(v("max")) ? v("max") : "";
  out["sort"] = readSort(v("sort")) === "old" ? "old" : "";
  return out;
}

/**
 * 一覧と CSV で共通: 条件で DB で絞り、limit 件（after より後ろ）を読む。
 * キーワードか条件があれば検索の関数（admin_search_ids）がすべて絞る（キーワードは番号・メール・氏名・電話・送り状番号・決済の参照）。
 * 条件が無ければ、新しい順に RLS 越しに読む
 */
async function listOrders(c: AdminContext, shopId: string, opts: { limit: number; after?: PagePosition }): Promise<{ rows: OrderListRow[]; params: SearchParams }> {
  const { db } = owner(c);
  const params = orderSearchParams(c);
  const { q } = params as { q: string };
  const filters = Object.fromEntries(Object.entries(params).filter(([k, v]) => k !== "q" && v !== ""));
  if (q || Object.keys(filters).length > 0) {
    const rows = await searchRows<OrderListRow>(c, { kind: "orders", shopId, q, filters, ...(opts.after ? { after: opts.after } : {}), limit: opts.limit, columns: "*" });
    return { rows, params };
  }
  const eq: Record<string, string> = { shop_id: shopId };
  const rows: OrderListRow[] = [];
  // PostgREST は 1 回 1,000 行まで。CSV のときだけ何回かに分けて読む
  for (let after = opts.after; rows.length < opts.limit; ) {
    const n = Math.min(1000, opts.limit - rows.length);
    const page = await db.from<OrderListRow>("orders").select("*", { eq, where: after ? [olderThan(after)] : [], order: "created_at.desc,id.desc", limit: n });
    rows.push(...page);
    if (page.length < n) break;
    const last = page[page.length - 1]!;
    after = { k: last.created_at, id: last.id };
  }
  return { rows, params };
}

const PAYMENT_LABEL: Record<(typeof ORDER_PAYMENTS)[number], MessageKey> = { stripe: "search.payment_stripe", komoju: "search.payment_komoju", amazon_pay: "search.payment_amazon_pay", free: "search.payment_free" };

/** 条件のチップの文字（キーワードと既定の並びはチップにしない） */
function orderChipLabel(name: string, value: string): string | null {
  if (name === "status") return `${t("order.status")}: ${statusLabel(value as OrderRow["status"])}`;
  if (name === "paid") return t("order.unpaid");
  if (name === "payment") return `${t("order.payment")}: ${t(PAYMENT_LABEL[value as (typeof ORDER_PAYMENTS)[number]] ?? "search.payment_stripe")}`;
  if (name === "from") return tf("search.chip_from", { date: value });
  if (name === "to") return tf("search.chip_to", { date: value });
  if (name === "min") return tf("search.chip_min", { yen: yen(Number(value)) });
  if (name === "max") return tf("search.chip_max", { yen: yen(Number(value)) });
  if (name === "tag") return `${t("order.tags")}: ${value}`;
  if (name === "sort") return t("search.sort_old");
  return null;
}

orders.get("/:shopId/orders", requireOwner, async (c: AdminContext) => {
  const shopId = param(c, "shopId");
  const shop = await loadShop(c, shopId, "orders");
  if (!shop) return c.text(t("shop.not_found"), 404);
  const after = readAfter(c.req.query("after"));
  if (after === null) return c.text(t("error.generic"), 400);
  const list = await listOrders(c, shopId, { limit: ADMIN_PAGE_SIZE + 1, ...(after ? { after } : {}) });
  const { params } = list;
  const page = splitPage(list.rows, (o) => o.created_at);
  const rows = page.rows;
  const base = `/admin/shops/${shop.id}/orders`;
  const listHref = searchHref(base, params);
  const query = listHref.slice(base.length);
  const tagHref = (v: string) => searchHref(base, { ...params, q: "", tag: v });
  const chips = searchChips(base, params, orderChipLabel);
  return c.html(
    <AdminLayout title={`${shop.name} · ${t("order.list")}`} nav crumbs={[{ label: shop.name, href: `/admin/shops/${shop.id}` }, { label: t("order.list") }]} shopTabs={{ shop: { id: shop.id, name: shop.name, settings: shop.settings }, access: c.get("shopAccess"), active: "orders" }}>
      <PageHead title={t("order.list")}>
        {moduleEnabled(shop.settings, PACKING_SLIP_MODULE) && rows.length > 0 ? (
          <a class="btn secondary" href={`/admin/shops/${shop.id}/packing-slips${searchHref("", { ...params, ...(after ? { after: c.req.query("after") ?? "" } : {}) })}`} target="_blank" rel="noopener">
            {t("slip.print_list")}
          </a>
        ) : null}
        <a class="btn secondary" href={`/admin/shops/${shop.id}/orders.csv${query}`}>
          {chips.length > 0 || params["q"] ? t("search.csv_filtered") : t("order.csv")}
        </a>
      </PageHead>
      <ViewTabs shopId={shop.id} screen="orders" views={viewsOf(shop.settings, "orders")} current={params} error={c.req.query("view_error")} />
      <SearchBar action={base} q={params["q"] ?? ""} placeholder={t("search.orders_placeholder")} sortable sort={readSort(params["sort"])} chips={chips} clearHref={base}>
        <label>
          {t("order.status")}
          <select name="status">
            <option value="">{t("product.state_all")}</option>
            {ORDER_STATUSES.map((st) => (
              <option value={st} selected={params["status"] === st}>
                {statusLabel(st)}
              </option>
            ))}
          </select>
        </label>
        <>
            <label>
              {t("order.payment")}
              <select name="payment">
                <option value="">{t("search.any")}</option>
                {ORDER_PAYMENTS.map((pm) => (
                  <option value={pm} selected={params["payment"] === pm}>
                    {t(PAYMENT_LABEL[pm])}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("order.payment_status")}
              <select name="paid">
                <option value="">{t("search.any")}</option>
                <option value="unpaid" selected={params["paid"] === "unpaid"}>
                  {t("order.unpaid")}
                </option>
              </select>
            </label>
            <label>
              {t("search.from")}
              <input type="date" name="from" value={params["from"] ?? ""} />
            </label>
            <label>
              {t("search.to")}
              <input type="date" name="to" value={params["to"] ?? ""} />
            </label>
            <label>
              {t("search.min")}
              <input type="number" name="min" min={0} step={1} value={params["min"] ?? ""} inputmode="numeric" />
            </label>
            <label>
              {t("search.max")}
              <input type="number" name="max" min={0} step={1} value={params["max"] ?? ""} inputmode="numeric" />
            </label>
        </>
        <label>
          {t("order.tag_filter")}
          <input type="text" name="tag" value={params["tag"] ?? ""} maxlength={40} />
        </label>
      </SearchBar>
      {rows.length === 0 ? (
        <p>{t("order.none")}</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>{t("order.id")}</th>
              <th>{t("order.date")}</th>
              <th>{t("order.customer")}</th>
              <th>{t("order.total")}</th>
              <th>{t("order.status")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => (
              <tr>
                <td>
                  <a href={`/admin/shops/${shop.id}/orders/${o.id}`}>#{o.number}</a>
                </td>
                <td>{fmtDate(o.created_at)}</td>
                <td>
                  {o.customer_name ?? "-"}
                  {orderTagsOf(o).length > 0 ? (
                    <div class="order-tags" style="margin-top:.25rem;display:flex;gap:.25rem;flex-wrap:wrap">
                      {orderTagsOf(o).map((v) => (
                        <a class="badge" href={tagHref(v)}>
                          {v}
                        </a>
                      ))}
                    </div>
                  ) : null}
                </td>
                <td>{yen(o.total_jpy)}</td>
                <td>
                  {/* 支払い済み（これから発送）= 青、発送済み = 緑、キャンセル・返金 = 灰 */}
                  <span class={`status ${statusDot(o.status)}`}>{statusLabel(o.status)}</span>
                  {unpaid(o) && (o.status === "pending" || o.status === "shipped") ? <span class="status warn">{t("order.unpaid")}</span> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Pager base={listHref} next={page.next} paged={Boolean(after)} />
      <CsvExportPanel kind="orders" action={`/admin/shops/${shop.id}/orders.csv`} params={params} columns={ORDER_CSV_COLUMNS} units={[{ key: "order", label: "csvx.u_order" }, { key: "item", label: "csvx.u_item" }, { key: "txn", label: "csvx.u_txn" }]} presets={ORDER_CSV_PRESETS} limit={CSV_MAX_ORDERS} />
    </AdminLayout>,
  );
});

/** CSV（Excel 向けに BOM 付き UTF-8）。検索条件は一覧と同じで、新しい順に CSV_MAX_ORDERS 件まで（越えたら最後の行で知らせる） */
orders.get("/:shopId/orders.csv", requireOwner, async (c: AdminContext) => {
  const shopId = param(c, "shopId");
  const shop = await loadShop(c, shopId, "orders");
  if (!shop) return c.text(t("shop.not_found"), 404);
  // 列を選ばない今までのリンクは今までの列・見出しのまま（連携先が見出しで読んでいるため）
  const picked = readCsvChoice(c, ORDER_CSV_COLUMNS, ["order", "item", "txn"], ORDER_CSV_PRESETS);
  if (picked && picked.cols.length === 0) return csvNoColumns(c);
  const choice = picked ?? { cols: LEGACY_CSV.map(([key, label]) => ({ ...ORDER_CSV_COLUMNS.find((col) => col.key === key)!, ...(label ? { label } : {}) })), unit: "order", format: "bom" as const, preset: null };
  // 範囲「すべて」: 条件を外した URL へ
  const all = stripConditions(c, `/admin/shops/${shopId}/orders.csv`, ORDER_CONDITIONS);
  if (all) return c.redirect(all);
  // 1 件多く読んで、上限で切ったかを知る（黙って切らない）
  const listed = (await listOrders(c, shopId, { limit: CSV_MAX_ORDERS + 1 })).rows;
  const truncated = listed.length > CSV_MAX_ORDERS ? { n: CSV_MAX_ORDERS, what: "csvx.what_orders" as const } : null;
  const rows = listed.slice(0, CSV_MAX_ORDERS);
  const { db } = owner(c);
  // 明細と SKU は CSV に入る注文の分だけ（ショップ全体を読むと 1,000 行で欠ける）
  const items = await selectInPaged<OrderItemRow>(db, "order_items", "*", shopId, "order_id", rows.map((o) => o.id));
  const isTxn = choice?.unit === "txn";
  // 取引明細は JAN・選択肢も（列を選んだかで読み分けない。SKU の行は CSV の注文の分だけ）
  const skus = await selectIn<SkuRow>(db, "skus", isTxn ? "id,code,name,product_id,gtin,options" : "id,code,name,product_id", shopId, "id", items.map((i) => i.sku_id).filter((id): id is string => Boolean(id)));
  const skuById = new Map(skus.map((s) => [s.id, s]));
  const itemsByOrder = new Map<string, OrderItemRow[]>();
  for (const i of items) itemsByOrder.set(i.order_id, [...(itemsByOrder.get(i.order_id) ?? []), i]);
  // 列と範囲を選んだ書き出し（メンテナの決定 2026-11-09）。商品名は明細の列を選んだときだけ読む
  const wantsProduct = choice.cols.some((col) => ["product", "txn_product", "txn_brand", "txn_category"].includes(col.key));
  const products = wantsProduct ? await selectIn<TxnProduct & Record<string, unknown>>(db, "products", isTxn ? "id,name,brand,category_id" : "id,name", shopId, "id", [...new Set(skus.map((k) => k.product_id))]) : [];
  const productName = new Map(products.map((p) => [p.id, p.name]));
  const wantsCategory = choice.cols.some((col) => col.key === "txn_category");
  const categories = wantsCategory ? await selectIn<{ id: string; name: string } & Record<string, unknown>>(db, "categories", "id,name", shopId, "id", [...new Set(products.map((p) => p.category_id).filter((id): id is string => Boolean(id)))]) : [];
  const ctx: OrderCsvRow["ctx"] = { skuById, productName, product: new Map(products.map((p) => [p.id, p])), categoryName: new Map(categories.map((k) => [k.id, k.name])), optionNames: optionNamesOf(shop.option_names) };
  const csvRows: OrderCsvRow[] = isTxn
    ? rows.flatMap((o): OrderCsvRow[] => {
        const its = itemsByOrder.get(o.id) ?? [];
        return transactionLines(o, its, shop.settings).map((line) => ({ o, items: its, item: line.item, line, ctx }));
      })
    : choice.unit === "item"
      ? rows.flatMap((o): OrderCsvRow[] => {
          const its = itemsByOrder.get(o.id) ?? [];
          return its.length > 0 ? its.map((item) => ({ o, items: its, item, ctx })) : [{ o, items: its, item: null, ctx }];
        })
      : rows.map((o) => ({ o, items: itemsByOrder.get(o.id) ?? [], item: null, ctx }));
  return c.body(csvBody(choice.cols, csvRows, choice.format, truncated), 200, csvHeaders(csvName(`orders-${shop.slug}${choice.preset ? `-${choice.preset}` : ""}`, truncated)));
});

orders.get("/:shopId/orders/:orderId", requireOwner, async (c: AdminContext) => {
  const { db } = owner(c);
  const shopId = param(c, "shopId");
  const orderId = param(c, "orderId");
  const shop = await loadShop(c, shopId, "orders");
  if (!shop) return c.text(t("shop.not_found"), 404);
  const order = await db.from<OrderListRow>("orders").selectOne("*", { eq: { id: orderId, shop_id: shopId } });
  if (!order) return c.text(t("order.not_found"), 404);
  const items = await db.from<OrderItemRow & { tax_rate?: number | string | null }>("order_items").select("*", { eq: { order_id: orderId } });
  const skus = await selectIn<SkuRow>(db, "skus", "id,code,name", shopId, "id", items.map((i) => i.sku_id).filter((id): id is string => Boolean(id)));
  const skuById = new Map(skus.map((s) => [s.id, s]));
  // 明細の商品名と、設定が ON なら写真（0196。項目 catalog が無くても読める）。写真が OFF で品名がすべて残っていれば引かない
  const skuIds = items.map((i) => i.sku_id).filter((id): id is string => Boolean(id));
  const needMedia = adminItemImages(shop.settings) || items.some((i) => !i.item_name);
  const media = needMedia && (await migrated({ db, cache: c.get("adapters").cache }, ADMIN_ITEM_MEDIA)) ? await adminItemMedia(db, shopId, skuIds, mediaBaseUrl(c)) : null;
  const showImages = media?.images === true;
  const base = `/admin/shops/${shopId}/orders/${orderId}`;
  const addr = order.shipping_address ?? null;
  const msg = flash(c.req.query("flash"));
  // 押せないものは理由を出す（メンテナの決定 2026-11-08）。判定の正は DB（cancel_order・mask_customer）
  const access = c.get("shopAccess");
  const Locked = (props: { perm: string }) => <p class="lockline">{tf("access.needs_perm", { perm: permLabel(props.perm) })}</p>;

  return c.html(
    <AdminLayout title={t("order.detail")} nav crumbs={[{ label: shop.name, href: `/admin/shops/${shop.id}` }, { label: t("order.list"), href: `/admin/shops/${shop.id}/orders` }, { label: fmtDate(order.created_at) }]} shopTabs={{ shop: { id: shop.id, name: shop.name, settings: shop.settings }, access: c.get("shopAccess"), active: "orders" }}>
      <PageHead
        title={
          <>
            #{order.number} <span class={`status ${statusDot(order.status)}`}>{statusLabel(order.status)}</span>
            {/* 支払いと発送を分けて見せる（状態は 1 つのまま、見せ方だけ） */}
            {shippable(order) ? <span class="status off">{t("order.unshipped")}</span> : null}
            {payable(order) ? <span class="status warn">{t("order.unpaid")}</span> : null}
          </>
        }
        sub={`${t("order.detail")} · ${fmtDate(order.created_at)}`}
      >
        {moduleEnabled(shop.settings, PACKING_SLIP_MODULE) && ["paid", "pending", "shipped"].includes(order.status) ? (
          <a class="btn secondary" href={`${base}/packing-slip`} target="_blank" rel="noopener">
            {t("slip.get")}
          </a>
        ) : null}
        {moduleEnabled(shop.settings, RECEIPT_MODULE) && receiptAvailable(order) ? (
          <a class="btn secondary" href={`${base}/receipt`} target="_blank" rel="noopener">
            {t("receipt.get")}
          </a>
        ) : null}
      </PageHead>
      {msg ? <p class={msg.kind === "ok" ? "notice" : "error"}>{msg.text}</p> : null}
      {typeof order.amount_paid_jpy === "number" && order.amount_paid_jpy !== order.total_jpy ? <p class="error">{t("order.paid_mismatch").replace("{paid}", yen(order.amount_paid_jpy))}</p> : null}
      <div class="split">
        <div>
          <section class="card">
            <h2>{t("order.items")}</h2>
            <table>
              <thead>
                <tr>
                  {showImages ? <th></th> : null}
                  <th>{t("sku.code")}</th>
                  <th>{t("sku.name")}</th>
                  <th class="num">{t("store.unit_price")}</th>
                  <th class="num">{t("store.qty")}</th>
                  <th class="num">{t("store.subtotal")}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it) => {
                  const sku = it.sku_id ? skuById.get(it.sku_id) : undefined;
                  const m = it.sku_id ? media?.items.get(it.sku_id) : undefined;
                  return (
                    <tr>
                      {showImages ? <td>{m?.image ? <ItemThumb image={m.image} /> : null}</td> : null}
                      <td>
                        <code>{sku?.code ?? it.sku_id ?? "-"}</code>
                      </td>
                      <td>{[it.item_name || m?.name, it.item_variant ?? sku?.name].filter(Boolean).join(" / ")}</td>
                      <td class="num">{yen(it.unit_price_jpy)}</td>
                      <td class="num">{it.qty}</td>
                      <td class="num">{yen(it.unit_price_jpy * it.qty)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <dl class="sum">
              <dt>{t("store.subtotal")}</dt>
              <dd>{yen(items.reduce((s, it) => s + it.unit_price_jpy * it.qty, 0))}</dd>
              <dt>{t("store.shipping")}</dt>
              <dd>{yen(order.shipping_jpy)}</dd>
              {order.fee_jpy ? (
                <>
                  <dt>{feeLabelFor(order.payment_provider)}</dt>
                  <dd>{yen(order.fee_jpy)}</dd>
                </>
              ) : null}
              {order.discount_jpy ? (
                <>
                  <dt>
                    {t("confirm.discount")} <span class="muted">{(order.discounts ?? []).map((d) => `${d.code ?? ""} ${d.name ?? ""}（−${yen(Number(d.amount_jpy ?? 0))}）`).join(" / ")}</span>
                  </dt>
                  <dd>−{yen(order.discount_jpy)}</dd>
                </>
              ) : null}
              <dt class="total">{t("order.total")}</dt>
              <dd class="total">{yen(order.total_jpy)}</dd>
            </dl>
            <ul class="muted">
              {orderTaxBreakdown({ ...order, items }, shop.settings).map((g) => (
                <li>{g.rate > 0 ? tf("tax.group", { rate: g.rate, amount: yen(g.amount_jpy), tax: yen(g.tax_jpy) }) : tf("tax.group_exempt", { amount: yen(g.amount_jpy) })}</li>
              ))}
            </ul>
          </section>

          {shippable(order) || order.status === "shipped" ? (
            <section class="card">
              <h2>{shippable(order) ? t("order.mark_shipped") : t("tracking.number")}</h2>
              <form method="post" action={`${base}/status`}>
                <input type="hidden" name="status" value={shippable(order) ? "shipped" : "tracking"} />
                <label for="tracking_carrier">{t("tracking.carrier")}</label>
                <CarrierSelect name="tracking_carrier" value={order.tracking_carrier ?? defaultCarrier(shop.settings)} />
                <label for="tracking_number">{t("tracking.number")}</label>
                <input id="tracking_number" name="tracking_number" value={order.tracking_number ?? ""} maxlength={60} inputmode="numeric" />
                <p class="muted">{shippable(order) ? t("tracking.hint_paid") : t("tracking.hint_shipped")}</p>
                <button type="submit">{shippable(order) ? t("order.mark_shipped") : t("tracking.save")}</button>
              </form>
            </section>
          ) : null}
        </div>

        <aside>
          <section class="card">
            <h2>{t("order.tags_title")}</h2>
            <form method="post" action={`${base}/annotate`}>
              <label for="tags">{t("order.tags")}</label>
              <input id="tags" name="tags" type="text" value={orderTagsOf(order).join(", ")} placeholder={t("order.tags_placeholder")} style="width:100%" />
              <p class="muted">{t("order.tags_hint")}</p>
              <label for="note">{t("order.note")}</label>
              <textarea id="note" name="note" rows={4} maxlength={ORDER_NOTE_MAX_CHARS} style="width:100%">
                {order.note ?? ""}
              </textarea>
              <p class="muted">{t("order.note_hint")}</p>
              <button type="submit" class="secondary">
                {t("order.tags_save")}
              </button>
            </form>
          </section>
          <section class="card">
            <h2>{t("order.customer")}</h2>
            <p>
              {order.customer_name ?? "-"}
              {order.customer_email ? (
                <>
                  <br />
                  <span class="muted">{order.customer_email}</span>
                </>
              ) : null}
            </p>
            {order.customer_id ? can(access, "customers") ? <a href={`/admin/shops/${shop.id}/customers/${order.customer_id}`}>{t("order.open_member")}</a> : <Locked perm="customers" /> : <p class="muted">{t("order.guest")}</p>}
          </section>
          <section class="card">
            <h2>{t("order.history")}</h2>
            <ol class="timeline">
              <li>
                <span class="muted">{fmtDate(order.created_at)}</span> {t("order.history_placed")}
              </li>
              {order.shipped_at ? (
                <li>
                  <span class="muted">{fmtDate(order.shipped_at)}</span> {t("order.history_shipped")}
                </li>
              ) : null}
              {order.paid_at && order.paid_at !== order.created_at ? (
                <li>
                  <span class="muted">{fmtDate(order.paid_at)}</span> {t("order.history_paid")}
                </li>
              ) : null}
              {order.status === "cancelled" || order.status === "refunded" ? (
                <li>
                  {statusLabel(order.status)}
                  {order.cancel_reason === "refused" ? `（${t("order.refused")}）` : null}
                </li>
              ) : null}
            </ol>
          </section>
          <section class="card">
            <h2>{t("order.shipping")}</h2>
            {addr ? (
              <p class="pre">
                {["postal_code", "state", "city", "line1", "line2", "name", "phone"]
                  .map((k) => addr[k])
                  .filter((v) => typeof v === "string" && v)
                  .join("\n")}
              </p>
            ) : (
              <p>-</p>
            )}
            {deliveryText(order.delivery) ? (
              <dl class="kv">
                <dt>{t("delivery.request")}</dt>
                <dd>{deliveryText(order.delivery)}</dd>
              </dl>
            ) : null}
            {order.tracking_number ? (
              <dl class="kv">
                <dt>{t("tracking.number")}</dt>
                <dd>
                  {carrierLabel(order.tracking_carrier)} <code>{order.tracking_number}</code>
                  {trackingUrl(order.tracking_carrier, order.tracking_number) ? (
                    <>
                      {" "}
                      <a href={trackingUrl(order.tracking_carrier, order.tracking_number)!} target="_blank" rel="noopener noreferrer">
                        {t("tracking.check")}
                      </a>
                    </>
                  ) : null}
                </dd>
              </dl>
            ) : null}
          </section>
          <section class="card">
            <h2>{t("order.payment")}</h2>
            <dl class="kv">
              <dt>{t("order.payment")}</dt>
              <dd>
                {order.payment_provider ?? "-"} <code>{order.payment_ref ?? ""}</code>
              </dd>
              {order.payment_status ? (
                <>
                  <dt>{t("order.payment_status")}</dt>
                  <dd>{unpaid(order) ? t("order.unpaid") : order.paid_at ? `${t("order.paid")}（${fmtDate(order.paid_at)}）` : t("order.paid")}</dd>
                </>
              ) : null}
              <dt>{t("order.id")}</dt>
              <dd>
                #{order.number} <code class="muted">{order.id}</code>
              </dd>
            </dl>
            {payable(order) ? (
              <form method="post" action={`${base}/payment`}>
                <p class="muted">{t("order.record_payment_note")}</p>
                <button type="submit">{t("order.record_payment")}</button>
              </form>
            ) : null}
          </section>
          {cancellable(order) || order.customer_email ? (
            <section class="card danger-zone">
              <h2>{t("order.danger")}</h2>
              {cancellable(order) ? (
                can(access, "orders_cancel") ? (
                  <>
                    {shippable(order) ? (
                      <form method="post" action={`${base}/status`}>
                        <input type="hidden" name="status" value="cancelled" />
                        <button type="submit" class="danger">
                          {t("order.mark_cancelled")}
                        </button>
                      </form>
                    ) : null}
                    {unpaid(order) && order.status === "shipped" ? (
                      <form method="post" action={`${base}/status`}>
                        <input type="hidden" name="status" value="cancelled" />
                        <input type="hidden" name="reason" value="refused" />
                        <button type="submit" class="danger">
                          {t("order.mark_refused")}
                        </button>
                      </form>
                    ) : null}
                    <p class="muted">{unpaid(order) ? t("order.cancel_note_unpaid") : order.payment_provider === "cod" ? t("order.cancel_note_cod_paid") : t("order.cancel_note")}</p>
                  </>
                ) : (
                  <Locked perm="orders_cancel" />
                )
              ) : null}
              {order.customer_email ? (
                can(access, "customers") ? (
                  <form method="post" action={`${base}/mask`}>
                    <button type="submit">{t("order.mask")}</button>
                  </form>
                ) : (
                  <Locked perm="customers" />
                )
              ) : null}
            </section>
          ) : null}
        </aside>
      </div>
    </AdminLayout>,
  );
});

// 領収書（同梱モジュール receipt）
orders.get("/:shopId/orders/:orderId/receipt", requireOwner, (c: AdminContext) => adminReceipt(c));
// 納品書（同梱モジュール packing_slip）。まとめては一覧と同じ条件・同じページの注文
orders.get("/:shopId/orders/:orderId/packing-slip", requireOwner, (c: AdminContext) => adminPackingSlip(c));
orders.get("/:shopId/packing-slips", requireOwner, async (c: AdminContext) => {
  const shop = await loadShop(c, param(c, "shopId"), "orders");
  if (!shop || !moduleEnabled(shop.settings, PACKING_SLIP_MODULE)) return c.notFound();
  const after = readAfter(c.req.query("after"));
  if (after === null) return c.text(t("error.generic"), 400);
  const { rows } = await listOrders(c, shop.id, { limit: PACKING_SLIP_MAX, ...(after ? { after } : {}) });
  return packingSlipResponse(c, shop, rows as unknown as SlipOrderRow[], (p) => {
    const u = new URL(c.req.url);
    u.searchParams.set("prices", p ? "1" : "0");
    return u.search;
  });
});

orders.post("/:shopId/orders/:orderId/status", requireOwner, async (c: AdminContext) => {
  const { db, session } = owner(c);
  const shopId = param(c, "shopId");
  const orderId = param(c, "orderId");
  const f = await formFields(c);
  const status = f.status;
  const back = `/admin/shops/${shopId}/orders/${orderId}`;
  if (status === "cancelled") {
    // 返金 → cancel_order（在庫戻し）。service_role 経路は privileged.ts のみ
    const cfg = c.get("adapters").config;
    const url = cfg.get("SUPABASE_URL");
    const serviceRoleKey = cfg.get("SUPABASE_SERVICE_ROLE_KEY");
    const shop = await loadShop(c, shopId, "orders_cancel");
    if (!url || !serviceRoleKey || !shop) return c.redirect(`${back}?flash=generic`);
    try {
      // 監査ログ（0051）に「誰がキャンセルしたか」を残すため、特権経路でも運営者を名乗る
      const privileged = createPrivilegedDb({ url, serviceRoleKey, fetch: c.get("deps").fetch, actor: actorHeader("user", session.user_id) });
      const r = await cancelOrderWithRefund(privileged, orderId, shopId, { config: cfg, fetch: c.get("deps").fetch, stripeAccountId: shop.stripe_account_id, ...(f.reason === "refused" ? { reason: "refused" as const } : {}) });
      return c.redirect(`${back}?flash=${r.refunded ? "refunded" : "cancelled"}`);
    } catch (e) {
      if (e instanceof CancelError) return c.redirect(`${back}?flash=${e.code === "refund_failed" ? "refund_failed" : e.code === "not_cancellable" ? "not_cancellable" : "generic"}`);
      throw e;
    }
  }
  if (status !== "shipped" && status !== "tracking") return c.redirect(`${back}?flash=generic`);
  const rawTracking = (f.tracking_number ?? "").trim();
  if (rawTracking || status === "tracking") {
    // お問い合わせ番号つき（0022 の ship_orders: 支払い済みなら発送済みにして order.shipped、発送済みなら番号だけ）
    const number = normalizeTracking(rawTracking);
    const carrier = f.tracking_carrier;
    if (!number || !isTrackingCarrier(carrier)) return c.redirect(`${back}?flash=tracking_invalid`);
    try {
      const o = await db.from<OrderListRow>("orders").selectOne("number", { eq: { id: orderId, shop_id: shopId } });
      if (!o) return c.redirect(`${back}?flash=generic`);
      const r = await db.rpc<{ shipped: number; updated: number }>("ship_orders", { p_shop_id: shopId, p_items: [{ number: o.number, carrier, tracking: number }] });
      return c.redirect(`${back}?flash=${r.shipped + r.updated > 0 ? "saved" : "generic"}`);
    } catch (e) {
      if (e instanceof DbError) return c.redirect(`${back}?flash=generic`);
      throw e;
    }
  }
  try {
    // 受付のまま（お支払い済みの paid か、未入金の pending、0156）の注文だけ。今の状態のまま変わっていなければ発送にする
    const cur = await db.from<OrderListRow>("orders").selectOne("status", { eq: { id: orderId, shop_id: shopId } });
    if (!cur || !shippable(cur)) return c.redirect(`${back}?flash=generic`);
    const rows = await db.from<OrderListRow>("orders").update({ status: "shipped", shipped_at: new Date().toISOString() }, { id: orderId, shop_id: shopId, status: cur.status });
    if (rows.length === 0) return c.redirect(`${back}?flash=generic`);
    const o = rows[0]!;
    await db.rpc("enqueue_hook", {
      p_shop_id: shopId,
      p_event: "order.shipped",
      p_payload: { order_id: o.id, order_number: o.number, shop_id: shopId, total_jpy: o.total_jpy, status: o.status, shipped_at: o.shipped_at ?? null, customer_id: o.customer_id ?? null, ...(o.payment_status ? { payment_status: o.payment_status } : {}) },
    });
  } catch (e) {
    if (e instanceof DbError) return c.redirect(`${back}?flash=generic`);
    throw e;
  }
  return c.redirect(`${back}?flash=saved`);
});

/** 入金を記録する（未入金の注文、0156。項目 orders。order.paid を出すのは DB の order_payment_record） */
orders.post("/:shopId/orders/:orderId/payment", requireOwner, async (c: AdminContext) => {
  const { db } = owner(c);
  const shopId = param(c, "shopId");
  const orderId = param(c, "orderId");
  const back = `/admin/shops/${shopId}/orders/${orderId}`;
  try {
    await db.rpc("order_payment_record", { p_shop_id: shopId, p_order_id: orderId });
  } catch (e) {
    if (e instanceof DbError) return c.redirect(`${back}?flash=generic`);
    throw e;
  }
  return c.redirect(`${back}?flash=payment_recorded`);
});

/** 印とメモを保存（0106、項目 orders。判定と形の検査は DB の order_annotate） */
orders.post("/:shopId/orders/:orderId/annotate", requireOwner, async (c: AdminContext) => {
  const shopId = param(c, "shopId");
  const orderId = param(c, "orderId");
  const shop = await loadShop(c, shopId, "orders");
  if (!shop) return c.text(t("shop.not_found"), 404);
  const back = `/admin/shops/${shopId}/orders/${orderId}`;
  const f = await formFields(c);
  try {
    await owner(c).db.rpc("order_annotate", { p_shop_id: shopId, p_order_id: orderId, p_tags: parseOrderTags(f.tags ?? ""), p_note: (f.note ?? "").slice(0, ORDER_NOTE_MAX_CHARS), p_note_set: true });
  } catch (e) {
    if (e instanceof DbError) return c.redirect(`${back}?flash=${/not_found/.test(e.message) ? "generic" : "tags_invalid"}`);
    throw e;
  }
  return c.redirect(`${back}?flash=saved`);
});

orders.post("/:shopId/orders/:orderId/mask", requireOwner, async (c: AdminContext) => {
  const { db } = owner(c);
  const shopId = param(c, "shopId");
  const orderId = param(c, "orderId");
  const order = await db.from<OrderRow>("orders").selectOne("customer_email", { eq: { id: orderId, shop_id: shopId } });
  if (!order) return c.text(t("order.not_found"), 404);
  if (order.customer_email) {
    await db.rpc("mask_customer", { p_shop_id: shopId, p_email: order.customer_email });
  }
  return c.redirect(`/admin/shops/${shopId}/orders/${orderId}?flash=masked`);
});
