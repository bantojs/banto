import { includedTaxOf, orderTaxBreakdown, shopTaxRates, taxRoundingOf } from "../commerce/tax";

/**
 * 注文の取引明細（トラン）: 1 件の注文を、商品の明細・送料・手数料（と、明細に割り当てられていない値引き・合計との差）の行に分ける。
 * 行の金額（値引きの後、税込）を足すと注文の合計（total_jpy）になり、税率ごとの消費税額を足すと注文の税の内訳（orderTaxBreakdown）と同じになる。
 *   - 消費税は税率ごとに 1 回だけ端数を処理する（docs/tax.md）。値引きの前の行には、その税率の値引き前の合計の税額を金額の比で割り振る
 *     （端数は小数の大きい行から 1 円ずつ）。明細に割り当てられていない値引き（古い注文）は税率ごとの値引きの行にし、
 *     内訳の税額との差（負の数）をその行の税額にする
 *   - 部品から組み立てた合計と注文の合計が違う注文（取り込んだ過去の注文など）は、差を「調整」の行にする（税なし）
 * 管理画面の注文の CSV の単位「取引明細」（docs/knowledge/02-decisions.md「CSV の書き出し」）。データ取得はしない
 */

export type TxnLineType = "item" | "shipping" | "fee" | "discount" | "adjustment";

export interface TxnOrder {
  total_jpy?: number | null;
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
  /** 値引きの前の金額（税込）。値引き・調整の行は 0 */
  gross_jpy: number;
  /** この行の値引き（正の数） */
  discount_jpy: number;
  /** 値引きの後の金額（税込）。値引きの行は負の数 */
  net_jpy: number;
  /** 税率（%）。調整の行は null */
  tax_rate: number | null;
  /** うち消費税額。値引きの行は負の数、調整の行は null */
  tax_jpy: number | null;
}

/** 割り振り: total を weights の比で整数に分ける（端数は小数の大きい順、同じなら重みの大きい順・前の順） */
function apportion(total: number, weights: number[]): number[] {
  const sum = weights.reduce((n, w) => n + w, 0);
  if (sum <= 0 || total <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (total * w) / sum);
  const out = exact.map(Math.floor);
  let left = total - out.reduce((n, v) => n + v, 0);
  const order = exact.map((e, i) => i).sort((a, b) => exact[b]! - out[b]! - (exact[a]! - out[a]!) || weights[b]! - weights[a]! || a - b);
  for (let k = 0; left > 0; k++, left--) out[order[k % order.length]!]! += 1;
  return out;
}

export function transactionLines<I extends TxnItem>(order: TxnOrder, items: readonly I[], shopSettings: Record<string, unknown> | null | undefined): TxnLine<I>[] {
  const std = shopTaxRates(shopSettings).standard;
  const rate = (v: number | string | null | undefined) => (v === null || v === undefined || v === "" ? std : Number(v));
  const rounding = taxRoundingOf(order.tax_rounding ?? (shopSettings ?? {})["tax_rounding"]);
  const shipping = Math.max(0, order.shipping_jpy ?? 0);
  const fee = Math.max(0, order.fee_jpy ?? 0);
  const totalDiscount = Math.max(0, order.discount_jpy ?? 0);
  // 値引きの割り当ては orderTaxBreakdown と同じ: 明細ごとの値引き（その明細の金額まで）→ 残りは送料 → 送料を超えた分は割り当てなし
  const itemDiscount = (i: TxnItem) => Math.min(Math.max(0, i.discount_jpy ?? 0), Math.max(0, i.qty * i.unit_price_jpy));
  const itemDiscountSum = items.reduce((n, i) => n + itemDiscount(i), 0);
  const shippingDiscount = Math.min(shipping, Math.max(0, totalDiscount - itemDiscountSum));
  const unallocated = Math.max(0, totalDiscount - itemDiscountSum - shippingDiscount);

  const lines: TxnLine<I>[] = [];
  const push = (type: TxnLineType, item: I | null, gross: number, discount: number, net: number, r: number | null) => lines.push({ no: lines.length + 1, type, item, gross_jpy: gross, discount_jpy: discount, net_jpy: net, tax_rate: r, tax_jpy: r === null ? null : 0 });
  for (const i of items) {
    const gross = i.qty * i.unit_price_jpy;
    const d = itemDiscount(i);
    push("item", i, gross, d, gross - d, rate(i.tax_rate));
  }
  if (shipping > 0) push("shipping", null, shipping, shippingDiscount, shipping - shippingDiscount, rate(order.shipping_tax_rate));
  if (fee > 0) push("fee", null, fee, 0, fee, rate(order.shipping_tax_rate));
  const base = [...lines];

  // 割り当てのない値引きは、値引きの前の金額のある税率に、その合計の比で分ける（taxBreakdown と同じ分け方: 税率の高い順・端数は合計の大きい税率へ）
  const sums = new Map<number, number>();
  for (const l of base) if (l.net_jpy > 0) sums.set(l.tax_rate!, (sums.get(l.tax_rate!) ?? 0) + l.net_jpy);
  const groups = [...sums.entries()].map(([r, amount]) => ({ r, amount })).sort((a, b) => b.r - a.r);
  const positive = groups.reduce((n, g) => n + g.amount, 0);
  const discount = Math.min(unallocated, positive);
  if (discount > 0) {
    const shares = groups.map((g) => Math.floor((discount * g.amount) / positive));
    const largest = groups.reduce((best, g, k) => (g.amount > groups[best]!.amount ? k : best), 0);
    shares[largest]! += discount - shares.reduce((n, s) => n + s, 0);
    groups.forEach((g, k) => {
      if (shares[k]! > 0) push("discount", null, 0, shares[k]!, -shares[k]!, g.r);
    });
  }

  // 消費税: 値引きの前の行にはその税率の値引き前の合計の税額を割り振り、値引きの行は内訳の税額との差
  const official = new Map(orderTaxBreakdown({ ...order, items: [...items] }, shopSettings).map((g) => [g.rate, g.tax_jpy]));
  for (const g of groups) {
    const targets = base.filter((l) => l.tax_rate === g.r && l.net_jpy > 0);
    const shares = apportion(includedTaxOf(g.amount, g.r, rounding), targets.map((l) => l.net_jpy));
    targets.forEach((l, k) => (l.tax_jpy = shares[k]!));
    const dl = lines.find((l) => l.type === "discount" && l.tax_rate === g.r);
    if (dl) dl.tax_jpy = (official.get(g.r) ?? 0) - shares.reduce((n, s) => n + s, 0);
  }

  // 部品から組み立てた合計と注文の合計の差（取り込んだ過去の注文の手数料・端数など）
  if (typeof order.total_jpy === "number") {
    const diff = order.total_jpy - lines.reduce((n, l) => n + l.net_jpy, 0);
    if (diff !== 0) push("adjustment", null, 0, 0, diff, null);
  }
  // 明細も金額も無い注文も 1 行は出す（取引明細から注文が消えないように）
  if (lines.length === 0) push("adjustment", null, 0, 0, 0, null);
  return lines;
}
