/**
 * AI 用 API の注文（0174）とお店で試着（0175）の明細の画像（メンテナの決定 2026-11-25。docs/ai-access.md §25）。
 * DB（api_order_json・api_tryon_json）は 1 件の注文・申し込みの応答の明細に、その商品の画像の候補 image_candidates（並べ順のまま、options と置き場の鍵）を付ける。
 * ここで SKU の 1 枚目を firstImageForSku（お店の画面・商品フィードと同じ一本道）で選び、MEDIA_BASE_URL の URL に直して image にする。
 * 候補は外へ返さない。候補の無い明細（注文の一覧・当てる前の DB）はそのまま（image を足さない）
 */
import type { DbClient } from "../db/client";
import { imageUrl } from "../media/images";
import { firstImageForSku } from "../products/images";

export interface OrderItemImage {
  url: string;
  thumb: string | null;
  width: number | null;
  height: number | null;
}

interface Candidate {
  options?: unknown;
  storage_key?: unknown;
  thumb_key?: unknown;
  width?: unknown;
  height?: unknown;
}

/** 明細の options（[{ key, value }]）→ SKU の options（key: 値） */
function skuOptionsOf(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(v)) return out;
  for (const o of v) {
    if (o && typeof o === "object" && typeof (o as Record<string, unknown>)["key"] === "string") {
      // null（値の無い鍵）は空の文字にする。imageMatchesSku も無い値を "" と比べる
      const val = (o as Record<string, unknown>)["value"];
      out[(o as Record<string, string>)["key"]!] = val === null || val === undefined ? "" : String(val);
    }
  }
  return out;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** 明細 1 行: image_candidates があれば image に直す */
export function withItemImage(item: Record<string, unknown>, mediaBase: string): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(item, "image_candidates")) return item;
  const { image_candidates: raw, ...rest } = item;
  const candidates = (Array.isArray(raw) ? raw : []).filter((c): c is Candidate => !!c && typeof c === "object" && typeof (c as Candidate).storage_key === "string");
  const first = firstImageForSku(candidates, skuOptionsOf(item["options"]));
  const image: OrderItemImage | null = first
    ? {
        url: imageUrl(mediaBase, first.storage_key as string),
        thumb: typeof first.thumb_key === "string" && first.thumb_key ? imageUrl(mediaBase, first.thumb_key) : null,
        width: num(first.width),
        height: num(first.height),
      }
    : null;
  return { ...rest, image };
}

/** 注文の JSON の明細すべて */
export function withOrderItemMedia<T extends Record<string, unknown>>(order: T, mediaBase: string): T {
  const items = order["items"];
  if (!Array.isArray(items)) return order;
  return { ...order, items: items.map((it) => (it && typeof it === "object" ? withItemImage(it as Record<string, unknown>, mediaBase) : it)) };
}

/**
 * 管理画面の注文・お店で試着の確認の画面の明細の商品名と画像（0196、ショップの設定 admin_item_images）。
 * 商品・画像の行は項目 catalog が無いと読めないので、DB の admin_item_media（orders・stores・実店舗の tryon で読める）から引く
 */
export interface AdminItemMedia {
  /** ショップの設定で写真を出す（DB が決める） */
  images: boolean;
  items: Map<string, { name: string; image: OrderItemImage | null }>;
}
export async function adminItemMedia(db: DbClient, shopId: string, skuIds: string[], mediaBase: string): Promise<AdminItemMedia> {
  const out = new Map<string, { name: string; image: OrderItemImage | null }>();
  if (skuIds.length === 0) return { images: false, items: out };
  const r0 = await db.rpc<{ images?: boolean; items?: Record<string, unknown>[] } | null>("admin_item_media", { p_shop_id: shopId, p_sku_ids: [...new Set(skuIds)] });
  for (const r of r0?.items ?? []) {
    const opts = r["options"] && typeof r["options"] === "object" ? Object.entries(r["options"] as Record<string, unknown>).map(([key, value]) => ({ key, value })) : [];
    const it = withItemImage({ options: opts, image_candidates: r["image_candidates"] }, mediaBase);
    out.set(String(r["sku_id"]), { name: String(r["product_name"] ?? ""), image: (it["image"] as OrderItemImage | null) ?? null });
  }
  return { images: r0?.images === true, items: out };
}

