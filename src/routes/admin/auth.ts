import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../../app";
import { DbError } from "../../db/client";
import { openSession, sealSession, SESSION_COOKIE, SESSION_COOKIE_LEGACY_PATH, SESSION_COOKIE_PATH, SESSION_COOKIE_SECONDS, type SessionData } from "../../auth/session";
import { AuthError, type AuthSession } from "../../auth/supabase";
import { authClient, dbClient, sessionSecret, type AdminContext } from "./context";
import { appliedMigrations } from "../../db/migration-state";
import { createPrivilegedDb } from "../../db/privileged";
import { ipHash, subjectHash } from "../../members/auth";
import { clearScopedCookie, clientIp, getScopedCookie, setScopedCookie } from "../common";

/** DB が「二段階認証がまだ」と言って止めたか（banto_pre_request の 'mfa_required:<state>'） */
export function mfaRequiredOf(e: unknown): "challenge" | "enroll" | null {
  if (!(e instanceof DbError)) return null;
  const m = /mfa_required:(challenge|enroll)/.exec(`${e.message} ${e.details ?? ""}`);
  return m ? (m[1] as "challenge" | "enroll") : null;
}

/** JWT の aal（aal1 / aal2）。署名は確かめない（自分で封をした Cookie の中のものを読むだけ。強制は DB が JWT を検証して行う） */
export function sessionAal(session: SessionData): string {
  try {
    const part = session.access_token.split(".")[1] ?? "";
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
    return String((JSON.parse(json) as { aal?: string }).aal ?? "aal1");
  } catch {
    return "aal1";
  }
}

export function toSessionData(s: AuthSession): SessionData {
  return {
    access_token: s.access_token,
    refresh_token: s.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + s.expires_in,
    user_id: s.user.id,
    email: s.user.email,
  };
}

export async function setSessionCookie(c: AdminContext, data: SessionData): Promise<void> {
  const secret = sessionSecret(c);
  if (!secret) throw new Error("SESSION_SECRET missing");
  setScopedCookie(c, SESSION_COOKIE, await sealSession(secret, data), { path: SESSION_COOKIE_PATH, maxAge: SESSION_COOKIE_SECONDS, legacyPath: SESSION_COOKIE_LEGACY_PATH });
}

export function clearSessionCookie(c: AdminContext): void {
  clearScopedCookie(c, SESSION_COOKIE, { path: SESSION_COOKIE_PATH, legacyPath: SESSION_COOKIE_LEGACY_PATH });
}

/**
 * refresh が Supabase Auth の一時的な理由（届かない・5xx・429・408）で失敗し、access_token も切れているとき。
 * Cookie は消さない（ログアウトさせない）。呼び出し側は 500 の画面になり、開き直せばやり直せる
 */
export class AdminSessionUnavailable extends Error {
  constructor(cause: unknown) {
    super(`admin session refresh is temporarily unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "AdminSessionUnavailable";
  }
}

/** refresh_token そのものが断られた（失効・使い回しの検知・取り消し）か。それ以外（通信・5xx・429・408）は一時的 */
function refreshRejected(e: unknown): boolean {
  return e instanceof AuthError && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
}

/**
 * Cookie からセッションを復元し、期限が近ければ refresh する。無効なら null。
 * 同じ Cookie の並行するリクエストがそれぞれ refresh しても、Supabase Auth は使い回しの猶予（既定 10 秒）のあいだは
 * どちらにも有効なセッションを返すので、どちらの Set-Cookie が残っても続く（docs/hardening.md）。
 * refresh が一時的な理由で失敗したら: access_token がまだ使えればそのまま使い（次のリクエストでもう一度 refresh する）、
 * 切れていれば AdminSessionUnavailable を投げる（null にしてログアウトさせない）
 */
export async function loadSession(c: AdminContext): Promise<SessionData | null> {
  const secret = sessionSecret(c);
  if (!secret) return null;
  const data = await openSession(secret, getScopedCookie(c, SESSION_COOKIE, SESSION_COOKIE_PATH));
  if (!data) return null;
  const now = Math.floor(Date.now() / 1000);
  if (data.expires_at - now > 60) return data;
  const auth = authClient(c);
  if (!auth) return null;
  let session: AuthSession;
  try {
    session = await auth.refresh(data.refresh_token);
  } catch (e) {
    if (refreshRejected(e)) return null;
    console.error("[banto] admin session: refresh failed temporarily:", e instanceof Error ? e.message : e);
    if (data.expires_at - now > 5) return data;
    throw new AdminSessionUnavailable(e);
  }
  const refreshed: SessionData = {
    ...toSessionData(session),
    ...(data.epoch !== undefined ? { epoch: data.epoch } : {}),
    ...(data.mfa ? { mfa: data.mfa } : {}),
  };
  await setSessionCookie(c, refreshed);
  return refreshed;
}

/**
 * ログインの前に、DB が使える状態か確かめる。マイグレーションが 1 つも当たっていない（初回のデプロイでウィザードを通していない）、
 * または Supabase に届かない（URL・anon キーの誤り）ときは、ログインの処理に進まずセットアップの画面で理由を出す。
 * 適用済みの一覧はキャッシュされるので、続く migrated() は問い合わせを増やさない
 */
export async function adminDbReady(c: AdminContext): Promise<boolean> {
  const db = dbClient(c);
  if (!db) return false;
  try {
    return (await appliedMigrations({ db, cache: c.get("adapters").cache })).size > 0;
  } catch (e) {
    if (!(e instanceof DbError && e.isMissingRelation)) console.error("[banto] admin login: database not reachable:", e);
    return false;
  }
}

/**
 * 管理者ログインの回数の制限（0030）。Supabase の /token の制限は Worker の出口 IP でまとめて掛かるので、Banto が
 * アドレス（HMAC）と IP（HMAC）ごとに数える。計算（Supabase への問い合わせ）の前に判定する。
 * 戻り値の record は、試した結果を記録する（成功したらそのアドレスの失敗を消す）
 */
export async function adminLoginGuard(c: AdminContext, email: string): Promise<{ allowed: boolean; record: (success: boolean) => Promise<void> }> {
  const none = { allowed: true, record: async () => undefined };
  const secret = sessionSecret(c);
  const cfg = c.get("adapters").config;
  const url = cfg.get("SUPABASE_URL");
  const serviceRoleKey = cfg.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret || !url || !serviceRoleKey) {
    // 数える先が無いと Banto 側の回数の制限は掛からない（Supabase Auth の制限だけになる）。黙って外さない
    console.error("[banto] admin login: SESSION_SECRET / SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY is not set; the login attempt limit is off");
    return none;
  }
  const db = createPrivilegedDb({ url, serviceRoleKey, fetch: c.get("deps").fetch });
  const emailHash = await subjectHash(secret, `admin:${email.trim().toLowerCase()}`);
  const ip = clientIp(c);
  const ipH = ip ? await ipHash(secret, ip) : null;
  const r = await db.adminLoginCheck(emailHash, ipH);
  // 答えが読めなければ通さない（答えが無いことを「許す」に読み替えない）
  return { allowed: r?.allowed === true, record: (success) => db.adminLoginRecord(emailHash, ipH, success) };
}

/** ログアウト: 世代を上げて、この人のすべての Cookie を無効にする（0030） */
export async function bumpSessionEpoch(c: AdminContext, session: SessionData): Promise<void> {
  const db = dbClient(c, session.access_token);
  if (!db) return;
  await db.rpc("admin_session_bump", {}).catch((e: unknown) => {
    // 世代が上がらないと、ほかの端末に残った Cookie は期限まで生きる。画面は止めないがログに残す
    console.error("[banto] admin logout: could not bump the session epoch:", e instanceof Error ? e.message : e);
  });
}

/**
 * 運営側の人か確かめる（0024: どこかの組織のメンバー）。どこにも入っていなければ owners の行を作ってみる
 * （1 人目だけ RLS が許す = 最初の組織の owner。トリガーが組織を作る）。2 人目からは招待で入る。
 * 組織から外された人は、owners の行が残っていても入れない（owners への 2 回目の insert は弾かれる）。戻り値: "ok" | "not_owner"
 */
export async function ensureOwnerRow(c: AdminContext, session: SessionData): Promise<"ok" | "not_owner" | "stale"> {
  const db = dbClient(c, session.access_token);
  if (!db) return "not_owner";
  // 0030: メンバーかどうかと世代を 1 回で。Cookie の世代が古ければ（ログアウト済み）入れない
  const me = await db.rpc<{ member: boolean; epoch?: number }>("banto_admin_me", {});
  if (me?.member) {
    const epoch = typeof me.epoch === "number" ? me.epoch : 0;
    if (session.epoch === undefined) session.epoch = epoch; // ログイン直後: 世代を Cookie に入れる
    else if (session.epoch !== epoch) return "stale";
    return "ok";
  }
  try {
    await db.from("owners").insert({ id: session.user_id });
    if (session.epoch === undefined) session.epoch = 0;
    return "ok";
  } catch (e) {
    if (e instanceof DbError && (e.isRlsViolation || e.status === 409)) return "not_owner";
    throw e;
  }
}

/** 管理画面の認可。未ログインならログインへ、owner でなければ Cookie を消してログインへ */
export const requireOwner: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await loadSession(c);
  if (!session) {
    clearSessionCookie(c);
    return c.redirect("/admin/login");
  }
  // 二段階認証の途中（0054）: 6 桁の確認・登録の画面だけ
  if (session.mfa) return c.redirect("/admin/mfa");
  const hadEpoch = session.epoch !== undefined;
  let state: Awaited<ReturnType<typeof ensureOwnerRow>>;
  try {
    state = await ensureOwnerRow(c, session);
  } catch (e) {
    const mfa = mfaRequiredOf(e);
    if (!mfa) throw e;
    // DB が止めた（別の端末で登録した・組織が必須にした）: 途中の印を付けて二段階認証の画面へ
    session.mfa = mfa;
    await setSessionCookie(c, session);
    return c.redirect("/admin/mfa");
  }
  if (state !== "ok") {
    clearSessionCookie(c);
    return c.redirect(state === "stale" ? "/admin/login" : "/admin/login?error=not_owner");
  }
  // 世代の無い Cookie（ログイン直後・0030 より前に作った Cookie）: 世代を Cookie に入れ直す（以後ログアウトで切れる）
  if (!hadEpoch && session.epoch !== undefined) await setSessionCookie(c, session);
  c.set("session", session);
  c.set("db", dbClient(c, session.access_token) ?? undefined);
  await next();
};
