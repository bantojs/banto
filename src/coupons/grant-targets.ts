/**
 * 「発行して配る」の宛先の欄を読む（管理画面のクーポンの詳細）。
 * 1 行（空白・カンマ・読点でも区切れる）に 1 つ、会員 ID（UUID の形）かメールアドレス（`@` を含む）。混ぜて書いてよい。
 * どちらでもない行は数えるだけで使わない。同じ値は 1 つにまとめる。
 * 会員 ID がそのショップの会員かは DB の coupon_grants_issue が確かめる（ほかのショップの ID は発行されない）。
 */
import { UUID_RE } from "../util/cursor";

export interface GrantTargets {
  /** 会員 ID（小文字にそろえた、重なりなし） */
  ids: string[];
  /** メールアドレス（小文字にそろえた、重なりなし） */
  emails: string[];
  /** 会員 ID にもメールアドレスにも見えない行の数 */
  bad: number;
}

export function parseGrantTargets(text: string): GrantTargets {
  const ids = new Set<string>();
  const emails = new Set<string>();
  let bad = 0;
  for (const raw of text.split(/[\s,、]+/)) {
    const v = raw.trim().toLowerCase();
    if (!v) continue;
    if (UUID_RE.test(v)) ids.add(v);
    else if (v.includes("@")) emails.add(v);
    else bad++;
  }
  return { ids: [...ids], emails: [...emails], bad };
}
