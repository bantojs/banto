/**
 * 会員が公式アカウントの友だちかを確かめて覚える（0194、メンテナの決定 2026-12-04、docs/line.md）。
 * LINE でログイン・連携した応答の後（afterResponse）に 1 回だけ呼ぶ。会員ページを開くリクエストの途中では呼ばない。
 * ショップのチャネルアクセストークンで GET /v2/bot/profile/{userId}: 200 = 友だち、404 = 友だちでない・ブロック中。
 * ほかの応答・トークンが無い・開けないときは何も書かない（分からないまま）。LINE の利用者 ID はここから外へ出さない
 */
import { lineTokenFor } from "../plugins/line_token";
import { LINE_PROFILE_URL } from "./send";

export interface LineFriendDeps {
  fetch: typeof fetch;
  db: { shopSecret(shopId: string, purpose: "line_messaging"): Promise<string | null>; memberLineFriendRecord(shopId: string, customerId: string, friend: boolean): Promise<boolean> };
  secret: string | null;
  config: { secret(name: string): string };
}

export async function recordLineFriend(deps: LineFriendDeps, shopId: string, customerId: string, lineUserId: string): Promise<void> {
  try {
    const token = await lineTokenFor(deps, shopId);
    if (!token) return;
    const res = await deps.fetch(`${LINE_PROFILE_URL}${encodeURIComponent(lineUserId)}`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status !== 200 && res.status !== 404) return;
    await deps.db.memberLineFriendRecord(shopId, customerId, res.status === 200);
  } catch (e) {
    console.warn("line friend check failed", e instanceof Error ? e.message : String(e));
  }
}
