import { Hono } from "hono";
import type { AppEnv } from "../../app";
import { webhookBody } from "./body";
import { PrivilegedRpcError, createPrivilegedDb, type OrderInput, type PrivilegedDb } from "../../db/privileged";
import { confirmFromWebhook } from "../../payments/webhook-confirm";
import { STRIPE_RESERVATION_ACCOUNT_MIGRATION, createStripeClient, verifyStripeSignature, type CheckoutSession, type StripeEvent } from "../../payments/stripe";
import { migrationStateFor, type Ctx } from "../common";
import { PLATFORM_PAYMENT_ACCOUNT } from "../../orders/cancel";
import { migrated } from "../../db/migration-state";

/**
 * Stripe Webhook（Connect: 接続済みアカウントのイベント）。
 *   checkout.session.completed / async_payment_succeeded → confirm_reservation（注文確定）
 *   checkout.session.expired  / async_payment_failed     → release_reservation（在庫を戻す）
 * 処理に成功したイベントだけ record_webhook_event に記録する（失敗時は 500 を返して Stripe に再送させる）。
 * 記録済みのイベントの再配信は何もしない（0128。src/payments/webhook-confirm.ts）。
 */
export const stripeWebhook = new Hono<AppEnv>();

const CONFIRM_EVENTS = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);
const RELEASE_EVENTS = new Set(["checkout.session.expired", "checkout.session.async_payment_failed"]);
/**
 * paymentAccount: 決済した口座（0090 の orders.payment_account）。Connect のイベントなら event.account、API キー方式（自分のアカウント）なら
 * "platform" の印。返金はこの口座で行う（接続先を変えた後の旧注文も返金できる）
 */
export function orderInputFromSession(session: CheckoutSession, paymentAccount: string = PLATFORM_PAYMENT_ACCOUNT): OrderInput {
  const shipping = session.collected_information?.shipping_details ?? session.shipping_details ?? null;
  const address = shipping?.address ?? null;
  return {
    customer_email: session.customer_details?.email ?? null,
    customer_name: session.customer_details?.name ?? shipping?.name ?? null,
    shipping_address: address
      ? {
          name: shipping?.name ?? null,
          phone: session.customer_details?.phone ?? null,
          postal_code: address["postal_code"] ?? null,
          country: address["country"] ?? null,
          state: address["state"] ?? null,
          city: address["city"] ?? null,
          line1: address["line1"] ?? null,
          line2: address["line2"] ?? null,
        }
      : null,
    payment_provider: "stripe",
    payment_ref: typeof session.payment_intent === "string" ? session.payment_intent : session.id,
    // 照合用（Banto の計算と違えば confirm_reservation が amount_mismatch で確定しない、0029）
    amount_paid_jpy: typeof session.amount_total === "number" ? session.amount_total : null,
    currency: typeof session.currency === "string" ? session.currency : null,
    payment_account: paymentAccount,
  };
}

stripeWebhook.post("/", async (c: Ctx) => {
  const cfg = c.get("adapters").config;
  const webhookSecret = cfg.get("STRIPE_WEBHOOK_SECRET");
  const url = cfg.get("SUPABASE_URL");
  const serviceRoleKey = cfg.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!webhookSecret || !url || !serviceRoleKey) return c.json({ error: "not_configured" }, 503);

  const body = await webhookBody(c);
  if ("res" in body) return body.res;
  const payload = body.text;
  if (!(await verifyStripeSignature(payload, c.req.header("stripe-signature"), webhookSecret))) {
    return c.json({ error: "invalid_signature" }, 400);
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(payload) as StripeEvent;
  } catch {
    return c.json({ error: "invalid_payload" }, 400);
  }
  if (typeof event.id !== "string" || typeof event.type !== "string") return c.json({ error: "invalid_payload" }, 400);

  const db = createPrivilegedDb({ url, serviceRoleKey, fetch: c.get("deps").fetch });

  if (!CONFIRM_EVENTS.has(event.type) && !RELEASE_EVENTS.has(event.type)) {
    return c.json({ received: true, ignored: event.type });
  }
  // 処理が済んだ（記録済みの）イベントの再配信は何もしない（0128。返金して済みにした決済が、在庫が戻った後に注文にならないように）
  if ((await db.webhookEventSeen("stripe", event.id))) return c.json({ received: true, duplicate: true });

  const session = event.data.object as unknown as CheckoutSession;
  const reservationId = session.metadata?.["reservation_id"] ?? session.client_reference_id ?? null;
  const shopId = session.metadata?.["shop_id"] ?? null;
  if (!reservationId || !shopId) return c.json({ received: true, ignored: "no_reservation" });

  // Connect のイベントは、そのショップの接続先アカウントからのものだけ受け付ける（別の接続済みアカウントが metadata を真似ても確定しない）
  if (typeof event.account === "string") {
    let expected: string | null;
    try {
      expected = await db.shopStripeAccount(shopId);
    } catch (e) {
      // shop_id が uuid の形でない（同じアカウントでほかの仕組みが metadata の名前を使った）: Banto のショップではない。再送させない
      if (!invalidUuid(e)) throw e;
      await db.recordWebhookEvent("stripe", event.id);
      return c.json({ received: true, ignored: "wrong_account", outcome: "no_reservation" });
    }
    // 接続先と違っても、Banto がこの予約のために作った決済ページ（0189、作ったときに決済ページの ID とアカウントを予約に残す）の
    // 通知なら、ふつうの確定の道を通す（接続先を変えた直後の通知。返金の道へ進めると、同じ通知のもう 1 本の確定と並んで注文と返金の
    // 両方が起きうる）。アカウントだけでなく決済ページの ID も合わせるので、前のアカウントの持ち主が自分で作った決済ページ
    // （metadata を真似たもの）や、ほかの接続済みアカウントはこの道に入らない
    if (expected !== event.account && !(await bantoSession(c, url, db, reservationId, shopId, event.account, session.id))) {
      // 運営者が決済の途中で接続先を変えたときに起きる。確定はしない（別の接続済みアカウントの支払いで、このショップの予約を
      // 注文にさせない）。このショップの予約への支払い済みの通知なら、その支払いを支払われたアカウントで返金する（支払い済み・注文なし・
      // 返金なしにしない）。予約の無い支払い（同じアカウントでほかのソフトが作った Checkout など）には触らない。
      // 予約の状態は変えない。返金できなければ 500 で Stripe に再送させる
      const refunded = CONFIRM_EVENTS.has(event.type) && session.payment_status === "paid" ? await refundForeignPayment(c, db, event, session, reservationId, shopId) : undefined;
      console.error(`[banto] stripe webhook ${event.id}: event from account ${event.account} but shop ${shopId} is connected to ${expected ?? "none"}; not confirmed (${refunded ?? "not paid"})`);
      await db.recordWebhookEvent("stripe", event.id);
      return c.json({ received: true, ignored: "wrong_account", ...(refunded === "refunded" ? { refunded: true } : refunded ? { outcome: refunded } : {}) });
    }
  }

  if (RELEASE_EVENTS.has(event.type)) {
    // 決済ページの期限切れだけがカゴ落ち（会員の予約なら checkout.abandoned を積む、0105）。支払いの失敗・取り消しは数えない
    const released = event.type === "checkout.session.expired" ? await db.releaseReservationAbandoned(reservationId, shopId) : await db.releaseReservation(reservationId, shopId);
    await db.recordWebhookEvent("stripe", event.id);
    return c.json({ received: true, released });
  }

  // 確定系。completed でも async 決済（コンビニ等）は未払いのことがあるので payment_status を見る
  if (session.payment_status !== "paid") return c.json({ received: true, ignored: "unpaid" });

  // 決済済みなのに確定できないとき（解放後の在庫切れ・支払額の不一致）は返金する（冪等キー = イベント ID）。
  // 返金できなければ例外 → 500 で Stripe に再送させる（決済済み・注文なし・返金なしで静かに終わらせない）
  const refund = async (): Promise<boolean> => {
    const secretKey = cfg.get("STRIPE_SECRET_KEY");
    const paymentIntent = typeof session.payment_intent === "string" ? session.payment_intent : null;
    if (!secretKey || !paymentIntent) {
      throw new Error(`stripe webhook ${event.id}: cannot refund ${session.id} (secret key or payment_intent missing); not recording so Stripe retries`);
    }
    const stripe = createStripeClient({ secretKey, context: cfg.get("STRIPE_CONTEXT"), fetch: c.get("deps").fetch });
    // Connect のイベントには account が付く。API キー方式（自分のアカウント）なら null
    await stripe.refundPaymentIntent(event.account ?? null, paymentIntent, `refund-${event.id}`);
    return true;
  };

  const order = orderInputFromSession(session, typeof event.account === "string" ? event.account : PLATFORM_PAYMENT_ACCOUNT);
  return c.json(await confirmFromWebhook({ db, provider: "stripe", eventId: event.id, reservationId, shopId, order, refund }));
});

/**
 * ショップの接続先と違うアカウントで支払われた、このショップの予約への支払いを返金する（確定はしない）。
 * 予約の状態は変えない（別の接続済みアカウントの通知で、このショップの生きている予約を返金済みにさせない）。
 * 戻り値: refunded（返金した）/ no_reservation（このショップの予約ではない。触らない）/ confirmed（この支払いで確定済み。返金しない）/
 * refunded_elsewhere（予約はすでに返金すると決めてある。同じ支払いを二重に返さない）
 */
async function refundForeignPayment(c: Ctx, db: PrivilegedDb, event: StripeEvent, session: CheckoutSession, reservationId: string, shopId: string): Promise<"refunded" | "no_reservation" | "confirmed" | "refunded_elsewhere"> {
  let done: Awaited<ReturnType<PrivilegedDb["reservationPayment"]>>;
  try {
    done = await db.reservationPayment(reservationId, shopId);
  } catch (e) {
    // ID の形が違う（PostgREST が uuid として読めない、22P02）なら Banto の予約ではない。それ以外の失敗は 500 で再送させる
    if (invalidUuid(e)) return "no_reservation";
    throw e;
  }
  if (done.status === null) return "no_reservation";
  // この支払いで確定した（接続先を変える前に確定し、記録の前に落ちた再送）なら返金しない。別の支払いで確定済みなら、これは 2 回目なので返す
  const refs = [session.payment_intent, session.id].filter((x): x is string => typeof x === "string");
  if (done.paymentRef !== null && refs.includes(done.paymentRef)) return "confirmed";
  // 返金すると決めてある予約: 同じイベントで決めた（返金の前に落ちた再送）なら同じ冪等キーで返金をやり直す。別のイベントなら二重に返さない
  if (done.status === "refunded" && done.refundEvent !== `stripe:${event.id}`) return "refunded_elsewhere";
  const cfg = c.get("adapters").config;
  const secretKey = cfg.get("STRIPE_SECRET_KEY");
  const paymentIntent = typeof session.payment_intent === "string" ? session.payment_intent : null;
  if (!secretKey || !paymentIntent) throw new Error(`stripe webhook ${event.id}: cannot refund ${session.id} (secret key or payment_intent missing); not recording so Stripe retries`);
  await createStripeClient({ secretKey, context: cfg.get("STRIPE_CONTEXT"), fetch: c.get("deps").fetch }).refundPaymentIntent(event.account ?? null, paymentIntent, `refund-${event.id}`);
  return "refunded";
}

/** PostgREST が値を uuid として読めなかった（22P02）。Banto の ID ではない */
function invalidUuid(e: unknown): boolean {
  return e instanceof PrivilegedRpcError && e.status === 400 && /"code"\s*:\s*"22P02"/.test(e.dbMessage);
}

/** 0189: 通知の決済ページが、Banto がこの予約のために通知のアカウントで作ったものか（0189 の前・残っていない・ID の形が違うなら false） */
async function bantoSession(c: Ctx, url: string, db: PrivilegedDb, reservationId: string, shopId: string, account: string, sessionId: unknown): Promise<boolean> {
  if (typeof sessionId !== "string" || !sessionId) return false;
  const state = migrationStateFor(c, url);
  if (!state || !(await migrated(state, STRIPE_RESERVATION_ACCOUNT_MIGRATION))) return false;
  try {
    const r = await db.reservationStripeSession(reservationId, shopId);
    return r !== null && r.account === account && r.session === sessionId;
  } catch (e) {
    if (invalidUuid(e)) return false;
    throw e;
  }
}
