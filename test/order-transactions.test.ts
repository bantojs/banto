import { describe, expect, it } from "vitest";
import { orderTaxBreakdown } from "../src/commerce/tax";
import { transactionLines, type TxnItem, type TxnOrder } from "../src/orders/transactions";

/** 注文の取引明細（src/orders/transactions.ts）: 行の金額を足すと注文の合計、税額を税率ごとに足すと注文の税の内訳 */
const settings = { tax_rate: 10, tax_rate_reduced: 8 };
const total = (o: TxnOrder, items: TxnItem[]) => items.reduce((n, i) => n + i.qty * i.unit_price_jpy, 0) + (o.shipping_jpy ?? 0) + (o.fee_jpy ?? 0) - (o.discount_jpy ?? 0);

function check(o: TxnOrder, items: TxnItem[]) {
  const lines = transactionLines(o, items, settings);
  expect(lines.reduce((n, l) => n + l.net_jpy, 0)).toBe(total(o, items));
  for (const g of orderTaxBreakdown({ ...o, items }, settings)) {
    expect(lines.filter((l) => l.tax_rate === g.rate).reduce((n, l) => n + (l.tax_jpy ?? 0), 0)).toBe(g.tax_jpy);
  }
  expect(lines.map((l) => l.no)).toEqual(lines.map((_l, i) => i + 1));
  return lines;
}

describe("取引明細", () => {
  it("明細・送料・手数料を 1 行ずつ。送料無料の値引きは送料の行に", () => {
    const lines = check({ shipping_jpy: 800, discount_jpy: 1100, fee_jpy: 330, shipping_tax_rate: 10 }, [
      { qty: 2, unit_price_jpy: 1080, tax_rate: 8, discount_jpy: 100 },
      { qty: 1, unit_price_jpy: 3300, tax_rate: 10, discount_jpy: 200 },
      { qty: 3, unit_price_jpy: 999, tax_rate: 10 },
    ]);
    expect(lines.map((l) => l.type)).toEqual(["item", "item", "item", "shipping", "fee"]);
    expect(lines[3]).toMatchObject({ gross_jpy: 800, discount_jpy: 800, net_jpy: 0, tax_jpy: 0 });
    expect(lines[0]).toMatchObject({ gross_jpy: 2160, discount_jpy: 100, net_jpy: 2060, tax_rate: 8 });
  });

  it("税率が無い明細はショップの標準税率。送料・手数料が 0 なら行を作らない", () => {
    const lines = check({ shipping_jpy: 0 }, [{ qty: 1, unit_price_jpy: 1100 }]);
    expect(lines).toEqual([expect.objectContaining({ type: "item", tax_rate: 10, tax_jpy: 100 })]);
  });

  it("明細に割り当てられていない値引き（古い注文）は値引きの行に、税は付けない", () => {
    const lines = check({ shipping_jpy: 500, discount_jpy: 1000 }, [{ qty: 1, unit_price_jpy: 5000, tax_rate: 10 }]);
    expect(lines.at(-1)).toMatchObject({ type: "discount", net_jpy: -500, tax_rate: null, tax_jpy: null });
  });

  it("端数の割り振りは税率ごとの合計に合う（四捨五入・切り上げ）", () => {
    const items = [
      { qty: 1, unit_price_jpy: 333, tax_rate: 10 },
      { qty: 1, unit_price_jpy: 333, tax_rate: 10 },
      { qty: 1, unit_price_jpy: 334, tax_rate: 10 },
      { qty: 7, unit_price_jpy: 107, tax_rate: 8 },
    ];
    for (const tax_rounding of ["floor", "round", "ceil"]) check({ shipping_jpy: 550, shipping_tax_rate: 10, tax_rounding }, items);
  });
});
