/**
 * GA4 の購入をサーバーから送る（Measurement Protocol。同梱モジュール ga4、0193、docs/ga4.md「サーバーから送る」）。
 * 注文が確定したとき（hooks の order.created）に purchase、取り消し（order.cancelled）に refund を、運営者自身の GA4 へ送る。
 * ブラウザの完了画面に頼らないので、後で払うコンビニ払い・銀行振込や、決済の後に戻らなかったお客様の購入も入る。
 * 送るのは注文番号・金額・明細と、お客様の GA4 の client_id（_ga の Cookie。仮の番号）だけ。氏名・メール・住所は送らない。
 * API シークレットはショップごとに暗号化して DB（CLAUDE.md §1-5 の例外 (d)、purpose = ga4_mp）。
 * 受け手は同梱プラグイン ga4_mp（hooks の送信先。管理画面「プラグイン」には並べず、GA4 の設定の画面で付け外しする）。
 */
import { openSecret } from "../../members/secret-box";
import { purchaseEventOf } from "../../storefront/events";
import type { BundledPlugin, PluginContext } from "../../plugins/types";
import type { Ga4OrderFacts } from "../../db/privileged";
import { ga4Params } from "./ga4";
export { ga4MpOn } from "./ga4";

export const GA4_MP_PURPOSE = "ga4_mp";
export const GA4_MP_PLUGIN = "ga4_mp";
export const GA4_MP_MIGRATION = "0193_ga4_mp";
export const GA4_MP_URL = "https://www.google-analytics.com/mp/collect";
export const GA4_MP_EVENTS = ["order.created", "order.cancelled"] as const;

/** GA4 の client_id・session_id（予約に残す形。DB のトリガーも形を確かめる） */
export interface GaClient {
  client_id: string;
  session_id?: string;
}
const CLIENT_RE = /^[0-9]{1,20}\.[0-9]{1,20}$/;
const SESSION_RE = /^[0-9]{1,20}$/;

function cookieValue(header: string | undefined | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/**
 * ブラウザの Cookie から読む。_ga = "GA1.1.<数>.<数>" の後ろ 2 つが client_id。
 * _ga_<測定 ID の G- の後ろ> = "GS1.1.<session_id>.…"、または新しい形 "GS2.1.s<session_id>$o…"
 */
export function gaClientFromCookies(header: string | undefined | null, measurementId: string): GaClient | null {
  const ga = cookieValue(header, "_ga")?.split(".");
  if (!ga || ga.length < 4) return null;
  const client_id = `${ga[ga.length - 2]}.${ga[ga.length - 1]}`;
  if (!CLIENT_RE.test(client_id)) return null;
  const gs = cookieValue(header, `_ga_${measurementId.replace(/^G-/, "")}`)?.split(".");
  let session: string | undefined;
  if (gs && gs.length >= 3) session = gs[0] === "GS2" ? gs[2]!.split("$").find((x) => x.startsWith("s"))?.slice(1) : gs[2];
  return { client_id, ...(session && SESSION_RE.test(session) ? { session_id: session } : {}) };
}

/** ヘッドレスの購入手続き（body.analytics）から読む。形の違う値は捨てる */
export function gaClientFrom(raw: unknown): GaClient | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const client_id = typeof o["client_id"] === "string" ? o["client_id"] : "";
  if (!CLIENT_RE.test(client_id)) return null;
  const s = typeof o["session_id"] === "string" || typeof o["session_id"] === "number" ? String(o["session_id"]) : "";
  return { client_id, ...(SESSION_RE.test(s) ? { session_id: s } : {}) };
}

/** client_id が無い注文（Cookie が無い・止められた）。注文ごとに同じ値（再送・取り消しで同じ人に見える） */
function fallbackClientId(orderId: string, createdAt: string): string {
  const n = Number.parseInt(orderId.replace(/-/g, "").slice(0, 8), 16) || 1;
  return `${n}.${Math.floor(Date.parse(createdAt) / 1000) || 0}`;
}

/** GA4 が受け付ける過去の時刻は 72 時間まで。それより前（再送が遅れた）なら送った時刻にする */
function timestampMicros(createdAt: string, now: number): number | null {
  const t = Date.parse(createdAt);
  return Number.isFinite(t) && now - t < 71 * 3600_000 && t <= now ? t * 1000 : null;
}

/** Measurement Protocol の本文（purchase / refund）。値の形はブラウザのタグと同じ ga4Params */
export function mpBody(kind: "purchase" | "refund", orderId: string, f: Ga4OrderFacts, now = Date.now()): Record<string, unknown> {
  const params = ga4Params(purchaseEventOf(f, null));
  const ts = timestampMicros(f.created_at, now);
  const session = f.ga?.session_id ? { session_id: f.ga.session_id } : {};
  const event =
    kind === "purchase"
      ? { name: "purchase", params: { ...params, ...session, engagement_time_msec: 1 } }
      : { name: "refund", params: { currency: "JPY", transaction_id: String(f.number), value: params["value"], ...session, engagement_time_msec: 1 } };
  return { client_id: f.ga?.client_id ?? fallbackClientId(orderId, f.created_at), ...(kind === "purchase" && ts ? { timestamp_micros: ts } : {}), events: [event] };
}

async function apiSecret(ctx: PluginContext): Promise<string | null> {
  if (!ctx.sessionSecret) return null;
  const box = await ctx.privileged.shopSecret(ctx.envelope.shop_id, GA4_MP_PURPOSE);
  if (!box) return null;
  const secret = await openSecret(ctx.sessionSecret, ctx.envelope.shop_id, GA4_MP_PURPOSE, box);
  // サイトの秘密が変わった等で開けない（管理画面で入れ直してもらう）。失敗にして連携の画面に出す
  if (!secret) throw new Error("ga4_mp: API シークレットを開けません（SESSION_SECRET を変えたら GA4 の設定の画面で入れ直してください）");
  return secret;
}

export const ga4Mp: BundledPlugin = {
  id: GA4_MP_PLUGIN,
  hidden: true,
  manifest: {
    name: "GA4（サーバーから送る購入）",
    version: "1.0.0",
    description: "注文が確定したときに GA4 の purchase を、取り消したときに refund を、サーバーから運営者の GA4 へ送ります。設定は「モジュール」→「Google アナリティクス（GA4）」で行います。",
    events: [...GA4_MP_EVENTS],
    settings: [],
  },
  requiredSecrets: [],
  async handle(ctx: PluginContext) {
    const ev = ctx.envelope.event;
    const orderId = ctx.envelope.data["order_id"];
    if ((ev !== "order.created" && ev !== "order.cancelled") || typeof orderId !== "string") return;
    const f = await ctx.privileged.ga4OrderFacts(orderId, ctx.envelope.shop_id);
    // 外した・モジュールを OFF にした・測定 ID が無い: 送らない（失敗にしない）
    if (!f || !f.enabled || !f.measurement_id) return;
    // サーバーから送り始める前の注文は、購入をサーバーから送っていない（ブラウザが送った）。取り消しも送らない
    if (ev === "order.cancelled" && f.mp_since && Date.parse(f.created_at) < Date.parse(f.mp_since)) return;
    const secret = await apiSecret(ctx);
    if (!secret) return;
    const url = `${GA4_MP_URL}?measurement_id=${encodeURIComponent(f.measurement_id)}&api_secret=${encodeURIComponent(secret)}`;
    const res = await ctx.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(mpBody(ev === "order.created" ? "purchase" : "refund", orderId, f)) });
    // GA4 は中身が誤っていても 2xx を返す（中身の確かめは /debug/mp/collect）。2xx 以外は再送する
    if (!res.ok) throw new Error(`ga4_mp: GA4 が ${res.status} を返しました`);
  },
};
