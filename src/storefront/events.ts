/**
 * お店の画面で起きた出来事（商品を見た・カートに入れた・カートを見た・購入手続き・購入）。docs/storefront.md
 * コアはどの分析サービスの仕様も知らない（CLAUDE.md §2「分析はコアに入れない」）。ルートは中立の形で積むだけで、
 * 受け取って外の形にするのは同梱モジュール（例: ga4。src/storefront/head.ts の口から <head> に差し込む）。
 * 個人情報（氏名・メールアドレス・住所）は入れない。
 */
import type { Context } from "hono";
import type { AppEnv } from "../app";
import { orderTaxBreakdown } from "../commerce/tax";

export interface ShopEventItem {
  /** SKU の品番 */
  sku: string;
  name: string;
  /** SKU の名前（M・白 など） */
  variant?: string;
  /** 税込の単価（円。値引きの前） */
  price: number;
  quantity?: number;
  /** ブランド（0192 から。分かるときだけ） */
  brand?: string;
  /** 主カテゴリーの名前（分かるときだけ） */
  category?: string;
  /** 1 個あたりの値引き（円。購入のときだけ） */
  discount?: number;
}

export interface ShopEvent {
  /**
   * list_view（商品の一覧）・cart_remove（カートから減らした）・shipping_info（配送先を入れた = 最終確認画面）・payment_info（支払い方法を決めた = 最終確認画面）は 2026-12-03 から。
   * checkout_start は配送先の画面（それまでは最終確認画面）
   */
  type: "product_view" | "list_view" | "cart_add" | "cart_remove" | "cart_view" | "checkout_start" | "shipping_info" | "payment_info" | "purchase" | "article_view" | "page_view";
  /** 税込の金額（円）。purchase は支払った額（送料・手数料を含む） */
  value_jpy: number;
  items: ShopEventItem[];
  /** purchase のときの注文番号 */
  order_number?: number;
  /** purchase: 送料・手数料・うち消費税（円） */
  shipping_jpy?: number;
  fee_jpy?: number;
  tax_jpy?: number;
  /** 使ったクーポンのコード（「,」区切り） */
  coupon?: string;
  /** payment_info: 支払い方法（stripe・komoju:konbini・cod など） */
  payment_type?: string;
  /** list_view: どの一覧か（all・category:<スラッグ>・search・tag など）と表示名 */
  list?: { id: string; name: string };
  /** product_view のときの商品（0107。外部プラグインの条件に使う。ID・カテゴリー・タグだけ） */
  product?: { id: string; category_id?: string | null; tags?: string[] };
  /** article_view（0107）: ブログの記事。著者は記事の欄の文字（自由入力） */
  article?: { id: string; blog: string; handle: string; author?: string | null; tags?: string[] };
  /** page_view（0107）: ショップのページ */
  page?: { id: string; handle: string };
}

export function recordShopEvent(c: Context<AppEnv>, event: ShopEvent): void {
  c.set("shopEvents", [...(c.get("shopEvents") ?? []), event]);
}

/** 確定した注文の明細と金額の内訳（0192 の checkout_status・0193 の ga4_order_facts。個人情報は入らない） */
export interface PurchaseFacts {
  number: number;
  total_jpy: number;
  shipping_jpy?: number;
  fee_jpy?: number;
  discount_jpy?: number;
  coupons?: string[];
  shipping_tax_rate?: number | string | null;
  tax_rounding?: string | null;
  items?: { sku: string; name: string; variant: string | null; brand: string | null; category: string | null; price: number; qty: number; discount_jpy: number | null; tax_rate: number | string | null }[];
}

/** 購入の出来事（完了画面のブラウザのタグと、サーバーから送る GA4 の Measurement Protocol で同じ形）。明細が無ければ注文番号と支払った額だけ */
export function purchaseEventOf(o: PurchaseFacts, shopSettings: Record<string, unknown> | null | undefined): ShopEvent {
  const items: ShopEventItem[] = (o.items ?? []).map((i) => ({
    sku: i.sku,
    name: i.name,
    ...(i.variant ? { variant: i.variant } : {}),
    ...(i.brand ? { brand: i.brand } : {}),
    ...(i.category ? { category: i.category } : {}),
    price: i.price,
    quantity: i.qty,
    ...(i.discount_jpy && i.qty > 0 ? { discount: Math.round((i.discount_jpy / i.qty) * 100) / 100 } : {}),
  }));
  const codes = [...new Set((o.coupons ?? []).filter((x) => typeof x === "string" && x !== ""))];
  const detail = o.items
    ? {
        shipping_jpy: o.shipping_jpy ?? 0,
        fee_jpy: o.fee_jpy ?? 0,
        tax_jpy: orderTaxBreakdown(
          { shipping_jpy: o.shipping_jpy ?? 0, fee_jpy: o.fee_jpy ?? 0, discount_jpy: o.discount_jpy ?? 0, shipping_tax_rate: o.shipping_tax_rate ?? null, tax_rounding: o.tax_rounding ?? null, items: o.items.map((i) => ({ qty: i.qty, unit_price_jpy: i.price, tax_rate: i.tax_rate, discount_jpy: i.discount_jpy })) },
          shopSettings,
        ).reduce((n, g) => n + g.tax_jpy, 0),
        ...(codes.length ? { coupon: codes.join(",") } : {}),
      }
    : {};
  return { type: "purchase", value_jpy: o.total_jpy, items, order_number: o.number, ...detail };
}
