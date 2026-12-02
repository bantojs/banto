/**
 * 会員ごとの発行済みのクーポン（0191、メンテナの決定 2026-12-02、docs/coupons.md「会員のクーポンを見る」）。
 * 中身と表示の状態は DB の banto_customer_coupon_grants が決める。ここは型・続きの印（カーソル）の読み書きだけ。
 */
import { ISO_TIMESTAMP, UUID_RE, decodeCursor, encodeCursor } from "../util/cursor";

export const CUSTOMER_COUPONS_MIGRATION = "0191_customer_coupon_grants";

/** 表示の状態: DB の status に「期限切れ」「キャンペーンが止まっている」を足したもの */
export const CUSTOMER_COUPON_STATES = ["available", "held", "used", "revoked", "expired", "inactive"] as const;
export type CustomerCouponState = (typeof CUSTOMER_COUPON_STATES)[number];

export interface CustomerCoupon {
  id: string;
  code: string;
  status: "available" | "held" | "used" | "revoked";
  state: CustomerCouponState;
  campaign: { id: string; name: string; kind: string; value: number; active: boolean };
  expires_at: string | null;
  created_at: string;
  used_at: string | null;
  /** 使った（手続き中の）注文。管理画面は項目 orders、API は orders:read もあるときだけ */
  order: { id: string; number: number } | null;
}

export interface CustomerCouponPage {
  items: CustomerCoupon[];
  next: { created_at: string; id: string } | null;
}

/** 続きの印は「作った日時と id」を base64url にした 1 つの文字列（ほかの API の cursor と同じ。`+` を含まないので URL にそのまま置ける） */
export function couponCursorOf(next: CustomerCouponPage["next"]): string | null {
  return next ? encodeCursor({ c: next.created_at, i: next.id }) : null;
}

/** 形の違う印は null（呼ぶ側が 400 か無いものとして扱う） */
export function readCouponCursor(raw: string | undefined | null): { created_at: string; id: string } | null {
  if (!raw || raw.length > 200) return null;
  const v = decodeCursor(raw);
  const at = v?.["c"];
  const id = v?.["i"];
  if (typeof at !== "string" || typeof id !== "string" || !ISO_TIMESTAMP.test(at) || !UUID_RE.test(id)) return null;
  return { created_at: at, id };
}
