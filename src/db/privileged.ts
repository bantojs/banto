/**
 * service_role を使う唯一のモジュール（CLAUDE.md §1-3）。
 * ここから呼べるのは在庫 RPC・注文確定・Webhook 処理・Cron ジョブだけ。
 * 新しい関数を追加するときは、必ず shop_id を引数に取り、RPC 側で検証すること。
 * テーブルを直接読み書きする汎用メソッドは意図的に用意しない。
 */
import { AuthError } from "../auth/supabase";
import { supabaseHeaders } from "./api-keys";
import { ACTOR_HEADER } from "../audit";
import { NOTICE_TEXTS_MIGRATION, type NoticeTextRow } from "../notices/templates";
import type { MemberNewsList } from "../modules/member-news";

/** お知らせの受け取り方（0176: all = メールと LINE、line = LINE だけ。0194: mail = メールだけ） */
export type NoticeChannel = "all" | "line" | "mail";

export interface PrivilegedDbOptions {
  url: string;
  serviceRoleKey: string;
  fetch?: typeof fetch;
  /**
   * 監査ログに残す「誰が」（0051、src/audit/index.ts の actorHeader）。運営者の操作がこの特権経路を通るとき
   * （管理画面のキャンセル = 返金 → cancel_order）に "user:<uuid>" を渡す。Webhook・Cron は渡さない（system）
   */
  actor?: string;
}

export class PrivilegedRpcError extends Error {
  constructor(
    public readonly fn: string,
    public readonly status: number,
    /** PostgreSQL の例外メッセージ（例: insufficient_stock） */
    public readonly dbMessage: string,
    public readonly details?: string,
  ) {
    super(`RPC ${fn} ${status}: ${dbMessage}`);
    this.name = "PrivilegedRpcError";
  }
  is(name: string): boolean {
    return this.dbMessage === name || this.dbMessage.startsWith(`${name}`);
  }
}

export interface ReserveItem {
  sku_id: string;
  qty: number;
}

export interface OrderInput {
  customer_email?: string | null;
  customer_name?: string | null;
  shipping_address?: Record<string, unknown> | null;
  payment_provider: string;
  payment_ref: string;
  /** 決済事業者が受け取った額（照合用。Banto の計算と違えば confirm_reservation が amount_mismatch で確定しない、0029） */
  amount_paid_jpy?: number | null;
  /** 決済事業者の通貨（jpy 以外なら amount_mismatch） */
  currency?: string | null;
  /** 決済の口座（0090。Stripe Connect の接続先のアカウント ID、API キー方式は "platform"、KOMOJU は "komoju"、Amazon Pay は "amazon_pay"）。返金はこの口座で行う */
  payment_account?: string | null;
  /** 決済事業者が知らせた支払い方法の種類（0170。KOMOJU の payment_details.type）。確認画面で選んだ種類と違えば amount_mismatch */
  payment_type?: string | null;
}

/** 在庫予約の上限の材料（0029）。quote は 1 回限り、同じ人・同じ IP の未確定の予約に上限 */
export interface ReserveLimits {
  quoteId: string | null;
  subjectHash: string | null;
  ipHash: string | null;
}

/** apply_reservation_discounts に渡す値引き（金額は src/commerce/discounts.ts が計算したもの） */
export interface ReservationDiscounts {
  total_jpy: number;
  lines: { sku_id: string; discount_jpy: number }[];
  applied: { campaign_id: string; code: string; name: string; kind: string; amount_jpy: number }[];
}

export interface HookDeliveryRow {
  id: string;
  shop_id: string;
  endpoint_id: string;
  event: string;
  payload: Record<string, unknown>;
  attempts: number;
  url: string;
  settings: Record<string, string | boolean>;
  created_at: string;
  /** つないだ連携の署名シークレットの暗号文（0088。無ければ従来どおりサイトの秘密から作る） */
  secret_box?: string | null;
}

/** つなぐ手順の引き換えの結果（0088） */
export interface AppConnectExchange {
  shop_id: string;
  shop_slug: string;
  shop_name: string;
  endpoint_id: string;
  app: string | null;
  scopes: string[];
  token_id: string;
}

export interface ReservationCustomer extends Omit<OrderInput, "payment_provider" | "payment_ref"> {
  shipping_jpy?: number;
  /** 配送の指定（0018、同梱モジュール delivery_time） */
  delivery?: { date: string | null; slot: string | null };
  customer_id?: string;
  /** 会員のセッションの世代（0012）。customer_id があるときは必須。今の世代と違えば member_session_invalid */
  customer_epoch?: number;
  /** 0193: GA4 の client_id・session_id（トリガーが reservations.ga_client へ移す。customer には残らない） */
  analytics?: { client_id: string; session_id?: string };
}

/** 会員のマイクーポン（0019 の member_coupons） */
export interface MemberCoupon {
  code: string;
  name: string;
  kind: "percent" | "fixed" | "free_shipping";
  value: number;
  expires_at: string | null;
}

/** パスワード（0013）・LINE（0014）でのログインの結果 */
export type MemberLoginResult =
  | { ok: true; customer_id: string; session_epoch: number; email: string | null; created?: boolean; linked?: boolean; /** パスワードでのログインの知らせの送信元（0016。無ければ送らない） */ mail_from?: string | null }
  | { ok: false; reason: "invalid" | "locked" | "disabled" | "already_linked" | "other_linked" | "session" | "expired" | "reauth" };

/** パスワードの設定（0057）。reauth = ログインしてから 15 分を過ぎたセッション（確かめのコードで入り直す） */
/** メールアドレスの変更を始める（0166）。send = false は回数の上限・使われているアドレス（応答は同じにする） */
export type MemberEmailChangeStart = { ok: true; send: boolean; mail_from: string | null } | { ok: false; reason: "session" | "reauth" | "same" };
/** メールアドレスの変更を確かめる（0166）。成功すると今のセッションの行が新しい世代に付け替わる（ほかの端末は止まる） */
export type MemberEmailChangeVerify =
  | { ok: true; old_email: string | null; new_email: string; epoch: number; mail_from: string | null; authenticated_at: string | null }
  | { ok: false; reason: "session" | "reauth" | "invalid" | "expired" | "unavailable" };

export type MemberSetPasswordResult =
  /** authenticated_at: このセッションがログインを確かめた時刻（0090。セッションを作り直すときに引き継ぐ。0090 より前の DB では null） */
  | { ok: true; epoch: number; email: string | null; mail_from: string | null; authenticated_at: string | null }
  | { ok: false; reason: "session" | "reauth" };

/** 退会（0090 から email と送信元を返す。本人に知らせるため。0090 より前の DB では boolean なので null にそろえる） */
export type MemberWithdrawResult = { ok: true; email: string | null; mail_from: string | null } | { ok: false };

/** 会員のログイン（0012_member_auth） */
export interface MemberLoginStart {
  send: boolean;
  challenge_id: string;
  mail_from: string;
}
export type MemberLoginVerify =
  | { ok: true; customer_id: string; session_epoch: number; email: string; created: boolean; return_to: string | null }
  | { ok: false; reason: "invalid" | "expired" | "limit" };
/** 会員のセッション（0045_member_sessions）。端末ごとに 1 行 */
export interface MemberSessionRow {
  id: string;
  kind: "web" | "api";
  /** 端末の目安（「Chrome / macOS」）。無ければ null */
  label: string | null;
  created_at: string;
  last_seen_at: string;
}
/** パスキー（0046_mod_passkey） */
export type PasskeyBegin =
  | { ok: true; challenge_id: string; rp_id: string; user?: { email: string | null; name: string | null }; exclude?: string[] }
  | { ok: false; reason: "disabled" | "limited" | "session" | "reauth" | "too_many" };
export interface PasskeyRow {
  id: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  backed_up: boolean;
  /** ショップの今のドメインで使えるか（ドメインを変えると使えなくなる） */
  usable: boolean;
}
export type MemberSessionRefresh = { ok: true; gen: number; expires_at: string; attrs?: Record<string, unknown> } | { ok: false; reason: "invalid" | "reuse" };
export interface MemberRecord {
  customer: {
    id: string;
    shop_id: string;
    email: string | null;
    name: string | null;
    default_address: Record<string, unknown> | null;
    /** 0013 から: パスワード（WordPress から取り込んだものを含む）があるか */
    has_password?: boolean;
    /** 0014 から: 結びついた外部アカウント（["line"]） */
    providers?: string[];
    /** 0050 から: 「お得な情報やセールの案内を受け取る」（null = 未回答） */
    marketing_consent?: boolean | null;
    /** 0176 から: お知らせの受け取り方（all = メールと LINE、line = LINE だけ）と、LINE だけを選べるか */
    notice_channel?: NoticeChannel;
    notice_line_available?: boolean;
    /** 0194 から: 「メールだけ」を選べるか・公式アカウントの友だちか・LINE で宣伝を受け取るか（LINE と結びついた会員だけ。ほかは null） */
    notice_mail_available?: boolean;
    line_friend?: boolean | null;
    line_marketing_consent?: boolean | null;
  };
  orders: Record<string, unknown>[];
  /** 0180 から: お支払いが済んでいないお申し込み（KOMOJU） */
  pending_payments?: MemberPendingPayment[];
}

/** 会員の試着の申し込み（0026 の member_tryon_requests） */
export interface MemberTryonRequest {
  number: number;
  status: string;
  store_id: string;
  store_name: string;
  visit_date: string | null;
  hold_until: string | null;
  created_at: string;
  items: { name: string | null; sku: string | null; qty: number }[];
  /** 取り置きを延ばした回数（0151 から。それより前の DB では無い） */
  extend_count?: number;
}

/** お問い合わせの注文の要約（0061。住所・連絡先は入らない） */
export interface InquiryOrderSummary {
  number: number;
  status: string;
  created_at: string;
  total_jpy: number;
  items: { name: string | null; qty: number }[];
}

/** チケットを開く手段: メールのリンクのトークンの HMAC か、ログイン中の会員と受付番号 */
export type InquiryAccess = { link_hash: string } | { customer_id: string; epoch: number; number: number };

/** お客様に見せるチケット（0061 の banto_inquiry_view。連絡先は入らない） */
export interface InquiryView {
  id: string;
  number: number;
  status: "waiting_shop" | "waiting_customer" | "closed";
  category: string;
  created_at: string;
  last_message_at: string;
  verified: boolean;
  claimed_order_number: number | null;
  order: { number: number; status: string; created_at: string; total_jpy: number } | null;
  messages: { author: "customer" | "shop"; body: string; created_at: string; attachments: InquiryAttachmentMeta[] }[];
}

export interface InquiryAttachmentMeta {
  id: string;
  filename: string;
  content_type: string;
  size: number;
}

export interface InquiryListItem {
  number: number;
  status: InquiryView["status"];
  category: string;
  created_at: string;
  last_message_at: string;
  order_number: number | null;
}

/** 運営者へのお知らせ（DB が「送ってよい」と決めたときだけ to が入る） */
export interface InquiryNotify {
  send: boolean;
  to: string | null;
}

/** 0089: 未確認の枠（同じアドレスで 24 時間に 3 件）を超えると行を作らず、number が null・send が false の同じ形で返る */
export interface InquiryCreated {
  id: string;
  number: number | null;
  verified: boolean;
  /** お客様の宛先（ゲストは入れたアドレス、会員・注文からは会員・注文時のアドレス）。画面には出さない */
  to: string;
  mail_from: string;
  send: boolean;
  kind: "verify" | "created";
  notify: InquiryNotify | null;
}

export interface PrivilegedDb {
  /** プレビューの版に保存した設定の値（0074）。券を確かめてから呼ぶ。版が無ければ null */
  themePreviewSettings(shopId: string, versionId: string): Promise<Record<string, unknown> | null>;
  /** 在庫を原子的に減算して予約を作る。在庫不足なら insufficient_stock */
  /** customerId: ログイン中の会員（会員限定の商品を DB でも確かめる、0129） */
  reserveStock(shopId: string, items: ReserveItem[], ttlSeconds: number, limits?: ReserveLimits | null, customerId?: string | null): Promise<string>;
  /** 予約を注文に変換（冪等）。戻り値は order id */
  confirmReservation(reservationId: string, shopId: string, order: OrderInput): Promise<string>;
  /** 予約の支払い方法の手数料をショップの決まりで確かめる（0170。値引きを付けた後、決済ページを作る前）。違えば amount_mismatch */
  reservationPaymentFeeCheck(reservationId: string, shopId: string): Promise<number>;
  /** ログイン中の会員が当てはまる会員の条件のうち、いちばん低い送料無料の金額（0171）。無ければ null */
  memberFreeShippingOver(shopId: string, member: { id: string; epoch: number; sid: string }): Promise<number | null>;
  /** 0183: 会員が当てはまる会員の条件ごとの送料無料の決まり（金額とセール商品を含まない印）。当てはまらなければ [] */
  memberFreeShipping(shopId: string, member: { id: string; epoch: number; sid: string }): Promise<{ over: number; excludeSale: boolean }[]>;
  /** 予約に購入者情報・送料・会員 ID を一時保持させる（確定時に orders へ移る） */
  attachReservationCustomer(reservationId: string, shopId: string, customer: ReservationCustomer): Promise<void>;
  /** クーポンのコードからキャンペーンを引く（0010）。subject があればその人の使用回数も返す */
  /** customerId: ログイン中の会員（0049。行に会員の独自項目が載る）。ゲストは渡さない */
  couponLookup(shopId: string, codes: string[], subject: string | null, customerId?: string | null): Promise<unknown[]>;
  /** 予約に値引きを付け、クーポンの回数（全体・1 人あたり）を原子的に予約する。取れなければ coupon_* で失敗し、何も変えない */
  applyReservationDiscounts(reservationId: string, shopId: string, subject: string, discounts: ReservationDiscounts): Promise<void>;
  /** 0099: 会員の予約の単価を会員価格に写し直す（クーポンの前）。写した後の品目 */
  applyReservationMemberPrices(reservationId: string, shopId: string): Promise<{ sku_id: string; qty: number; unit_price_jpy: number }[]>;
  /** 会員の取り込み（0012）: メールアドレスで引いて無ければ作る / 足りない項目だけ埋める。呼び出し側が owner の所有を確かめてから呼ぶ */
  importMembers(shopId: string, rows: { email: string; name: string | null; default_address: Record<string, unknown> | null }[]): Promise<{ created: number; updated: number; skipped: number }>;
  /** 会員のログインを始める（0012）。HMAC の値だけを渡す。回数の上限を超えたら send = false */
  memberLoginStart(shopId: string, email: string, codeHash: string, linkHash: string, ipHash: string | null, returnTo: string | null): Promise<MemberLoginStart>;
  /** コードかリンクのトークンを照合する（0012）。成功したら会員を返す（初回なら作る） */
  memberLoginVerify(shopId: string, challengeId: string, codeHash: string | null, linkHash: string | null): Promise<MemberLoginVerify>;
  /** メールのリンクの確認画面に出すアドレス（使わない）。合わなければ null */
  memberLoginPeek(shopId: string, challengeId: string, linkHash: string): Promise<string | null>;
  /** ログイン中の会員（世代が違えば null） */
  memberGet(shopId: string, customerId: string, epoch: number, withOrders: boolean): Promise<MemberRecord | null>;
  /** ショップごとの秘密の暗号文（0021。今は line_messaging だけ）。無ければ null */
  shopSecret(shopId: string, purpose: "line_messaging" | "ga4_mp"): Promise<string | null>;
  /** 0193: GA4 の Measurement Protocol で送る材料（注文の明細・金額・client_id・測定 ID。個人情報は入らない） */
  ga4OrderFacts(orderId: string, shopId: string): Promise<Ga4OrderFacts | null>;
  /** 注文を LINE で知らせる相手（0021）。会員の注文で LINE と結びついているときだけ */
  /** tracking・shop・line_style は 0179 から（リンクの材料と LINE の見た目。当てる前の DB では無い） */
  orderLineRecipient(
    orderId: string,
    shopId: string,
  ): Promise<{
    line_user_id: string;
    number: number;
    total_jpy: number;
    shop_name: string;
    status: string;
    tracking?: { carrier: string; number: string } | null;
    shop?: { slug: string; domain?: string | null; order_page_url?: string | null; return_origins?: string[] | null } | null;
    line_style?: string | null;
  } | null>;
  /** 0176: LINE で送れなかった知らせを「メール通知」にだけ配り直す（元の配信 1 つにつき 1 回）。配り直した数 */
  noticeLineFallback(deliveryId: string): Promise<number>;
  /** 0177: LINE のテスト送信の宛先（会員のメールアドレスから。LINE と結びついた会員だけ、監査ログに残る）。UID は外に出さない */
  lineTestRecipient(shopId: string, email: string): Promise<{ line_user_id: string; customer_id: string } | null>;
  /** 0178: 同じく会員の id から（メールアドレスの無い会員にも） */
  lineTestRecipientMember(shopId: string, customerId: string): Promise<{ line_user_id: string; customer_id: string } | null>;
  /** 0176: 会員本人がお知らせの受け取り方を選ぶ（all = メールと LINE、line = LINE だけ） */
  memberSetNoticeChannel(shopId: string, customerId: string, epoch: number, channel: NoticeChannel): Promise<"ok" | "invalid" | "line_unavailable" | "mail_unavailable">;
  /** 0194: LINE で宣伝を受け取るか（本人の操作。LINE と結びついていなければ line_unavailable の例外） */
  memberSetLineMarketingConsent(shopId: string, customerId: string, epoch: number, consent: boolean): Promise<boolean>;
  /** 0194: 公式アカウントの友だちか（Worker が LINE に確かめた結果。LINE と結びついた会員だけ書く） */
  memberLineFriendRecord(shopId: string, customerId: string, friend: boolean): Promise<boolean>;
  /** お店で試着の申し込み（0025）。在庫を減らし、番号を返す */
  tryonRequest(shopId: string, storeId: string, items: { sku_id: string; qty: number }[], customer: Record<string, unknown>, visitDate: string | null): Promise<{ id: string; number: number }>;
  /** 試着の申し込みのお知らせ用（メール通知プラグイン） */
  tryonContact(requestId: string, shopId: string): Promise<Record<string, unknown>>;
  /** 試着の申し込みの LINE の送り先（LINE でログインした会員のときだけ） */
  tryonLineRecipient(requestId: string, shopId: string): Promise<{ line_user_id: string; number: number; status: string; hold_until: string | null; store_name: string; shop_name: string } | null>;
  /** 会員の試着の申し込み（0026、新しい順に 50 件）。世代が合わなければ null */
  memberTryonRequests(shopId: string, customerId: string, epoch: number): Promise<MemberTryonRequest[] | null>;
  /** 会員が自分の申し込みを取り消す（0026。取り置きが終わる前だけ） */
  memberTryonCancel(shopId: string, customerId: string, epoch: number, number: number): Promise<{ ok: true } | { ok: false; reason: "session" | "not_found" | "not_cancellable" }>;
  /** 会員が取り置きの期限を延ばす（0151。today はショップの時間帯の今日、expected は画面に出していた今の期限。違えば changed） */
  memberTryonExtend(shopId: string, customerId: string, epoch: number, number: number, today: string, expected: string | null): Promise<{ ok: true; hold_until: string; extend_count: number } | { ok: false; reason: "session" | "not_found" | "not_extendable" | "limit" | "changed" }>;
  /** 取り置きの期限切れ（Cron。today はショップの時間帯の日付） */
  tryonExpire(today: string): Promise<number>;
  /** 来店期限の前日のお知らせを積む（0152。today・hour はショップの時間帯） */
  tryonRemind(today: string, hour: number): Promise<number>;
  /** 当たっているマイグレーションの版（banto_setup_state。Cron が新しい関数を呼ぶ前に確かめる） */
  appliedMigrations(): Promise<string[]>;
  /** ショップが直したお知らせの文面（0154。当てる前の DB・行が無ければ []）。その知らせのメールと LINE の行 */
  shopNoticeTexts(shopId: string, kind: string): Promise<NoticeTextRow[]>;
  /** 公開日を過ぎた非公開の商品を公開する（0148）。公開した数 */
  publishScheduledProducts(): Promise<number>;
  /** 終わった試着の申し込みの個人情報を消す（Cron） */
  maskTryonRequests(days: number): Promise<number>;
  /** お問い合わせ（同梱モジュール inquiries、0061）。お客様の経路だけ（運営側は RLS と authenticated の関数） */
  inquiryOrderCheck(shopId: string, number: number, email: string, ipHash: string | null, emailHash: string | null): Promise<InquiryOrderSummary | null>;
  inquiryOrderRef(shopId: string, ref: Record<string, unknown>): Promise<(InquiryOrderSummary & { order_id: string }) | null>;
  inquiryCreate(shopId: string, input: Record<string, unknown>, linkHash: string, ipHash: string | null): Promise<InquiryCreated>;
  inquiryPeek(shopId: string, linkHash: string): Promise<{ number: number } | null>;
  inquiryGet(shopId: string, access: InquiryAccess): Promise<{ inquiry: InquiryView; notify: InquiryNotify | null; mail_from: string | null } | null>;
  inquiryMemberList(shopId: string, customerId: string, epoch: number): Promise<InquiryListItem[] | null>;
  inquiryCustomerReply(shopId: string, access: InquiryAccess, body: string, ipHash: string | null, attachments?: { key: string; filename: string; content_type: string; size: number }[]): Promise<{ id: string; number: number; notify: InquiryNotify; mail_from: string | null }>;
  inquiryResendLink(shopId: string, number: number, email: string, linkHash: string, ipHash: string | null, emailHash: string | null): Promise<{ send: boolean; mail_from: string; to: string | null; number: number | null }>;
  /** 添付 1 つ（そのチケットを開けるときだけ）。実体は Worker が privateStorage から配る */
  inquiryAttachmentGet(shopId: string, access: InquiryAccess, attachmentId: string): Promise<{ storage_key: string; content_type: string; filename: string; size: number } | null>;
  /** 消す添付の実体の鍵を取り出す・消し終えたら知らせる（Cron） */
  inquiryAttachmentTrashClaim(limit: number): Promise<string[]>;
  inquiryAttachmentTrashDone(keys: string[]): Promise<number>;
  /** 完了から days 日の連絡先と本文を消す・未確認のまま 30 日のものを消す（Cron） */
  maskInquiries(days: number): Promise<number>;
  /** 法務のページの外の URL を確かめる時期の来たショップ（0062。古い順に limit 件） */
  legalLinksDue(limit: number): Promise<{ shop_id: string; urls: Record<string, string> }[]>;
  /** マニフェストを取り直す期限の来た外部の連携（0096） */
  hookManifestsDue(limit: number): Promise<{ id: string; url: string }[]>;
  /** 取り直したマニフェストを書く（0096。null なら前のまま時刻だけ。URL が変わっていたら書かない） */
  hookManifestRecord(endpointId: string, url: string, manifest: unknown): Promise<boolean>;
  /** 外の URL を確かめた結果を書く（0062。設定と違う URL の結果は DB が捨てる） */
  legalLinksRecord(shopId: string, results: Record<string, { url: string; ok: boolean }>): Promise<unknown>;
  /** 組織への招待のリンクを開いたとき（0024）。token_hash は SHA-256。無ければ null */
  orgInvitationPeek(tokenHash: string): Promise<{ email: string; org_name: string; role: string; valid: boolean; user_exists: boolean } | null>;
  /** 先着のクーポンを獲得する（0020） */
  memberClaimCoupon(shopId: string, customerId: string, epoch: number, campaignId: string): Promise<{ ok: true; code: string | null } | { ok: false; reason: "session" | "unavailable" | "already" | "exhausted" }>;
  /** 会員のマイクーポン（0019、使えるものだけ）。世代が合わなければ null */
  memberCoupons(shopId: string, customerId: string, epoch: number): Promise<MemberCoupon[] | null>;
  /** ゲストの注文照会（0067。lookup_order と同じ形、外れた照会を IP・注文ごとに数える）。合わなければ null、上限を超えたら too_many_requests */
  /** emailHash は 0089 が当たっている DB にだけ渡す（アドレスごとの外れの数。省くと古い関数の形で呼ぶ） */
  orderLookup(shopId: string, number: number, email: string, ipHash: string | null, emailHash?: string | null): Promise<Record<string, unknown> | null>;
  /** 会員の注文 1 件（0017、領収書。lookup_order と同じ形）。世代が合わない・無ければ null */
  memberOrder(shopId: string, customerId: string, epoch: number, number: number): Promise<Record<string, unknown> | null>;
  memberSaveAddress(shopId: string, customerId: string, epoch: number, name: string | null, address: Record<string, unknown>): Promise<boolean>;
  /** 「お得な情報やセールの案内を受け取る」を本人が変える（0050。世代を確かめる） */
  memberSetMarketingConsent(shopId: string, customerId: string, epoch: number, consent: boolean): Promise<boolean>;
  /** 会員へのお知らせ（0155）。本人に見えるもの（新しい順、50 件）と未読の数。セッションが生きていなければ null */
  memberNewsList(shopId: string, customerId: string, epoch: number, sessionId: string): Promise<MemberNewsList | null>;
  /** 既読にする（ids が null なら見えるものすべて）。既読にした数。セッションが生きていなければ null */
  memberNewsRead(shopId: string, customerId: string, epoch: number, sessionId: string, ids: string[] | null): Promise<number | null>;
  /** 本人のお気に入り（0123、新しい順・見える商品だけ）。セッションが生きていなければ null */
  memberFavorites(shopId: string, customerId: string, epoch: number, sessionId: string): Promise<{ product_id: string; slug: string; created_at: string }[] | null>;
  /** お気に入りに足す・外す（0123）。セッションが生きていなければ null。見えない商品は product_not_found、上限は favorites_full */
  memberFavoriteSet(shopId: string, customerId: string, epoch: number, sessionId: string, productId: string, on: boolean): Promise<boolean | null>;
  /** ゲストのお気に入りを会員へ移す（0123、50 まで）。移した数。セッションが生きていなければ null */
  memberFavoritesMerge(shopId: string, customerId: string, epoch: number, sessionId: string, productIds: readonly string[]): Promise<number | null>;
  /**
   * 退会・全端末からログアウト・連携を外す・パスキーを消す: sessionId を渡すと（0090 が当たっている DB だけ）、
   * ログインを確かめてから 15 分以内のセッションでなければ reauth_required を投げる（盗まれた Cookie から消されない）
   */
  memberWithdraw(shopId: string, customerId: string, epoch: number, sessionId?: string): Promise<MemberWithdrawResult>;
  memberLogoutAll(shopId: string, customerId: string, epoch: number, sessionId?: string): Promise<boolean>;
  /** パスワードでログインする（0013）。照合・回数の制限は DB。パスワードは保存しない・ログに出さない */
  memberPasswordLogin(shopId: string, email: string, password: string, ipHash: string | null): Promise<MemberLoginResult>;
  /** パスワードを決める・変える（0013）。新しい世代を返す（世代が合わなければ null） */
  /**
   * パスワードの設定。ログインしてから 15 分以内のセッション（sessionId）だけ（0057。過ぎていれば reason: 'reauth'）。
   * 成功すると今のセッションの行が新しい世代に付け替わる（ほかの端末は止まる）
   */
  memberSetPassword(shopId: string, customerId: string, epoch: number, password: string, sessionId?: string): Promise<MemberSetPasswordResult>;
  /** 会員が自分でメールアドレスを変える（0166）。ログインしてから 15 分以内のセッションだけ。コードは HMAC の値だけを渡す */
  memberEmailChangeStart(shopId: string, customerId: string, epoch: number, sessionId: string, newEmail: string, codeHash: string, ipHash: string | null): Promise<MemberEmailChangeStart>;
  memberEmailChangeVerify(shopId: string, customerId: string, epoch: number, sessionId: string, codeHash: string): Promise<MemberEmailChangeVerify>;
  /** WordPress のパスワードの取り込み（0013、bcrypt の形式だけ）。呼び出し側が owner の所有を確かめてから呼ぶ */
  importMemberPasswords(shopId: string, rows: { email: string; hash: string }[]): Promise<Record<string, number>>;
  /** 外部のアカウントでログインする（0014）。link があればログイン中のその会員に結びつける */
  /** LINE / Google でのログイン・連携。連携（link）は 0057 以降、ログインしてから 15 分以内のセッション（sessionId）だけ（過ぎていれば reason: 'reauth'） */
  memberOauthLogin(shopId: string, provider: "line" | "google", subject: string, email: string | null, emailVerified: boolean, link: { customerId: string; epoch: number; sessionId?: string } | null): Promise<MemberLoginResult>;
  memberUnlinkIdentity(shopId: string, customerId: string, epoch: number, provider: "line" | "google", sessionId?: string): Promise<boolean>;
  /** ショップごとの提供元の設定（0014）。secret_box は暗号文（src/members/secret-box.ts で開く）。無ければ null */
  shopOauthClient(shopId: string, provider: "line" | "google"): Promise<{ client_id: string; secret_box: string } | null>;
  /** ヘッドレスの引き換え券（0014、2 分・1 回限り） */
  memberHandoffCreate(shopId: string, customerId: string, epoch: number, tokenHash: string): Promise<string>;
  memberHandoffRedeem(shopId: string, id: string, tokenHash: string): Promise<MemberLoginResult>;
  /** 期限切れのチャレンジを消す（Cron） */
  memberLoginCleanup(): Promise<number>;
  /** 会員のセッション（0045）。作る: 世代が今と違えば null */
  /** authenticatedAt: 作り直すときに引き継ぐ「ログインを確かめた時刻」（0090 が当たっている DB だけ渡す。省けば今） */
  memberSessionStart(shopId: string, customerId: string, epoch: number, kind: "web" | "api", label: string | null, ttlSeconds: number, authenticatedAt?: string | null): Promise<string | null>;
  /** Cookie のセッションが生きているか（最後に使った日時も更新する） */
  memberSessionCheck(shopId: string, customerId: string, epoch: number, sessionId: string): Promise<boolean>;
  /** 0097: 同じ確かめと、会員の条件で使っている独自項目の値 */
  memberSessionCheckAttrs(shopId: string, customerId: string, epoch: number, sessionId: string): Promise<{ ok: boolean; attrs: Record<string, unknown> }>;
  /** 0098: 会員の読み取りの経路（会員のセッションを確かめ、合う会員の条件の商品を足す）。形は product_public_list / 詳細 / カート */
  productMemberList(args: Record<string, unknown>): Promise<unknown>;
  productMemberGet(args: Record<string, unknown>): Promise<unknown>;
  /** 0112: 選んだ slug の商品（product_member_pick） */
  productMemberPick(args: Record<string, unknown>): Promise<unknown>;
  productMemberSkus(args: Record<string, unknown>): Promise<unknown>;
  /** 0185: カートの行の商品の画像（product_member_images） */
  productMemberImages(args: Record<string, unknown>): Promise<unknown>;
  /** 0100: 会員限定のページ・記事の読み取り（page_member_get / article_member_get / articles_member_page。ブログをまたぐ articles_member_multi は 0140） */
  contentMemberRpc(fn: "page_member_get" | "article_member_get" | "articles_member_page" | "articles_member_multi", args: Record<string, unknown>): Promise<unknown>;
  /** 0097: 本文のブロックの出し分けに使う会員の条件（モジュールが OFF なら空） */
  shopAudiencesRender(shopId: string): Promise<{ id: string; name: string; condition: unknown; free_over_jpy?: number; free_over_excludes_sale?: boolean }[]>;
  /** ヘッドレスの refresh を回す。使い回しならその行を取り消して reuse */
  memberSessionRefresh(shopId: string, customerId: string, epoch: number, sessionId: string, gen: number): Promise<MemberSessionRefresh>;
  /** 取り消す（logout: 自分の端末 / revoked: 一覧から別の端末） */
  memberSessionRevoke(shopId: string, customerId: string, epoch: number, sessionId: string, reason: "logout" | "revoked"): Promise<boolean>;
  /** ログイン中の端末。世代が合わなければ null */
  memberSessionsList(shopId: string, customerId: string, epoch: number): Promise<MemberSessionRow[] | null>;
  /** 終わったセッションを消す（Cron） */
  memberSessionCleanup(): Promise<number>;
  /** パスキーの challenge を出す（0046）。register はログインしてから 15 分以内のセッションだけ */
  /** ヘッドレスのパスキーの追加の券（0070。15 分以内の api のセッションだけ） */
  memberPasskeyTicketCreate(shopId: string, customerId: string, epoch: number, sessionId: string, tokenHash: string): Promise<{ ok: true; id: string } | { ok: false; reason: "disabled" | "session" | "reauth" | "limited" }>;
  /** 券を使う（1 回限り）。合わなければ ok: false */
  memberPasskeyTicketTake(shopId: string, ticketId: string, tokenHash: string): Promise<{ ok: true; customer_id: string; session_epoch: number; email: string | null } | { ok: false }>;
  memberPasskeyBegin(shopId: string, purpose: "login" | "register", challengeHash: string, ipHash: string | null, member?: { customerId: string; epoch: number; sessionId: string }): Promise<PasskeyBegin>;
  memberPasskeyRegister(
    shopId: string,
    challengeId: string,
    challengeHash: string,
    member: { customerId: string; epoch: number; sessionId: string },
    key: { credentialId: string; publicKey: string; alg: number; signCount: number; rpId: string; backedUp: boolean; label: string | null },
  ): Promise<{ ok: true; id: string; email: string | null; mail_from: string | null } | { ok: false; reason: "expired" | "session" | "reauth" | "duplicate" | "too_many" | "disabled" }>;
  /** 署名を確かめるための公開鍵（今のドメインで登録したものだけ）。無ければ null */
  memberPasskeyLookup(shopId: string, credentialId: string): Promise<{ id: string; customer_id: string; public_key: string; alg: number } | null>;
  memberPasskeyLogin(shopId: string, challengeId: string, challengeHash: string, passkeyId: string, signCount: number, backedUp: boolean): Promise<MemberLoginResult | { ok: false; reason: "counter" }>;
  memberPasskeysList(shopId: string, customerId: string, epoch: number): Promise<PasskeyRow[] | null>;
  memberPasskeyDelete(shopId: string, customerId: string, epoch: number, id: string, sessionId?: string): Promise<boolean>;
  /** 期限切れの challenge を消す（Cron） */
  memberPasskeyCleanup(): Promise<number>;
  /** 返金に必要な情報（キャンセル処理の前段） */
  /** payment_status は 0156 から（それより前の DB では無い = 入金済み） */
  orderPaymentInfo(orderId: string, shopId: string): Promise<{ order_id: string; status: string; payment_provider: string | null; payment_ref: string | null; total_jpy: number; payment_status?: string } | null>;
  /** 注文の決済の口座（0090 の orders.payment_account。0090 が当たっている DB でだけ呼ぶ）。無ければ null */
  orderPaymentAccount(orderId: string, shopId: string): Promise<string | null>;
  /** キャンセル: 在庫を戻し cancelled / refunded にする（返金は呼び出し側が先に行う） */
  /** reason は 0156 から（refused = 受け取り拒否。未入金の注文だけ） */
  cancelOrder(orderId: string, shopId: string, refunded: boolean, reason?: "refused"): Promise<{ order_id: string; status: string; already: boolean }>;
  /** 取引メール用の連絡先と明細（同梱メールプラグイン専用） */
  orderContact(orderId: string, shopId: string): Promise<Record<string, unknown>>;
  /** 予約を解放（pending のときだけ）。戻り値: 解放したか */
  releaseReservation(reservationId: string, shopId: string): Promise<boolean>;
  /** 決済ページの期限切れの解放。会員の予約なら hooks checkout.abandoned を積む（0105） */
  releaseReservationAbandoned(reservationId: string, shopId: string): Promise<boolean>;
  /** TTL 切れ予約の一括解放（Cron） */
  releaseExpiredReservations(): Promise<number>;
  /** Webhook の冪等化。初見なら true */
  recordWebhookEvent(provider: string, eventId: string): Promise<boolean>;
  /** 記録済み（処理が済んだ）イベントか（0128。再配信なら何もしない） */
  webhookEventSeen(provider: string, eventId: string): Promise<boolean>;
  /** 予約の状態と、その予約で確定した注文の支払いの参照（無ければ null）。同じ予約に 2 回目の支払いが来たかを決済の流れが確かめる */
  reservationPayment(reservationId: string, shopId: string): Promise<{ status: string | null; paymentRef: string | null; refundEvent?: string | null }>;
  /**
   * 「返金すると決めた」ことを返金の前に DB に残す（0128。pending なら在庫とクーポンの枠も戻す）。
   * marked = 今決めた（返金する）、same_event = 同じイベントで決めてある（返金をやり直してよい）、other_event = 別のイベントで決めてある（返金しない）
   */
  reservationMarkRefunded(reservationId: string, shopId: string, provider: string, eventId: string): Promise<"marked" | "same_event" | "other_event">;
  /** 発送から p_days 日経過した注文の個人情報をマスク（Cron） */
  maskShippedOrders(days?: number): Promise<number>;
  /** 監査ログの保持（0051）。既定 365 日より古い行を消す（30 日より短くはならない）。戻り値: 消した行数 */
  pruneAuditLog(days?: number): Promise<number>;
  /** ショップのページのゴミ箱で days 日を過ぎたものを消す（0080） */
  purgePagesTrash(days?: number): Promise<number>;
  /** ブログの記事のゴミ箱で days 日を過ぎたものを消す（0081） */
  purgeArticlesTrash(days?: number): Promise<number>;
  /** hooks: 配信待ちを取り出す（リース付き） */
  claimHookDeliveries(limit: number): Promise<HookDeliveryRow[]>;
  /** つなぐ（0088）: 券の行き先（ショップと連携）。期限切れ・使用済みなら null。券は消さない */
  appConnectTicket(ticketHash: string): Promise<{ shop_id: string; endpoint_id: string } | null>;
  /** つなぐ（0088）: 券を引き換えて、連携に結んだトークンを作り、署名シークレットの暗号文を置く。券は 1 回だけ */
  appConnectExchange(ticketHash: string, tokenHash: string, tokenPrefix: string, secretBox: string): Promise<AppConnectExchange>;
  /** つないだ連携の署名シークレットの暗号文（0088）。つないでいなければ null */
  appConnectionSecretBox(endpointId: string): Promise<string | null>;
  /** お店の行動を渡す先（0107）。許しとマニフェストの重なりのある有効な連携 */
  eventRelayTargets(shopId: string): Promise<{ endpoint_id: string; url: string; secret_box: string | null; grant: { types: string[]; visitors: "members" | "all" } }[]>;
  /** hooks: 配信結果を記録（失敗は DB 側でバックオフ） */
  finishHookDelivery(id: string, success: boolean, status: number | null, error: string | null): Promise<void>;
  /** hooks: service_role からイベントを積む（Webhook 処理等） */
  enqueueHook(shopId: string, event: string, payload: Record<string, unknown>): Promise<number>;
  /** Cron の生存記録（/health が読む） */
  recordHeartbeat(name: string): Promise<void>;
  /** Cron の通信の予算を決める設定（0160。workers_plan） */
  cronSettings(): Promise<{ workers_plan: string }>;
  /** 取り出したが送らなかった配信を返す（回数を戻し、すぐ取り出せるように。0160） */
  releaseHookDeliveries(ids: string[]): Promise<void>;
  /**
   * バックアップ JSON（export.json の tables）を空のショップに復元する。id は振り直す。
   * 呼び出し側（管理画面）が owner JWT で shop の所有を確認してから呼ぶこと。戻り値はテーブルごとの件数。
   */
  restoreShopData(shopId: string, tables: Record<string, unknown[]>): Promise<Record<string, number>>;
  /** restore_shop_data の後に呼ぶ: 商品のタグを slug で突き合わせて戻す（0007_tags.sql） */
  restoreProductTags(shopId: string, products: unknown[]): Promise<number>;
  /** restore_shop_data の後に呼ぶ: カテゴリーと、商品・SKU の拡張列を slug / code で突き合わせて戻す（0008_catalog.sql） */
  restoreCatalog(shopId: string, data: { categories: unknown[]; products: unknown[]; skus: unknown[] }): Promise<Record<string, number>>;
  /** 復元の後で税の区分と注文の税率を戻す（0017） */
  restoreTax(shopId: string, products: unknown[], orders: unknown[]): Promise<Record<string, number>>;
  /** 復元の後でクーポン・注文の値引き・配送の指定・お問い合わせ番号を戻す（0022）。tables は書き出しのまま */
  restoreCommerce(shopId: string, tables: Record<string, unknown>): Promise<Record<string, number>>;
  /** 復元の後で取り込み元の ID・明細の品名・SKU の無い明細を戻す（0023） */
  restoreHistory(shopId: string, tables: Record<string, unknown>): Promise<Record<string, number>>;
  /** 復元の後で会員の外部の ID と独自項目を戻す（0047）。customers は書き出しのまま */
  restoreCustomerMaster(shopId: string, customers: unknown[]): Promise<Record<string, number>>;
  /** お問い合わせとやり取り（0061）。注文番号・会員のメールアドレスで新しい行に結び直す */
  restoreInquiries(shopId: string, data: Record<string, unknown[]>): Promise<Record<string, number>>;
  /** 画像を SKU に結んだもの（0063）を、復元した画像に写す（キーで結ぶ） */
  restoreProductImageOptions(shopId: string, items: { storage_key: unknown; options: unknown }[]): Promise<Record<string, number>>;
  /** SKU を分ける軸（0065）。ショップ・カテゴリー・商品の軸を戻す（商品は SKU に合うものだけ）。{ shop: null } だけで呼ぶと既定を外す */
  restoreOptionAxes(shopId: string, data: { shop?: unknown; categories?: unknown[]; products?: unknown[]; option_names?: unknown }): Promise<Record<string, number>>;
  /** 0146: 商品の発売日を URL の名前で戻す（restore_catalog の後） */
  restoreProductReleasedAt(shopId: string, items: { slug: unknown; released_at: unknown }[]): Promise<Record<string, number>>;
  /** 0148: 非公開の商品の公開日（予約公開）を URL の名前で戻す */
  restoreProductPublishAt(shopId: string, items: { slug: unknown; publish_at: unknown }[]): Promise<Record<string, number>>;
  /**
   * AI 用トークン経由の操作（docs/ai-access.md）。呼べるのは api_* だけで、各 RPC が SQL 側で
   * トークン・スコープ・ショップ所有を検証する。p_token_hash は Worker で SHA-256 にした値。
   */
  /** Stripe Connect の接続先 ID（お客様の画面には渡さない列。決済ページを作るときだけ読む、0028） */
  shopStripeAccount(shopId: string): Promise<string | null>;
  /** 戻り先の画面のための注文の状態（0035。quote の識別子で引く。個人情報は返さない） */
  checkoutStatus(shopId: string, quoteId: string): Promise<CheckoutStatusResult>;
  /** 0180: 決済ページの ID を入れる・入れ替える（expected が今の ID と同じときだけ、最初は null）。入れたら true */
  reservationSetPaymentSession(reservationId: string, shopId: string, session: PaymentSessionRef, expected: string | null): Promise<boolean>;
  /** 0189: Stripe Connect の決済ページとそれを作ったアカウントを予約に残す（未確定でまだ無い予約だけ。残せたら true） */
  reservationSetStripeSession(reservationId: string, shopId: string, account: string, sessionId: string): Promise<boolean>;
  /** 0189: 予約の決済ページとそれを作った Stripe の接続済みアカウント（無ければ null） */
  reservationStripeSession(reservationId: string, shopId: string): Promise<{ account: string; session: string } | null>;
  /** 0180: お支払いに戻るための予約（照会の quote か、会員の予約 id）。0181 から署名した券の予約 id だけでも */
  reservationPaymentGet(shopId: string, by: { quoteId: string } | { reservationId: string; customerId: string; epoch: number } | { reservationId: string }): Promise<ReservationPayment | null>;
  /** 0181: 24 時間たった未払いの KOMOJU の予約に checkout.payment_pending を積む（積んだ数） */
  enqueuePaymentReminders(limit: number): Promise<number>;
  /** 0181: お支払いのお願いのメールの中身（まだ払えるときだけ） */
  reservationReminderContact(reservationId: string, shopId: string): Promise<ReminderContact | null>;
  /** 0181: お支払いのお願いを LINE で送る相手（会員が LINE と結びつき、まだ払えるときだけ） */
  reservationLineRecipient(reservationId: string, shopId: string): Promise<{ line_user_id: string; reservation_id: string; expires_at: string; total_jpy: number; shop: { name: string; slug: string; domain: string | null } } | null>;
  /** ショップの settings.headless（中継元の IP を含む。公開の settings には無い、0034）。X-Banto-Client-IP が付いた通信のときだけ読む */
  shopHeadless(shopId: string): Promise<Record<string, unknown> | null>;
  /** 管理者ログインの回数の制限（0030）。Supabase に問い合わせる前に確かめ、結果を記録する */
  adminLoginCheck(emailHash: string, ipHash: string | null): Promise<{ allowed: boolean; retry_after_seconds?: number }>;
  adminLoginRecord(emailHash: string, ipHash: string | null, success: boolean): Promise<void>;
  apiRpc<T>(fn: `api_${string}`, args: Record<string, unknown>): Promise<T>;
  /** 画像を裏で取り込む（同梱モジュール woo_import、0039）。Cron が期限の来た分を取り出し、結果を書く */
  /** limit: その回に進められる数（0160。渡さなければ今までどおりプランの数） */
  imageImportClaim(limit?: number): Promise<ImageImportJob[]>;
  imageImportFinish(results: ({ id: number; storage_key: string } | { id: number; error: string })[]): Promise<{ done: number; retry: number; failed: number }>;
}

export interface ImageImportJob {
  id: number;
  shop_id: string;
  product_id: string;
  url: string;
}

/** checkout_status（0035）の応答。confirmed のときだけ order が入る */
export interface CheckoutStatusResult {
  status: "pending" | "confirmed" | "released" | "not_found";
  order: ({ number: number; status: string; total_jpy: number; payment_provider: string | null; created_at: string } & Partial<CheckoutStatusDetail>) | null;
  expires_at: string | null;
  /** 0180 から: KOMOJU の決済ページのある未確定の予約（お支払いに戻れる） */
  resumable?: boolean;
}

/** 0192 から: 確定した注文の明細と金額の内訳（GA4 の purchase。個人情報は入らない） */
export interface CheckoutStatusDetail {
  shipping_jpy: number;
  fee_jpy: number;
  discount_jpy: number;
  coupons: string[];
  shipping_tax_rate: number | string | null;
  tax_rounding: string | null;
  items: { sku: string; name: string; variant: string | null; brand: string | null; category: string | null; price: number; qty: number; discount_jpy: number | null; tax_rate: number | string | null }[];
}

/** 0193: GA4 の Measurement Protocol の材料 */
export interface Ga4OrderFacts extends CheckoutStatusDetail {
  number: number;
  status: string;
  created_at: string;
  total_jpy: number;
  measurement_id: string | null;
  /** モジュール ga4 が ON で、サーバーから送る設定（settings.analytics.mp）がある */
  enabled: boolean;
  mp_since: string | null;
  ga: { client_id: string; session_id?: string } | null;
}

/** 予約の決済ページ（0180、reservations.payment_session） */
export interface PaymentSessionRef {
  provider: "komoju";
  id: string;
  /** 作ったときの支払いの種類（作り直すときも同じ種類だけ） */
  types?: string[];
}

/** お支払いに戻るための予約（0180 の reservation_payment_get） */
export interface ReservationPayment {
  reservation_id: string;
  status: "pending" | "confirmed" | "released";
  expires_at: string;
  quote_id: string | null;
  payment_session: PaymentSessionRef | null;
  payment_method: string | null;
  total_jpy: number;
}

/** お支払いのお願いのメールの中身（0181 の reservation_reminder_contact） */
export interface ReminderContact {
  reservation_id: string;
  expires_at: string;
  total_jpy: number;
  customer_email: string;
  customer_name: string | null;
  items: { name: string; qty: number; unit_price_jpy: number }[];
  shop: { name: string; slug: string; domain: string | null; contact_email: string | null };
}

/** 会員ページの「お支払いが済んでいないお申し込み」（0180、member_get の pending_payments） */
export interface MemberPendingPayment {
  reservation_id: string;
  created_at: string;
  expires_at: string;
  total_jpy: number;
  payment_method: string | null;
  items: { name: string; qty: number }[];
}

export function createPrivilegedDb(opts: PrivilegedDbOptions): PrivilegedDb {
  const doFetch = opts.fetch ?? fetch;
  const base = opts.url.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    ...supabaseHeaders(opts.serviceRoleKey),
    "Content-Type": "application/json",
  };
  if (opts.actor) headers[ACTOR_HEADER] = opts.actor;

  async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const res = await doFetch(`${base}/rest/v1/rpc/${fn}`, { method: "POST", headers, body: JSON.stringify(args) });
    if (!res.ok) {
      const text = await res.text();
      let message = text;
      let details: string | undefined;
      try {
        const j = JSON.parse(text) as { message?: string; details?: string; hint?: string };
        message = j.message ?? text;
        details = j.details ?? j.hint;
      } catch {
        /* not JSON */
      }
      throw new PrivilegedRpcError(fn, res.status, message, details);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  return {
    themePreviewSettings: (shopId, versionId) => rpc<Record<string, unknown> | null>("theme_preview_settings", { p_shop_id: shopId, p_version_id: versionId }),
    reserveStock: (shopId, items, ttlSeconds, limits, customerId) =>
      rpc<string>("reserve_stock", {
        p_shop_id: shopId, p_items: items, p_ttl_seconds: ttlSeconds,
        // 予約の上限の材料（0029、reserveLimits() で作る）
        ...(limits ? { p_quote_id: limits.quoteId, p_subject_hash: limits.subjectHash, p_ip_hash: limits.ipHash } : {}),
        // 会員限定の商品の判定（0129）
        ...(customerId ? { p_customer_id: customerId } : {}),
      }),
    confirmReservation: (reservationId, shopId, order) =>
      rpc<string>("confirm_reservation", { p_reservation_id: reservationId, p_shop_id: shopId, p_order: order }),
    reservationPaymentFeeCheck: (reservationId, shopId) => rpc<number>("reservation_payment_fee_check", { p_reservation_id: reservationId, p_shop_id: shopId }),
    memberFreeShippingOver: async (shopId, member) => {
      const r = await rpc<unknown>("member_free_shipping_over", { p_shop_id: shopId, p_customer_id: member.id, p_epoch: member.epoch, p_session_id: member.sid });
      return typeof r === "number" && Number.isInteger(r) && r >= 0 ? r : null;
    },
    memberFreeShipping: async (shopId, member) => {
      const r = await rpc<unknown>("member_free_shipping", { p_shop_id: shopId, p_customer_id: member.id, p_epoch: member.epoch, p_session_id: member.sid });
      if (!Array.isArray(r)) return [];
      return r
        .map((x) => x as { free_over_jpy?: unknown; exclude_sale?: unknown })
        .filter((x) => typeof x.free_over_jpy === "number" && Number.isInteger(x.free_over_jpy) && x.free_over_jpy >= 0)
        .map((x) => ({ over: x.free_over_jpy as number, excludeSale: x.exclude_sale === true }));
    },
    attachReservationCustomer: (reservationId, shopId, customer) =>
      rpc<void>("attach_reservation_customer", { p_reservation_id: reservationId, p_shop_id: shopId, p_customer: customer }),
    couponLookup: (shopId, codes, subject, customerId) => rpc("coupon_lookup", { p_shop_id: shopId, p_codes: codes, p_subject: subject, ...(customerId ? { p_customer_id: customerId } : {}) }),
    importMembers: (shopId, rows) => rpc("import_members", { p_shop_id: shopId, p_rows: rows }),
    memberLoginStart: (shopId, email, codeHash, linkHash, ipHash, returnTo) =>
      rpc("member_login_start", { p_shop_id: shopId, p_email: email, p_code_hash: codeHash, p_link_hash: linkHash, p_ip_hash: ipHash, p_return_to: returnTo }),
    memberLoginVerify: (shopId, challengeId, codeHash, linkHash) =>
      rpc("member_login_verify", { p_shop_id: shopId, p_challenge_id: challengeId, p_code_hash: codeHash, p_link_hash: linkHash }),
    memberLoginPeek: (shopId, challengeId, linkHash) => rpc("member_login_peek", { p_shop_id: shopId, p_challenge_id: challengeId, p_link_hash: linkHash }),
    memberGet: (shopId, customerId, epoch, withOrders) => rpc("member_get", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_with_orders: withOrders }),
    shopSecret: (shopId, purpose) => rpc("shop_secret", { p_shop_id: shopId, p_purpose: purpose }),
    ga4OrderFacts: (orderId, shopId) => rpc<Ga4OrderFacts | null>("ga4_order_facts", { p_order_id: orderId, p_shop_id: shopId }),
    orderLineRecipient: (orderId, shopId) => rpc("order_line_recipient", { p_order_id: orderId, p_shop_id: shopId }),
    lineTestRecipient: (shopId, email) => rpc("line_test_recipient", { p_shop_id: shopId, p_email: email }),
    lineTestRecipientMember: (shopId, customerId) => rpc("line_test_recipient_member", { p_shop_id: shopId, p_customer_id: customerId }),
    noticeLineFallback: async (deliveryId) => (await rpc<number | null>("notice_line_fallback", { p_delivery_id: deliveryId })) ?? 0,
    memberSetNoticeChannel: (shopId, customerId, epoch, channel) => rpc("member_set_notice_channel", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_channel: channel }),
    memberSetLineMarketingConsent: (shopId, customerId, epoch, consent) => rpc<boolean>("member_set_line_marketing_consent", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_consent: consent }),
    memberLineFriendRecord: (shopId, customerId, friend) => rpc<boolean>("member_line_friend_record", { p_shop_id: shopId, p_customer_id: customerId, p_friend: friend }),
    tryonRequest: (shopId, storeId, items, customer, visitDate) => rpc("tryon_request", { p_shop_id: shopId, p_store_id: storeId, p_items: items, p_customer: customer, p_visit_date: visitDate }),
    orgInvitationPeek: (tokenHash) => rpc("org_invitation_peek", { p_token_hash: tokenHash }),
    memberTryonRequests: (shopId, customerId, epoch) => rpc("member_tryon_requests", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch }),
    memberTryonCancel: (shopId, customerId, epoch, number) => rpc("member_tryon_cancel", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_number: number }),
    memberTryonExtend: (shopId, customerId, epoch, number, today, expected) => rpc("member_tryon_extend", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_number: number, p_today: today, p_expected: expected }),
    tryonContact: (requestId, shopId) => rpc("tryon_contact", { p_request_id: requestId, p_shop_id: shopId }),
    tryonLineRecipient: (requestId, shopId) => rpc("tryon_line_recipient", { p_request_id: requestId, p_shop_id: shopId }),
    tryonExpire: (today) => rpc("tryon_expire", { p_today: today }),
    tryonRemind: (today, hour) => rpc("tryon_remind", { p_today: today, p_hour: hour }),
    appliedMigrations: async () => {
      const r = await rpc<{ migrations?: unknown } | null>("banto_setup_state", {});
      return Array.isArray(r?.migrations) ? r.migrations.filter((x): x is string => typeof x === "string") : [];
    },
    async shopNoticeTexts(shopId, kind) {
      // 文面が読めない（DB の一時的な誤りなど）ときは既定の文面で送る。注文の知らせそのものを止めない（docs/notices.md「送るとき」）
      try {
        const state = await rpc<{ migrations?: unknown } | null>("banto_setup_state", {});
        if (!(Array.isArray(state?.migrations) && state.migrations.includes(NOTICE_TEXTS_MIGRATION))) return [];
        const res = await doFetch(`${base}/rest/v1/shop_notice_texts?select=kind,channel,subject,body&shop_id=eq.${encodeURIComponent(shopId)}&kind=eq.${encodeURIComponent(kind)}`, { headers });
        if (!res.ok) return [];
        return (await res.json()) as NoticeTextRow[];
      } catch {
        return [];
      }
    },
    publishScheduledProducts: () => rpc<number>("publish_scheduled_products", {}),
    maskTryonRequests: (days) => rpc("mask_tryon_requests", { p_days: days }),
    inquiryOrderCheck: (shopId, number, email, ipHash, emailHash) => rpc("inquiry_order_check", { p_shop_id: shopId, p_number: number, p_email: email, p_ip_hash: ipHash, p_email_hash: emailHash }),
    inquiryOrderRef: (shopId, ref) => rpc("inquiry_order_ref", { p_shop_id: shopId, p_ref: ref }),
    inquiryCreate: (shopId, input, linkHash, ipHash) => rpc("inquiry_create", { p_shop_id: shopId, p_input: input, p_link_hash: linkHash, p_ip_hash: ipHash }),
    inquiryPeek: (shopId, linkHash) => rpc("inquiry_peek", { p_shop_id: shopId, p_link_hash: linkHash }),
    inquiryGet: (shopId, access) => rpc("inquiry_get", { p_shop_id: shopId, p_access: access }),
    inquiryMemberList: (shopId, customerId, epoch) => rpc("inquiry_member_list", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch }),
    inquiryCustomerReply: (shopId, access, body, ipHash, attachments) => rpc("inquiry_customer_reply", { p_shop_id: shopId, p_access: access, p_body: body, p_ip_hash: ipHash, p_attachments: attachments ?? [] }),
    inquiryAttachmentGet: (shopId, access, attachmentId) => rpc("inquiry_attachment_get", { p_shop_id: shopId, p_access: access, p_attachment_id: attachmentId }),
    inquiryAttachmentTrashClaim: (limit) => rpc("inquiry_attachment_trash_claim", { p_limit: limit }),
    inquiryAttachmentTrashDone: (keys) => rpc("inquiry_attachment_trash_done", { p_keys: keys }),
    inquiryResendLink: (shopId, number, email, linkHash, ipHash, emailHash) =>
      rpc("inquiry_resend_link", { p_shop_id: shopId, p_number: number, p_email: email, p_link_hash: linkHash, p_ip_hash: ipHash, p_email_hash: emailHash }),
    maskInquiries: (days) => rpc("mask_inquiries", { p_days: days }),
    legalLinksDue: async (limit) => (await rpc<{ shop_id: string; urls: Record<string, string> }[] | null>("legal_links_due", { p_limit: limit })) ?? [],
    legalLinksRecord: (shopId, results) => rpc("legal_links_record", { p_shop_id: shopId, p_results: results }),
    hookManifestsDue: async (limit) => (await rpc<{ id: string; url: string }[] | null>("hook_manifests_due", { p_limit: limit })) ?? [],
    hookManifestRecord: async (endpointId, url, manifest) => (await rpc<boolean>("hook_manifest_record", { p_endpoint_id: endpointId, p_url: url, p_manifest: manifest ?? null })) === true,
    memberClaimCoupon: (shopId, customerId, epoch, campaignId) => rpc("member_claim_coupon", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_campaign_id: campaignId }),
    memberCoupons: (shopId, customerId, epoch) => rpc("member_coupons", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch }),
    orderLookup: (shopId, number, email, ipHash, emailHash) =>
      rpc("order_lookup", { p_shop_id: shopId, p_number: number, p_email: email, p_ip_hash: ipHash, ...(emailHash !== undefined ? { p_email_hash: emailHash } : {}) }),
    memberOrder: (shopId, customerId, epoch, number) => rpc("member_order", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_number: number }),
    memberSetMarketingConsent: (shopId, customerId, epoch, consent) => rpc<boolean>("member_set_marketing_consent", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_consent: consent }),
    memberNewsList: (shopId, customerId, epoch, sessionId) => rpc("member_news_list", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId }),
    memberNewsRead: (shopId, customerId, epoch, sessionId, ids) => rpc("member_news_read", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId, p_ids: ids }),
    memberFavorites: (shopId, customerId, epoch, sessionId) => rpc("member_favorites", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId }),
    memberFavoriteSet: (shopId, customerId, epoch, sessionId, productId, on) => rpc("member_favorite_set", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId, p_product_id: productId, p_on: on }),
    memberFavoritesMerge: (shopId, customerId, epoch, sessionId, productIds) => rpc("member_favorites_merge", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId, p_product_ids: [...productIds] }),
    memberSaveAddress: (shopId, customerId, epoch, name, address) =>
      rpc("member_save_address", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_name: name, p_address: address }),
    memberWithdraw: async (shopId, customerId, epoch, sessionId) => {
      const r = await rpc<{ ok?: boolean; email?: string | null; mail_from?: string | null } | null>("member_withdraw", {
        p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, ...(sessionId ? { p_session_id: sessionId } : {}),
      });
      if (!r || typeof r !== "object" || r.ok !== true) return { ok: false };
      return { ok: true, email: r.email ?? null, mail_from: r.mail_from ?? null };
    },
    memberLogoutAll: (shopId, customerId, epoch, sessionId) =>
      rpc("member_logout_all", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, ...(sessionId ? { p_session_id: sessionId } : {}) }),
    memberLoginCleanup: () => rpc<number>("member_login_cleanup", {}),
    imageImportClaim: (limit) => rpc<ImageImportJob[]>("image_import_claim", limit !== undefined ? { p_limit: limit } : {}),
    imageImportFinish: (results) => rpc("image_import_finish", { p_results: results }),
    memberPasswordLogin: (shopId, email, password, ipHash) => rpc("member_password_login", { p_shop_id: shopId, p_email: email, p_password: password, p_ip_hash: ipHash }),
    memberSetPassword: async (shopId, customerId, epoch, password, sessionId) => {
      const r = await rpc<{ ok: boolean; reason?: string; epoch?: number; email?: string | null; mail_from?: string | null; authenticated_at?: string | null } | null>("member_set_password", {
        p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_password: password, ...(sessionId ? { p_session_id: sessionId } : {}),
      });
      if (r === null || r === undefined) return { ok: false, reason: "session" };
      if (r.ok && typeof r.epoch === "number") {
        return { ok: true, epoch: r.epoch, email: r.email ?? null, mail_from: r.mail_from ?? null, authenticated_at: typeof r.authenticated_at === "string" ? r.authenticated_at : null };
      }
      return { ok: false, reason: r.reason === "reauth" ? "reauth" : "session" };
    },
    memberEmailChangeStart: async (shopId, customerId, epoch, sessionId, newEmail, codeHash, ipHash) => {
      const r = await rpc<{ ok: boolean; reason?: string; send?: boolean; mail_from?: string | null } | null>("member_email_change_start", {
        p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId, p_new_email: newEmail, p_code_hash: codeHash, p_ip_hash: ipHash,
      });
      if (r?.ok) return { ok: true, send: r.send === true, mail_from: r.mail_from ?? null };
      return { ok: false, reason: r?.reason === "reauth" ? "reauth" : r?.reason === "same" ? "same" : "session" };
    },
    memberEmailChangeVerify: async (shopId, customerId, epoch, sessionId, codeHash) => {
      const r = await rpc<{ ok: boolean; reason?: string; old_email?: string | null; new_email?: string; epoch?: number; mail_from?: string | null; authenticated_at?: string | null } | null>("member_email_change_verify", {
        p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId, p_code_hash: codeHash,
      });
      if (r?.ok && typeof r.epoch === "number" && typeof r.new_email === "string") {
        return { ok: true, old_email: r.old_email ?? null, new_email: r.new_email, epoch: r.epoch, mail_from: r.mail_from ?? null, authenticated_at: typeof r.authenticated_at === "string" ? r.authenticated_at : null };
      }
      const reason = r?.reason;
      return { ok: false, reason: reason === "reauth" || reason === "invalid" || reason === "expired" || reason === "unavailable" ? reason : "session" };
    },
    importMemberPasswords: (shopId, rows) => rpc("import_member_passwords", { p_shop_id: shopId, p_rows: rows }),
    memberOauthLogin: (shopId, provider, subject, email, emailVerified, link) =>
      rpc("member_oauth_login", {
        p_shop_id: shopId, p_provider: provider, p_subject: subject, p_email: email, p_email_verified: emailVerified,
        p_link_customer_id: link?.customerId ?? null, p_link_epoch: link?.epoch ?? null, ...(link?.sessionId ? { p_link_session_id: link.sessionId } : {}),
      }),
    memberUnlinkIdentity: (shopId, customerId, epoch, provider, sessionId) =>
      rpc("member_unlink_identity", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_provider: provider, ...(sessionId ? { p_session_id: sessionId } : {}) }),
    shopOauthClient: (shopId, provider) => rpc("shop_oauth_client", { p_shop_id: shopId, p_provider: provider }),
    memberHandoffCreate: (shopId, customerId, epoch, tokenHash) => rpc("member_handoff_create", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_token_hash: tokenHash }),
    memberHandoffRedeem: (shopId, id, tokenHash) => rpc("member_handoff_redeem", { p_shop_id: shopId, p_id: id, p_token_hash: tokenHash }),
    memberSessionStart: (shopId, customerId, epoch, kind, label, ttlSeconds, authenticatedAt) =>
      rpc("member_session_start", {
        p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_kind: kind, p_label: label, p_ttl_seconds: ttlSeconds,
        // ログインを確かめた時刻を引き継ぐとき（0090）。null なら今
        p_authenticated_at: authenticatedAt ?? null,
      }),
    memberSessionCheck: (shopId, customerId, epoch, sessionId) => rpc("member_session_check", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId }),
    memberSessionCheckAttrs: async (shopId, customerId, epoch, sessionId) => {
      const r = await rpc<{ ok?: boolean; attrs?: Record<string, unknown> } | null>("member_session_check_attrs", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId });
      return { ok: r?.ok === true, attrs: r?.attrs && typeof r.attrs === "object" ? r.attrs : {} };
    },
    productMemberList: (args) => rpc<unknown>("product_member_list", args),
    productMemberGet: (args) => rpc<unknown>("product_member_get", args),
    productMemberPick: (args) => rpc<unknown>("product_member_pick", args),
    productMemberSkus: (args) => rpc<unknown>("product_member_skus", args),
    productMemberImages: (args) => rpc<unknown>("product_member_images", args),
    contentMemberRpc: (fn, args) => rpc<unknown>(fn, args),
    shopAudiencesRender: async (shopId) => {
      const r = await rpc<unknown>("shop_audiences_render", { p_shop_id: shopId });
      return Array.isArray(r) ? (r as { id: string; name: string; condition: unknown; free_over_jpy?: number }[]) : [];
    },
    memberSessionRefresh: (shopId, customerId, epoch, sessionId, gen) =>
      rpc("member_session_refresh", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId, p_gen: gen }),
    memberSessionRevoke: (shopId, customerId, epoch, sessionId, reason) =>
      rpc("member_session_revoke", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId, p_reason: reason }),
    memberSessionsList: (shopId, customerId, epoch) => rpc("member_sessions_list", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch }),
    memberSessionCleanup: () => rpc<number>("member_session_cleanup", {}),
    memberPasskeyTicketCreate: (shopId, customerId, epoch, sessionId, tokenHash) => rpc("member_passkey_ticket_create", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_session_id: sessionId, p_token_hash: tokenHash }),
    memberPasskeyTicketTake: (shopId, ticketId, tokenHash) => rpc("member_passkey_ticket_take", { p_shop_id: shopId, p_ticket_id: ticketId, p_token_hash: tokenHash }),
    memberPasskeyBegin: (shopId, purpose, challengeHash, ipHash, member) =>
      rpc("member_passkey_begin", {
        p_shop_id: shopId,
        p_purpose: purpose,
        p_challenge_hash: challengeHash,
        p_ip_hash: ipHash,
        p_customer_id: member?.customerId ?? null,
        p_epoch: member?.epoch ?? null,
        p_session_id: member?.sessionId ?? null,
      }),
    memberPasskeyRegister: (shopId, challengeId, challengeHash, m, k) =>
      rpc("member_passkey_register", {
        p_shop_id: shopId,
        p_challenge_id: challengeId,
        p_challenge_hash: challengeHash,
        p_customer_id: m.customerId,
        p_epoch: m.epoch,
        p_session_id: m.sessionId,
        p_credential_id: k.credentialId,
        p_public_key: k.publicKey,
        p_alg: k.alg,
        p_sign_count: k.signCount,
        p_rp_id: k.rpId,
        p_backed_up: k.backedUp,
        p_label: k.label,
      }),
    memberPasskeyLookup: (shopId, credentialId) => rpc("member_passkey_lookup", { p_shop_id: shopId, p_credential_id: credentialId }),
    memberPasskeyLogin: (shopId, challengeId, challengeHash, passkeyId, signCount, backedUp) =>
      rpc("member_passkey_login", { p_shop_id: shopId, p_challenge_id: challengeId, p_challenge_hash: challengeHash, p_passkey_id: passkeyId, p_sign_count: signCount, p_backed_up: backedUp }),
    memberPasskeysList: (shopId, customerId, epoch) => rpc("member_passkeys_list", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch }),
    memberPasskeyDelete: (shopId, customerId, epoch, id, sessionId) =>
      rpc("member_passkey_delete", { p_shop_id: shopId, p_customer_id: customerId, p_epoch: epoch, p_id: id, ...(sessionId ? { p_session_id: sessionId } : {}) }),
    memberPasskeyCleanup: () => rpc<number>("member_passkey_cleanup", {}),
    applyReservationMemberPrices: (reservationId, shopId) => rpc("apply_reservation_member_prices", { p_reservation_id: reservationId, p_shop_id: shopId }),
    async applyReservationDiscounts(reservationId, shopId, subject, discounts) {
      await rpc("apply_reservation_discounts", { p_reservation_id: reservationId, p_shop_id: shopId, p_subject: subject, p_discounts: discounts });
    },
    orderPaymentInfo: (orderId, shopId) => rpc("order_payment_info", { p_order_id: orderId, p_shop_id: shopId }),
    async orderPaymentAccount(orderId, shopId) {
      // order_payment_info（0004）は列を返さないので、service_role でその列だけ読む（0090）
      const res = await doFetch(`${base}/rest/v1/orders?select=payment_account&id=eq.${encodeURIComponent(orderId)}&shop_id=eq.${encodeURIComponent(shopId)}`, { headers });
      if (!res.ok) throw new PrivilegedRpcError("orders.payment_account", res.status, await res.text());
      const rows = (await res.json()) as { payment_account?: string | null }[];
      const v = rows[0]?.payment_account;
      return typeof v === "string" && v.trim() ? v.trim() : null;
    },
    cancelOrder: (orderId, shopId, refunded, reason) => rpc("cancel_order", { p_order_id: orderId, p_shop_id: shopId, p_refunded: refunded, ...(reason ? { p_reason: reason } : {}) }),
    orderContact: (orderId, shopId) => rpc("order_contact", { p_order_id: orderId, p_shop_id: shopId }),
    releaseReservation: (reservationId, shopId) => rpc<boolean>("release_reservation", { p_reservation_id: reservationId, p_shop_id: shopId }),
    releaseReservationAbandoned: (reservationId, shopId) => rpc<boolean>("release_reservation_abandoned", { p_reservation_id: reservationId, p_shop_id: shopId }),
    releaseExpiredReservations: () => rpc<number>("release_expired_reservations", {}),
    recordWebhookEvent: (provider, eventId) => rpc<boolean>("record_webhook_event", { p_provider: provider, p_event_id: eventId }),
    webhookEventSeen: (provider, eventId) => rpc<boolean>("webhook_event_seen", { p_provider: provider, p_event_id: eventId }),
    async reservationPayment(reservationId, shopId) {
      const q = (table: string, select: string, key: string) =>
        doFetch(`${base}/rest/v1/${table}?select=${select}&${key}=eq.${encodeURIComponent(reservationId)}&shop_id=eq.${encodeURIComponent(shopId)}`, { headers });
      const [res, ord] = await Promise.all([q("reservations", "status,refund_event", "id"), q("orders", "payment_ref", "reservation_id")]);
      if (!res.ok) throw new PrivilegedRpcError("reservations.status", res.status, await res.text());
      if (!ord.ok) throw new PrivilegedRpcError("orders.payment_ref", ord.status, await ord.text());
      const row = ((await res.json()) as { status?: string; refund_event?: string | null }[])[0];
      const ref = ((await ord.json()) as { payment_ref?: string | null }[])[0]?.payment_ref;
      return { status: row?.status ?? null, paymentRef: typeof ref === "string" && ref ? ref : null, refundEvent: typeof row?.refund_event === "string" ? row.refund_event : null };
    },
    reservationMarkRefunded: async (reservationId, shopId, provider, eventId) => {
      const r = await rpc<string>("reservation_mark_refunded", { p_reservation_id: reservationId, p_shop_id: shopId, p_provider: provider, p_event_id: eventId });
      return r === "same_event" || r === "other_event" ? r : "marked";
    },
    maskShippedOrders: (days = 180) => rpc<number>("mask_shipped_orders", { p_days: days }),
    pruneAuditLog: (days = 365) => rpc<number>("prune_audit_log", { p_days: days }),
    purgePagesTrash: (days = 30) => rpc<number>("pages_purge_trash", { p_days: days }),
    purgeArticlesTrash: (days = 30) => rpc<number>("articles_purge_trash", { p_days: days }),
    claimHookDeliveries: (limit) => rpc<HookDeliveryRow[]>("claim_hook_deliveries", { p_limit: limit }),
    appConnectTicket: (ticketHash) => rpc<{ shop_id: string; endpoint_id: string } | null>("app_connect_ticket", { p_ticket_hash: ticketHash }),
    appConnectExchange: (ticketHash, tokenHash, tokenPrefix, secretBox) =>
      rpc<AppConnectExchange>("app_connect_exchange", { p_ticket_hash: ticketHash, p_token_hash: tokenHash, p_token_prefix: tokenPrefix, p_secret_box: secretBox }),
    appConnectionSecretBox: (endpointId) => rpc<string | null>("app_connection_secret_box", { p_endpoint_id: endpointId }),
    eventRelayTargets: (shopId) => rpc("event_relay_targets", { p_shop_id: shopId }),
    finishHookDelivery: (id, success, status, error) =>
      rpc<void>("finish_hook_delivery", { p_id: id, p_success: success, p_status: status, p_error: error }),
    enqueueHook: (shopId, event, payload) => rpc<number>("enqueue_hook", { p_shop_id: shopId, p_event: event, p_payload: payload }),
    recordHeartbeat: (name) => rpc<void>("record_heartbeat", { p_name: name }),
    cronSettings: () => rpc<{ workers_plan: string }>("cron_settings", {}),
    releaseHookDeliveries: (ids) => rpc<void>("release_hook_deliveries", { p_ids: ids }),
    restoreShopData: (shopId, tables) => rpc<Record<string, number>>("restore_shop_data", { p_shop_id: shopId, p_data: tables }),
    restoreProductTags: (shopId, products) => rpc<number>("restore_product_tags", { p_shop_id: shopId, p_products: products }),
    restoreCatalog: (shopId, data) => rpc<Record<string, number>>("restore_catalog", { p_shop_id: shopId, p_data: data }),
    restoreTax: (shopId, products, orders) => rpc("restore_tax", { p_shop_id: shopId, p_products: products, p_orders: orders }),
    restoreCommerce: (shopId, tables) => rpc("restore_commerce", { p_shop_id: shopId, p_data: tables }),
    restoreHistory: (shopId, tables) => rpc("restore_history", { p_shop_id: shopId, p_data: tables }),
    restoreCustomerMaster: (shopId, customers) => rpc("restore_customer_master", { p_shop_id: shopId, p_data: { customers } }),
    restoreInquiries: (shopId, data) => rpc("restore_inquiries", { p_shop_id: shopId, p_data: data }),
    restoreProductImageOptions: (shopId, items) => rpc("restore_product_image_options", { p_shop_id: shopId, p_items: items }),
    restoreOptionAxes: (shopId, data) => rpc("restore_option_axes", { p_shop_id: shopId, p_data: data }),
    restoreProductReleasedAt: (shopId, items) => rpc("restore_product_released_at", { p_shop_id: shopId, p_items: items }),
    restoreProductPublishAt: (shopId, items) => rpc("restore_product_publish_at", { p_shop_id: shopId, p_items: items }),
    async shopStripeAccount(shopId) {
      // お客様の画面（anon）には渡さない列（0028）。決済ページを作るときだけ service_role で読む
      const res = await doFetch(`${base}/rest/v1/shops?select=stripe_account_id&id=eq.${encodeURIComponent(shopId)}`, { headers });
      if (!res.ok) throw new PrivilegedRpcError("shops.stripe_account_id", res.status, await res.text());
      const rows = (await res.json()) as { stripe_account_id?: string | null }[];
      return rows[0]?.stripe_account_id ?? null;
    },
    checkoutStatus: (shopId, quoteId) => rpc<CheckoutStatusResult>("checkout_status", { p_shop_id: shopId, p_quote_id: quoteId }),
    reservationSetStripeSession: async (reservationId, shopId, account, sessionId) =>
      (await rpc<boolean>("reservation_set_stripe_session", { p_reservation_id: reservationId, p_shop_id: shopId, p_account: account, p_session: sessionId })) === true,
    reservationStripeSession: async (reservationId, shopId) => {
      const r = await rpc<{ account?: unknown; session?: unknown } | null>("reservation_stripe_session", { p_reservation_id: reservationId, p_shop_id: shopId });
      return r && typeof r.account === "string" && typeof r.session === "string" ? { account: r.account, session: r.session } : null;
    },
    reservationSetPaymentSession: (reservationId, shopId, session, expected) =>
      rpc<boolean>("reservation_set_payment_session", { p_reservation_id: reservationId, p_shop_id: shopId, p_session: session, p_expected: expected }),
    reservationPaymentGet: (shopId, by) =>
      rpc<ReservationPayment | null>(
        "reservation_payment_get",
        "quoteId" in by
          ? { p_shop_id: shopId, p_quote_id: by.quoteId, p_reservation_id: null, p_customer_id: null, p_epoch: null }
          : "customerId" in by
            ? { p_shop_id: shopId, p_quote_id: null, p_reservation_id: by.reservationId, p_customer_id: by.customerId, p_epoch: by.epoch }
            : { p_shop_id: shopId, p_quote_id: null, p_reservation_id: by.reservationId, p_customer_id: null, p_epoch: null },
      ),
    enqueuePaymentReminders: (limit) => rpc<number>("enqueue_payment_reminders", { p_limit: limit }),
    reservationReminderContact: (reservationId, shopId) => rpc<ReminderContact | null>("reservation_reminder_contact", { p_reservation_id: reservationId, p_shop_id: shopId }),
    reservationLineRecipient: (reservationId, shopId) => rpc("reservation_line_recipient", { p_reservation_id: reservationId, p_shop_id: shopId }),
    async shopHeadless(shopId) {
      const res = await doFetch(`${base}/rest/v1/shops?select=settings&id=eq.${encodeURIComponent(shopId)}`, { headers });
      if (!res.ok) throw new PrivilegedRpcError("shops.settings", res.status, await res.text());
      const rows = (await res.json()) as { settings?: Record<string, unknown> | null }[];
      const h = rows[0]?.settings?.["headless"];
      return h && typeof h === "object" && !Array.isArray(h) ? (h as Record<string, unknown>) : null;
    },
    adminLoginCheck: (emailHash, ipHash) => rpc("admin_login_check", { p_email_hash: emailHash, p_ip_hash: ipHash }),
    adminLoginRecord: (emailHash, ipHash, success) => rpc<void>("admin_login_record", { p_email_hash: emailHash, p_ip_hash: ipHash, p_success: success }),
    apiRpc: (fn, args) => {
      if (!/^api_[a-z_]+$/.test(fn)) throw new Error(`apiRpc: not an api_* function: ${fn}`);
      return rpc(fn, args);
    },
  };
}

/**
 * GoTrue の Admin API（service_role）。運営者の初回作成に使う:
 * 確認メールを待たずに「確認済み」ユーザーを作れるので、Supabase の Site URL を直していなくても
 * セットアップが止まらない（確認メールの既定リンク先は http://localhost:3000）。
 * ここ以外で service_role を使わない（CLAUDE.md §1-3）。
 */
export interface PrivilegedAuth {
  /** メール確認済みのユーザーを作る（運営者）。既存なら code = "email_exists" の AuthError */
  createConfirmedUser(email: string, password: string): Promise<{ id: string; email: string }>;
  /**
   * 運営者の二段階認証の登録をすべて消す（0054。認証アプリをなくしたメンバーを、同じ組織の owner / admin が戻すとき）。
   * 呼ぶ前に必ず org_member_mfa_reset_authorize で許可を確かめる（監査ログもそこで書く）。消した数を返す
   */
  deleteAllFactors(userId: string): Promise<number>;
}

export function createPrivilegedAuth(opts: PrivilegedDbOptions): PrivilegedAuth {
  const doFetch = opts.fetch ?? fetch;
  const base = opts.url.replace(/\/+$/, "");
  return {
    async createConfirmedUser(email, password) {
      const res = await doFetch(`${base}/auth/v1/admin/users`, {
        method: "POST",
        headers: { ...supabaseHeaders(opts.serviceRoleKey), "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, email_confirm: true }),
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = text;
        let code: string | undefined;
        try {
          const j = JSON.parse(text) as { msg?: string; message?: string; error_code?: string; code?: string | number };
          msg = j.msg ?? j.message ?? text;
          code = j.error_code ?? (typeof j.code === "string" ? j.code : undefined);
        } catch {
          /* プレーンテキスト */
        }
        if (code === "email_exists" || /already (been )?registered|already exists/i.test(msg)) code = "email_exists";
        throw new AuthError(msg, res.status, code);
      }
      const u = JSON.parse(text) as { id: string; email: string };
      return { id: u.id, email: u.email };
    },
    async deleteAllFactors(userId) {
      const headers = supabaseHeaders(opts.serviceRoleKey);
      const uid = encodeURIComponent(userId);
      const res = await doFetch(`${base}/auth/v1/admin/users/${uid}`, { headers });
      if (!res.ok) throw new AuthError(await res.text(), res.status);
      const user = (await res.json()) as { factors?: { id: string }[] };
      let n = 0;
      for (const f of user.factors ?? []) {
        const del = await doFetch(`${base}/auth/v1/admin/users/${uid}/factors/${encodeURIComponent(f.id)}`, { method: "DELETE", headers });
        if (!del.ok && del.status !== 404) throw new AuthError(await del.text(), del.status);
        n++;
      }
      return n;
    },
  };
}
