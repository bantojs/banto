import { orderTaxBreakdown, shopTaxRates } from "../commerce/tax";

/**
 * 注文の取引明細（トラン）: 1 件の注文を、商品の明細・送料・手数料（と、明細に割り当てられていない値引き）の行に分ける。
 * 行の金額（値引きの後、税込）を足すと注文の合計になり、税率ごとの消費税額を足すと注文の税の内訳（orderTaxBreakdown）と同じになる。
 * 消費税は税率ごとに 1 回だけ端数を処理した額（docs/tax.md）を、その税率の行に金額の比で割り振る（端数は大きい行から 1 円ずつ）。
 * 管理画面の注文の CSV の単位「取引明細」（docs/knowledge/02-decisions.md「CSV の書き出し」）。データ取得はしない
 */

export type TxnLineType = "item" | "shipping" | "fee" | "discount";

export interface TxnOrder {
  shipping_jpy?: number | null;
  discount_jpy?: number | null;
  fee_jpy?: number | null;
  shipping_tax_rate?: number | string | null;
  tax_rounding?: string | null;
}

export interface TxnItem {
  qty: number;
  unit_price_jpy: number;
  discount_jpy?: number | null;
  tax_rate?: number | string | null;
}

export interface TxnLine<I extends TxnItem = TxnItem> {
  /** 注文の中の行番号（1 から） */
  no: number;
  type: TxnLineType;
  /** 商品の行だけ */
  item: I | null;
  /** 値引きの前の金額（税込）。値引きの行は 0 */
  gross_jpy: number;
  /** この行の値引き（正の数） */
  discount_jpy: number;
  /** 値引きの後の金額（税込）。値引きの行は負の数 */
  net_jpy: number;
  /** 税率（%）。値引きの行は null */
  tax_rate: number | null;
  /** うち消費税額。値引きの行は null */
  tax_jpy: number | null;
}

export function transactionLines<I extends TxnItem>(order: TxnOrder, items: readonly I[], shopSettings: Record<string, unknown> | null | undefined): TxnLine<I>[] {
  const std = shopTaxRates(shopSettings).standard;
  const rate = (v: number | string | null | undefined) => (v === null || v === undefined || v === "" ? std : Number(v));
  const shipping = Math.max(0, order.shipping_jpy ?? 0);
  const fee = Math.max(0, order.fee_jpy ?? 0);
  const total = Math.max(0, order.discount_jpy ?? 0);
  // 値引きの割り当ては orderTaxBreakdown と同じ: 明細ごとの値引き → 残りは送料の値引き → 送料を超えた分（古い注文など）は割り当てなし
  const itemDiscount = items.reduce((n, i) => n + Math.max(0, i.discount_jpy ?? 0), 0);
  const shippingDiscount = Math.min(shipping, Math.max(0, total - itemDiscount));
  const unallocated = Math.max(0, total - itemDiscount - shippingDiscount);

  const lines: TxnLine<I>[] = [];
  const push = (type: TxnLineType, item: I | null, gross: number, discount: number, r: number | null) => {
    const d = Math.min(Math.max(0, discount), Math.max(0, gross));
    lines.push({ no: lines.length + 1, type, item, gross_jpy: gross, discount_jpy: type === "discount" ? discount : d, net_jpy: type === "discount" ? -discount : gross - d, tax_rate: r, tax_jpy: r === null ? null : 0 });
  };
  for (const i of items) push("item", i, i.qty * i.unit_price_jpy, Math.max(0, i.discount_jpy ?? 0), rate(i.tax_rate));
  if (shipping > 0) push("shipping", null, shipping, shippingDiscount, rate(order.shipping_tax_rate));
  if (fee > 0) push("fee", null, fee, 0, rate(order.shipping_tax_rate));
  if (unallocated > 0) push("discount", null, 0, unallocated, null);

  // 税率ごとの消費税額（注文の内訳と同じ額）を、その税率の行に値引き後の金額の比で割り振る
  const groups = orderTaxBreakdown({ ...order, items: [...items] }, shopSettings);
  for (const g of groups) {
    const targets = lines.filter((l) => l.tax_rate === g.rate && l.net_jpy > 0);
    const sum = targets.reduce((n, l) => n + l.net_jpy, 0);
    if (sum <= 0) continue;
    const shares = targets.map((l) => ({ l, exact: (g.tax_jpy * l.net_jpy) / sum }));
    let left = g.tax_jpy;
    for (const s of shares) {
      s.l.tax_jpy = Math.floor(s.exact);
      left -= s.l.tax_jpy;
    }
    // 端数（1 円）は小数の大きい行から。同じなら金額の大きい行、さらに同じなら前の行
    const order2 = [...shares].sort((a, b) => b.exact - Math.floor(b.exact) - (a.exact - Math.floor(a.exact)) || b.l.net_jpy - a.l.net_jpy || a.l.no - b.l.no);
    for (let k = 0; left > 0 && order2.length > 0; k++, left--) order2[k % order2.length]!.l.tax_jpy! += 1;
  }
  return lines;
}
