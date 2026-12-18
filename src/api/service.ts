/**
 * AI 用トークンでの操作をまとめる層（docs/ai-access.md）。REST（/api/v1）と MCP（/mcp）の両方がここを使う。
 * 権限の判定は SQL（api_*）側。ここはトークンのハッシュ化、エラーの分類、画像の取り込みだけを担う。
 */
import { cancellable } from "../orders/payment";
import { VARIANT_SIZES, imageKeys, readVariantFiles, thumbWidthOf, variantKey } from "../media/variants";
import type { PrivilegedDb } from "../db/privileged";
import { PrivilegedRpcError } from "../db/privileged";
import type { StorageAdapter } from "../adapters/types";
import { hashApiToken } from "./tokens";
import { MAX_IMAGE_BYTES, MAX_THUMB_BYTES, imageSize, imageUrl, productImageKey, randomKey, sniffImage, thumbKey } from "../media/images";
import { fetchImage, ImageFetchError } from "../media/fetch-image";
import { MAX_VIDEO_BYTES, sniffMp4 } from "../media/video";
import type { ConfigAdapter } from "../adapters/types";
import { CancelError, refundPayment } from "../orders/cancel";
import { withTrackingInfo } from "../orders/tracking";
import { withOrderItemMedia } from "../orders/item-media";
import { couponCursorOf, readCouponCursor, type CustomerCouponPage } from "../coupons/customer-grants";
import { planLimitOf } from "../plan/limits";
import { attachmentResponse, removeAttachments, storeAttachments } from "../modules/inquiries/attachments";
import type { Mailer } from "../mail/send";
import { inquiryLinkHash } from "../members/auth";
import { randomToken } from "../util/signed";
import { returnOrigins, safeReturnUrl, withQueryParam } from "../commerce/checkout";
import { shopHome } from "../storefront/urls";
import { sendAssignNotice, sendReplyNotice } from "../modules/inquiries";
import type { InquiryMailShop } from "../modules/inquiries/mail";
import { deleteThemeFiles, missingThemeAsset, prepareThemeVersion, putThemeAsset, readThemeBundle, removeThemeBundle, sealThemeAssets, storeThemeBundle, themeStorage, unsealThemeAssets } from "../themes/liquid/versions";
import { THEME_PREVIEW_SECONDS, themePreviewUrl } from "../themes/liquid/preview";
import { getLocale } from "../i18n";
import { APP_DATA_KEY_RE, isAppDataKind } from "../apps/app-data";
import { shopImageUrl } from "../pages/markdown";
import { articleFieldDefs } from "../blog/fields";
import { productFields } from "../products/fields";
import { customerFields } from "../customers/fields";

import { getTimeZone } from "../i18n/time";
import { IDEMPOTENCY_KEY_RE, LineInputError, lineMessagesFrom, pushLine, type LineSendStatus } from "../line/send";
import { lineTokenFor } from "../plugins/line_token";
import { paymentLinkUrl, payUntilLabel, sealResumeToken } from "../commerce/payment-resume";


/** テーマ（theme:write / theme:publish、0072）。プレビューのリンクを作る秘密・お店の画面の URL・CPU の上限を気にしなくてよいランタイムか */
export interface ThemeApiDeps {
  secret: string | null;
  publicBase: string;
  cpuUnlimited: boolean;
}

/** お問い合わせの返事のお知らせ（0061）。メールのリンクのトークンを作る秘密・送り手・お店の画面の URL */
export interface InquiryMailDeps {
  secret: string;
  mailer: Mailer | null;
  publicBase: string;
}

/** AI から変えられるお問い合わせの状態 */
export const INQUIRY_API_STATUSES = ["closed", "waiting_shop", "waiting_customer"] as const;
export type InquiryApiStatus = (typeof INQUIRY_API_STATUSES)[number];
export const isInquiryApiStatus = (v: unknown): v is InquiryApiStatus => typeof v === "string" && (INQUIRY_API_STATUSES as readonly string[]).includes(v);

export type ApiErrorCode = "unauthorized" | "forbidden" | "not_found" | "invalid" | "conflict" | "migration_required" | "upstream";

/** 会員の結びつけの一覧の鍵の長さ（0167 の api_customers_links と同じ） */
export const LINK_KEY_MIN = 32;
export const LINK_KEY_MAX = 256;
const LINK_KEY_RE = new RegExp(`^[\\x21-\\x7e]{${LINK_KEY_MIN},${LINK_KEY_MAX}}$`);

export class ApiError extends Error {
  constructor(
    public readonly code: ApiErrorCode,
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** 画像の options の入力（0063）。無ければ undefined、object でなければ 400。中の値の形は SQL が確かめる */
export function imageOptionsInput(v: unknown): Record<string, unknown> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) throw new ApiError("invalid", "options must be an object", 400);
  return v as Record<string, unknown>;
}

/** multipart の欄・クエリの options（JSON の文字列） */
export function parseOptionsText(v: unknown): unknown {
  if (typeof v !== "string") throw new ApiError("invalid", "options must be a JSON object", 400);
  try {
    return JSON.parse(v);
  } catch {
    throw new ApiError("invalid", "options must be a JSON object", 400);
  }
}

function mapRpcError(e: unknown): never {
  if (e instanceof PrivilegedRpcError) {
    if (e.is("unauthorized") || e.status === 401 || e.status === 403) throw new ApiError("unauthorized", "invalid, expired or insufficiently scoped token", 401);
    if (e.is("not_found")) throw new ApiError("not_found", "not found", 404);
    if (e.is("invalid_link_key")) throw new ApiError("invalid", "invalid_link_key: send X-Banto-Link-Key with 32 to 256 characters", 400);
    // お支払いの状態（0156）
    if (e.is("invalid_cancel_reason")) throw new ApiError("invalid", "invalid_cancel_reason: reason refused is only for unpaid orders that were shipped", 400);
    if (e.is("not_payable")) throw new ApiError("invalid", "not_payable: only unpaid orders that are pending or shipped can be marked as paid", 400);
    // 公開の切り替えと回数の上限は、発行者が owner / admin のときだけ（0129）
    if (e.is("admin_required")) throw new ApiError("forbidden", "admin_required: only an organization owner or admin can change this", 403);
    // クーポンと会員（0036）
    // 会員の条件（0144）: OFF でも外す（audience: null）ことはできると伝える
    if (e.is("module_disabled:audiences")) throw new ApiError("conflict", "module_disabled: turn on the module audiences in the admin screen to set an audience; removing it (audience: null) works even while it is off", 409);
    if (e.is("module_disabled")) throw new ApiError("conflict", "module_disabled: turn on the module (coupons / inquiries / pages / blog / audiences / dialogs / member_news) in the admin screen", 409);
    // 商品の会員限定（0144）
    if (e.is("audience_not_found")) throw new ApiError("invalid", "audience_not_found: no audience with this id or name in this shop (GET /audiences lists them)", 400);
    if (e.is("audience_display_only")) throw new ApiError("invalid", "audience_display_only: this audience uses URL parameters and cannot be put on products (product_usable is false in GET /audiences)", 400);
    // is() は前方一致なので、長い名前（invalid_audience_mode / _hide）を invalid_audience より先に見る
    if (e.is("invalid_audience_mode")) throw new ApiError("invalid", "invalid_audience_mode: hide or buy", 400);
    if (e.is("invalid_audience_hide")) throw new ApiError("invalid", "invalid_audience_hide: true or false", 400);
    if (e.is("invalid_audience")) throw new ApiError("invalid", "invalid_audience: an audience id or name (string), or null to remove it", 400);
    if (e.is("audience_hide_requires_hide")) throw new ApiError("invalid", "audience_hide_requires_hide: audience_hide can be true only with audience_mode hide", 400);
    if (e.is("invalid_store_only")) throw new ApiError("invalid", "invalid_store_only: true or false", 400);
    if (e.is("invalid_search_keywords")) throw new ApiError("invalid", "invalid_search_keywords: string or null", 400);
    if (e.is("search_keywords_too_long")) throw new ApiError("invalid", "search_keywords_too_long: up to 200 characters", 400);
    if (e.is("invalid_publish_at")) throw new ApiError("invalid", "invalid_publish_at: a date-time string with an offset (e.g. 2024-12-01T10:00:00+09:00) up to 10 years from now, or null to cancel; the product is published by the next scheduled run after it", 400);
    if (e.is("invalid_released_at")) throw new ApiError("invalid", "invalid_released_at: a date-time string with an offset (e.g. 2024-05-01T10:00:00+09:00; a date alone is 00:00 UTC) between 1990 and 10 years from now, or null to remove it", 400);
    // 項目の定義（0145）: invalid_fields:<番号>:<理由>
    if (/invalid_fields:/.test(e.dbMessage)) throw new ApiError("invalid", e.dbMessage.replace(/^.*?(invalid_fields:[a-z_0-9:]+).*$/s, "$1") + ": send an array of up to 150 { key: ^[a-z][a-z0-9_]{0,39}$ (unique), label (1-60 chars), type: text | textarea | number | url | select | image, options (select only, up to 50 of 1-60 chars), public, card (public only) }; customer fields cannot use image, and public / card cannot be true (see docs/ai-access.md §19)", 400);
    // 会員へのお知らせ（0155）
    if (e.is("member_news_full")) throw new ApiError("conflict", "member_news_full: a shop can have up to 100 news for all members (news for one member have no limit; the oldest beyond 200 per member are removed)", 409);
    if (/invalid_member_news:/.test(e.dbMessage)) throw new ApiError("invalid", e.dbMessage.replace(/^.*?(invalid_member_news:[a-z_:]+).*$/s, "$1") + " (see docs/member-news.md for the fields)", 400);
    // お店の画面のダイアログ（0111）
    if (e.is("dialogs_limit")) throw new ApiError("conflict", "dialogs_limit: a shop can have up to 50 dialogs", 409);
    if (/invalid_dialog:/.test(e.dbMessage)) throw new ApiError("invalid", e.dbMessage.replace(/^.*?(invalid_dialog:[a-z_:.0-9]+).*$/s, "$1") + " (see docs/dialogs.md for the fields)", 400);
    if (/null value in column "(name|title)" of relation "dialogs"/.test(e.dbMessage)) throw new ApiError("invalid", "invalid_dialog:required: name and title are required", 400);
    if (/violates check constraint "dialogs_|invalid input syntax for type (integer|boolean|uuid|timestamp)/.test(e.dbMessage)) throw new ApiError("invalid", "invalid_dialog: a field has the wrong type or is out of range (see docs/dialogs.md)", 400);
    if (e.is("invalid_tags")) throw new ApiError("invalid", "invalid_tags: up to 20 tags of 1 to 40 characters, no commas or control characters; send either tags (replace) or add_tags / remove_tags", 400);
    if (e.is("orders_note_len")) throw new ApiError("invalid", "invalid_note: up to 2000 characters", 400);
    if (e.is("idempotency_key_reused")) throw new ApiError("conflict", "idempotency_key_reused: this Idempotency-Key was already used for another member", 409);
    if (e.is("invalid_cursor")) throw new ApiError("invalid", "invalid_cursor: pass after together with updated_since", 400);
    if (e.is("app_data_keys_full")) throw new ApiError("conflict", "app_data_keys_full: a plugin can keep up to 20 custom.v1 keys per product; delete some first", 409);
    if (e.is("app_handle_required")) throw new ApiError("conflict", "app_handle_required: give this plugin (hook endpoint) an app name in the admin screen first", 409);
    // ひな形の割り当て（0119）
    if (/invalid_page_layouts/.test(e.dbMessage)) throw new ApiError("invalid", e.dbMessage.replace(/^.*?(invalid_page_layouts(:[a-z_]+)?).*$/s, "$1") + ": pages by URL name (or id), blogs by URL name, categories by slug; keys home, product, collection, legal, articles, blogs, product_categories, collection_categories, legal_pages (see docs/ai-access.md §9)", 400);
    // 記事の項目（0117・0118）: どの項目かを返す
    if (/article_fields?_invalid/.test(e.dbMessage)) {
      const key = /article_fields?_invalid:([a-z][a-z0-9_]*)/.exec(e.dbMessage)?.[1];
      if (/article_fields_invalid/.test(e.dbMessage)) throw new ApiError("invalid", `article_fields_invalid${key ? `:${key}` : ""}: up to 20 { key, label, type: text | number | select | store | product | article | image | date | datetime, options (select), blog (article: a blog of this shop), multiple (product / article) } (see docs/blog.md)`, 400);
      throw new ApiError("invalid", `article_field_invalid${key ? `:${key}` : ""}: the value does not fit the blog's field (a select option, a number, a store this shop uses, or URL names of products / articles that exist)`, 400);
    }
    // 洗濯表示（0127）
    if (e.is("invalid_care")) throw new ApiError("invalid", "invalid_care: send { symbols: [JIS L 0001:2024 symbol numbers, one per group (first digit), up to 7], notes: [up to 8 strings of 1-40 characters] } or null (see docs/care-labels.md)", 400);
    if (e.is("invalid_care_target")) throw new ApiError("invalid", "invalid_care_target: product or category", 400);
    // 実店舗（0126）
    if (e.is("invalid_store_values")) throw new ApiError("invalid", "invalid_store_values: a store takes only fields and external_ref (name, address, hours… are changed in the admin screen)", 400);
    if (/store_field_invalid/.test(e.dbMessage)) throw new ApiError("invalid", `${e.dbMessage.replace(/^.*?(store_field_invalid(:[a-z0-9_]+)?).*$/s, "$1")}: the key must be one of the organization's store fields and the value must fit its type`, 400);
    if (e.is("invalid_external_ref")) throw new ApiError("invalid", "invalid_external_ref: letters, digits and . _ : - (up to 64), or null", 400);
    if (e.is("invalid_values_unknown_key")) throw new ApiError("invalid", "invalid_values_unknown_key: a blog takes title, description, nav, sort_order, seo_title, seo_description, template_suffix, article_order, article_from_today, article_until, feed and article_fields", 400);
    // 0125: 並び順・今日以降だけ・いつまで出すか（field:<キー> と article_until は日付・日時の項目だけ）
    if (/invalid_article_(order|until)/.test(e.dbMessage)) throw new ApiError("invalid", `${/invalid_article_until/.test(e.dbMessage) ? "invalid_article_until" : "invalid_article_order"}: new | title | manual | field:<key of a date or datetime field>; article_until is the key of a date or datetime field or null`, 400);
    if (/^(invalid_(article_order|article_from_today|article_until|feed|fields))/.test(e.dbMessage)) throw new ApiError("invalid", e.dbMessage.replace(/^(invalid_[a-z_]+).*$/s, "$1"), 400);
    if (e.is("handle_taken")) throw new ApiError("conflict", "handle_taken: another page (or article in this blog) outside the trash already uses this handle", 409);
    if (e.is("pii_scope_required")) throw new ApiError("unauthorized", "attachments need the orders:pii scope as well as inquiries:read", 401);
    if (e.is("too_many_attachments")) throw new ApiError("invalid", "invalid_attachment: up to 3 files per reply and 20 per inquiry", 400);
    if (e.is("invalid_attachment")) throw new ApiError("invalid", "invalid_attachment", 400);
    if (e.is("inquiry_masked")) throw new ApiError("conflict", "inquiry_masked: the contact details and messages of this inquiry were erased", 409);
    if (e.is("invalid_body")) throw new ApiError("invalid", "invalid_body: body must be 1 to 5000 characters", 400);
    if (e.is("invalid_assignee")) throw new ApiError("invalid", "invalid_assignee: the assignee must be a user_id from inquiry_assignees (someone with the Inquiries permission for this shop), or null / \"none\"", 400);
    if (e.is("coupon_in_use")) throw new ApiError("conflict", "coupon_in_use: a coupon that has been used cannot be deleted; set active to false instead", 409);
    if (e.is("usage_limit_below_used")) throw new ApiError("conflict", "usage_limit_below_used: usage_limit cannot be lower than the uses so far", 409);
    if (e.is("email_taken")) throw new ApiError("conflict", "email_taken: a member with this email address already exists", 409);
    // 顧客マスタの外部連携（0047）と実店舗の外部コード（0126）。DB の名前が同じなので文言は両方を言う
    if (e.is("external_ref_taken")) throw new ApiError("conflict", "external_ref_taken: another member already has this external_ref (provider + id), or another store of the organization uses this external code", 409);
    if (e.is("consent_requires_person")) throw new ApiError("invalid", "consent_requires_person: marketing_consent and line_marketing_consent can only be set to true by the customer (checkout / account page); the API may only withdraw them (false)", 400);
    if (e.is("invalid_line_marketing_consent")) throw new ApiError("invalid", "invalid_line_marketing_consent: send false to withdraw", 400);
    if (e.is("invalid_storage_key") || e.is("invalid_thumb_key") || e.is("invalid_dimensions") || e.is("invalid_variants") || e.is("invalid_thumb_width")) throw new ApiError("invalid", e.dbMessage.replace(/^(invalid_[a-z_]+).*$/s, "$1"), 400);
    if (e.is("image_ids_mismatch")) throw new ApiError("invalid", "image_ids_mismatch: send every image id of the product exactly once, in the new order (GET /products/{id} lists them)", 400);
    if (e.is("email_change_not_allowed")) throw new ApiError("invalid", "email_change_not_allowed: email addresses can only be changed from the admin screen", 400);
    if (/invalid_transition|hold_until_required|not_restockable/.test(e.dbMessage)) throw new ApiError("conflict", e.dbMessage.replace(/^.*?(invalid_transition|hold_until_required|not_restockable).*$/s, "$1"), 409);
    if (e.is("invalid_option_axes")) throw new ApiError("invalid", "invalid_option_axes: an array of up to 3 { key, values? } (keys up to 40 characters, no duplicates; values up to 100 strings of 60 characters), [] for SKU code only, or null to leave it unset", 400);
    if (e.is("option_axes_mismatch")) throw new ApiError("invalid", "option_axes_mismatch: SKU options must have exactly the keys of the product's option_axes, with non-empty values", 400);
    if (e.is("option_combination_exists")) throw new ApiError("conflict", "option_combination_exists: another SKU of this product has the same options", 409);
    if (e.is("invalid_options")) throw new ApiError("invalid", "invalid_options: an object of up to 5 string values (keys up to 40 characters, values up to 60) taken from the SKU options, or {} for the whole product", 400);
    if (e.is("invalid_extra_categories")) throw new ApiError("invalid", "invalid_extra_categories: an array of up to 20 category slugs", 400);
    if (e.is("category_not_found")) throw new ApiError("invalid", "category_not_found: create it with category_save first", 400);
    if (/category_too_deep|category_cycle/.test(e.dbMessage)) throw new ApiError("invalid", "categories can be at most 3 levels deep and cannot be moved under their own child", 400);
    // テーマ（0072）
    if (e.is("theme_versions_full")) throw new ApiError("conflict", "theme_versions_full: a shop can keep up to 20 theme versions; delete unpublished ones first", 409);
    if (e.is("theme_incomplete")) throw new ApiError("conflict", "theme_incomplete: upload every asset and call /complete before publishing", 409);
    if (e.is("theme_requires_domain")) throw new ApiError("conflict", "theme_requires_domain: Liquid themes are shown only on the shop's own domain; set the shop domain first", 409);
    if (e.is("theme_published")) throw new ApiError("conflict", "theme_published: the published version cannot be deleted; publish another version or unpublish first", 409);
    if (e.is("shop_unpublished")) throw new ApiError("conflict", "shop_unpublished: previews open on the storefront, so the shop must be published", 409);
    // プランの上限（0052）
    const hit = planLimitOf(e);
    if (hit) throw new ApiError("conflict", `plan_limit_exceeded: this Banto's plan allows at most ${hit.limit} ${hit.kind}; delete some or ask the operator to raise the plan`, 409);
    if (/duplicate key/.test(e.dbMessage)) throw new ApiError("conflict", "a record with the same slug or code already exists", 409);
    if (/violates foreign key constraint/.test(e.dbMessage)) throw new ApiError("conflict", "the record is referenced by orders and cannot be deleted", 409);
    if (/violates check constraint "shops_publish_requires_legal"/.test(e.dbMessage)) throw new ApiError("invalid", "legal_notice, privacy_policy and return_policy are required before publishing", 400);
    if (/violates check constraint|invalid_|null value in column|invalid input syntax/.test(e.dbMessage)) {
      // DB の内部名（制約名・列名）は外に出さない。invalid_xxx の印だけ返す
      const m = /(invalid_[a-z_]+)/.exec(e.dbMessage);
      throw new ApiError("invalid", m ? m[1]! : "invalid request", 400);
    }
    throw new ApiError("upstream", "database error", 502);
  }
  throw e;
}

/** 採寸表の段（0095）。両方を渡すのは誤り */
export interface SizeChartLevel {
  product_id?: string | null;
  category_id?: string | null;
}
function sizeChartArgs(level: SizeChartLevel): { p_category_id: string | null; p_product_id: string | null } {
  if (level.product_id && level.category_id) throw new ApiError("invalid", "invalid_size_chart_level: pass product_id or category_id, not both", 400);
  return { p_category_id: level.category_id ? uuidOr404(level.category_id) : null, p_product_id: level.product_id ? uuidOr404(level.product_id) : null };
}

const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
/** id の形が違えば、存在しないのと同じ not_found（DB の型エラーを 400 で返して形の違いを言い分けない） */
/** 版の行から外に返すもの（置き場の鍵・ショップの id は返さない） */
function publicTheme(row: Record<string, unknown>): Record<string, unknown> {
  const { storage_key: _k, shop_id: _s, ...rest } = row;
  return rest;
}

function uuidOr404(v: string): string {
  if (!isUuid(v)) throw new ApiError("not_found", "not found", 404);
  return v;
}

export interface ListQuery {
  query?: string;
  published?: boolean;
  limit?: number;
  offset?: number;
}

export interface OrdersQuery {
  status?: string;
  /** 注文番号、またはメール（orders:contact / orders:pii）・氏名（orders:contact / orders:address / orders:pii）の部分一致（0173） */
  query?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
  /** 会員で絞る（0105） */
  customerId?: string;
  /** 更新順に読む（0105）。続きは前の応答の cursor の updated_since と after */
  updatedSince?: string;
  after?: string;
  /** 印で絞る（0106） */
  tag?: string;
}

/** AI から進められる試着の状態（期限切れは Cron。在庫を戻すのは tryonRequestRestock） */
export const TRYON_API_STATUSES = ["sent", "ready", "purchased", "not_purchased", "cancelled"] as const;
export type TryonApiStatus = (typeof TRYON_API_STATUSES)[number];
export const isTryonApiStatus = (v: unknown): v is TryonApiStatus => typeof v === "string" && (TRYON_API_STATUSES as readonly string[]).includes(v);

/** 写しを作らずに置き場へ渡す（大きなファイルを何度も持たない）。読んだ本文の全体ならそのまま、一部なら切り出す */
const wholeBuffer = (u: Uint8Array): ArrayBuffer => (u.byteOffset === 0 && u.byteLength === u.buffer.byteLength && u.buffer instanceof ArrayBuffer ? u.buffer : u.slice().buffer);

export class ApiService {
  private constructor(
    private readonly db: PrivilegedDb,
    private readonly tokenHash: string,
    private readonly storage: StorageAdapter,
    private readonly fetchImpl: typeof fetch,
    private readonly config: ConfigAdapter,
    /** 外から渡された URL を開く fetch（Node では社内のアドレスに繋がない） */
    private readonly publicFetch: typeof fetch = fetchImpl,
    private readonly inquiryMail: InquiryMailDeps | null = null,
    /** お問い合わせの添付の置き場（公開しない。無ければ添付を受け付けない） */
    private readonly privateStorage: StorageAdapter | null = null,
    private readonly theme: ThemeApiDeps | null = null,
    /** Banto の URL（リクエストから。PUBLIC_BASE_URL が無いときの画像の URL の起点） */
    private readonly publicBase: string | null = null,
  ) {}

  static async forToken(
    rawToken: string,
    deps: { db: PrivilegedDb; storage: StorageAdapter; fetch: typeof fetch; publicFetch?: typeof fetch | undefined; config: ConfigAdapter; inquiryMail?: InquiryMailDeps | null; privateStorage?: StorageAdapter | null | undefined; theme?: ThemeApiDeps | null; publicBase: string },
  ): Promise<ApiService> {
    return new ApiService(deps.db, await hashApiToken(rawToken), deps.storage, deps.fetch, deps.config, deps.publicFetch ?? deps.fetch, deps.inquiryMail ?? null, deps.privateStorage ?? null, deps.theme ?? null, deps.publicBase);
  }

  /** テーマの置き場（公開しない置き場があればそこ。versions.ts の themeStorage） */
  private get themeFiles(): StorageAdapter {
    return themeStorage({ storage: this.storage, privateStorage: this.privateStorage });
  }

  /** 画像の URL の起点（MEDIA_BASE_URL、無ければ <Banto の URL>/media）。外へ渡す URL なのでショップのドメインには切り替えない。
   *  Banto の URL は PUBLIC_BASE_URL、無ければリクエストの URL（routes/common.ts の publicBaseUrl） */
  private mediaBase(): string {
    const pub = this.config.get("PUBLIC_BASE_URL") || this.publicBase;
    return (this.config.get("MEDIA_BASE_URL") || (pub ? `${pub.replace(/\/+$/, "")}/media` : "/media")).replace(/\/+$/, "");
  }

  /** 注文の JSON（api_order_json）の仕上げ: お問い合わせ番号の名前と URL（0172）、明細の画像（0174） */
  private orderOut<T extends Record<string, unknown>>(order: T): T {
    return this.itemsOut(withTrackingInfo(order));
  }

  /** 明細の画像の候補（image_candidates）を image に直す（注文 0174・お店で試着 0175） */
  private itemsOut<T extends Record<string, unknown>>(r: T): T {
    return withOrderItemMedia(r, this.mediaBase());
  }

  private async call<T>(fn: `api_${string}`, args: Record<string, unknown>): Promise<T> {
    try {
      return await this.db.apiRpc<T>(fn, { p_token_hash: this.tokenHash, ...args });
    } catch (e) {
      return mapRpcError(e);
    }
  }

  // ---- shop ----
  shopGet = () => this.call<Record<string, unknown>>("api_shop_get", {});
  shopUpdate = (values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_shop_update", { p_values: values });

  // ---- products ----
  productsList = (q: ListQuery = {}) =>
    this.call<{ items: Record<string, unknown>[]; total: number; limit: number; offset: number }>("api_products_list", {
      p_query: q.query ?? null,
      p_published: q.published ?? null,
      p_limit: q.limit ?? 50,
      p_offset: q.offset ?? 0,
    });
  productGet = (ref: { id?: string; slug?: string }) => this.call<Record<string, unknown>>("api_product_get", { p_product_id: ref.id ?? null, p_slug: ref.slug ?? null });
  productCreate = (values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_product_create", { p_values: values });
  productUpdate = (id: string, values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_product_update", { p_product_id: id, p_values: values });
  /**
   * 項目の定義（0145）。product = 商品の項目（products:read / write）、customer = 会員の項目（customers:read / write）。
   * 読み取りは 0169 から書き込みのスコープでも、会員は customers:links でも（DB の api_field_defs_get）。
   * 読み取りは管理画面と同じ読み手（fieldDefinitions）を通す。書き込みは丸ごと置き換えで、形の検査は DB
   */
  fieldDefsGet = async (kind: "product" | "customer") => {
    const r = await this.call<{ fields: unknown }>("api_field_defs_get", { p_kind: kind });
    return { fields: kind === "product" ? productFields({ product_fields: r.fields }) : customerFields({ customer_fields: r.fields }) };
  };
  fieldDefsSet = async (kind: "product" | "customer", body: unknown) => {
    const fields = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>)["fields"] : body;
    const r = await this.call<{ fields: unknown }>("api_field_defs_set", { p_kind: kind, p_fields: fields ?? null });
    // 応答も読み取りと同じ読み手を通す（PUT と GET で形を揃える）
    return { fields: kind === "product" ? productFields({ product_fields: r.fields }) : customerFields({ customer_fields: r.fields }) };
  };
  /** 会員の条件の一覧（products:read、0144。モジュール audiences が ON のショップだけ） */
  audiencesList = () => this.call<{ items: { id: string; name: string; product_usable: boolean }[] }>("api_audiences_list", {});
  skuCreate = (productId: string, values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_sku_create", { p_product_id: productId, p_values: values });
  skuUpdate = (skuId: string, values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_sku_update", { p_sku_id: skuId, p_values: values });
  categoriesList = () => this.call<Record<string, unknown>[]>("api_categories_list", {});
  categorySave = (values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_category_save", { p_values: values });
  skuDelete = (skuId: string) => this.call<Record<string, unknown>>("api_sku_delete", { p_sku_id: skuId });

  /** 画像を URL から取り込む。http(s) のみ、プライベートアドレス不可、5MB まで、画像の Content-Type のみ */
  async imageAddFromUrl(productId: string, url: string, options?: Record<string, unknown>): Promise<Record<string, unknown>> {
    // URL の形を先に確かめる（不正な URL で所有確認の RPC を呼ばない）
    try {
      const u = new URL(url);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new ImageFetchError("image_url must be http(s)");
    } catch (e) {
      throw new ApiError("invalid", e instanceof ImageFetchError ? e.message : "image_url must be an absolute http(s) URL", 400);
    }
    const optionsArg = this.imageOptionsArg(options);
    // 外に取りに行く前・置き場に書く前に、書き込みのスコープを確かめる（imageUpload と同じ）
    if (!(await this.call<boolean>("api_has_scope", { p_scope: "products:write" }))) throw new ApiError("unauthorized", "invalid, expired or insufficiently scoped token", 401);
    // 所有確認を先に（取得前に他ショップの product_id を弾く）
    await this.productGet({ id: productId });
    let image: Awaited<ReturnType<typeof fetchImage>>;
    try {
      image = await fetchImage(url, this.publicFetch);
    } catch (e) {
      if (e instanceof ImageFetchError) throw new ApiError("invalid", e.message, 400);
      throw e;
    }
    const { body: buf, contentType, ext } = image;

    // storage_key の shop_id は SQL 側で検証されるので、ここでは RPC から shop_id を得るために product を使う
    const shop = await this.shopGetIdOnly();
    const key = productImageKey(shop, productId, ext);
    await this.storage.put(key, buf, contentType);
    try {
      return await this.call<Record<string, unknown>>("api_image_add", { p_product_id: productId, p_storage_key: key, p_sort_order: null, ...optionsArg });
    } catch (e) {
      await this.storage.delete(key).catch(() => undefined);
      throw e;
    }
  }

  /** スコープを確かめてからトークンのショップ id を返す（RPC を介さない処理の入口。GET /relay-check） */
  async tokenShopFor(scope: string): Promise<string> {
    if (!(await this.call<boolean>("api_has_scope", { p_scope: scope }))) throw new ApiError("unauthorized", "invalid, expired or insufficiently scoped token", 401);
    return (await this.call<{ shop_id: string }>("api_token_shop", {})).shop_id;
  }

  /** shop:read が無いトークンでも画像追加はできるべきなので、products:read 相当の情報から shop_id を得る */
  private async shopGetIdOnly(): Promise<string> {
    const r = await this.call<{ shop_id: string }>("api_token_shop", {});
    return r.shop_id;
  }

  /** 入金を記録する（未入金の注文、0156。orders:write）。order.paid を出すのは DB */
  async orderPaymentRecord(id: string): Promise<Record<string, unknown>> {
    return this.orderOut(await this.call<Record<string, unknown>>("api_order_payment_record", { p_order_id: id }));
  }

  /** キャンセル: 決済事業者で返金してから cancel_order。返金に失敗したら注文は変えない */
  async orderCancel(id: string, reason?: "refused"): Promise<Record<string, unknown>> {
    const info = await this.call<{ status: string; payment_provider: string | null; payment_ref: string | null; payment_status?: string }>("api_order_payment_info", { p_order_id: id });
    if (info.status === "cancelled" || info.status === "refunded") return this.orderGet(id);
    // 未入金の注文（0156）は返金せずに取り消す（受付のあいだと、発送の後の受け取り拒否）
    if (info.payment_status === "unpaid") {
      if (!cancellable({ status: info.status, payment_status: "unpaid" })) throw new ApiError("invalid", `order is ${info.status} and cannot be cancelled`, 400);
      return this.orderOut(await this.call<Record<string, unknown>>("api_order_cancel", { p_order_id: id, p_refunded: false, ...(reason ? { p_reason: reason } : {}) }));
    }
    if (reason) throw new ApiError("invalid", "reason refused is only for unpaid orders that were shipped", 400);
    if (info.status !== "paid") throw new ApiError("invalid", `order is ${info.status} and cannot be cancelled`, 400);
    const shop = await this.call<{ shop_id: string; stripe_account_id?: string | null }>("api_token_shop", {});
    // 0090: 決済した口座で返金する（列は 0090 から）
    const payment_account = await this.db.orderPaymentAccount(id, shop.shop_id);
    let refunded = false;
    try {
      refunded = await refundPayment({ ...info, payment_account }, { config: this.config, fetch: this.fetchImpl, stripeAccountId: shop.stripe_account_id ?? null, idempotencyKey: `cancel-${id}` });
    } catch (e) {
      throw new ApiError("upstream", `refund failed: ${e instanceof CancelError || e instanceof Error ? e.message : String(e)}`, 502);
    }
    return this.orderOut(await this.call<Record<string, unknown>>("api_order_cancel", { p_order_id: id, p_refunded: refunded }));
  }

  /**
   * ファイルで送られた画像（とサムネイル）を置いて商品に登録する（0037）。縮小はしない（長辺 1600px 程度に縮小済みのものを送る）。
   * 種類は中身の先頭のバイトで決め、申告の Content-Type は信じない。SVG は受けない。寸法は見出しから読む（AVIF は読まない）。
   */
  async imageUpload(productId: string, image: Uint8Array, thumbnail: Uint8Array | null, options?: Record<string, unknown>): Promise<Record<string, unknown>> {
    uuidOr404(productId);
    const main = sniffImage(image.subarray(0, 256));
    if (!main) throw new ApiError("invalid", "image must be JPEG, PNG, WebP, GIF or AVIF", 400);
    if (image.byteLength > MAX_IMAGE_BYTES) throw new ApiError("invalid", "image is larger than 5MB", 400);
    const thumb = thumbnail ? sniffImage(thumbnail.subarray(0, 256)) : null;
    if (thumbnail && !thumb) throw new ApiError("invalid", "thumbnail must be JPEG, PNG, WebP, GIF or AVIF", 400);
    if (thumbnail && thumbnail.byteLength > MAX_THUMB_BYTES) throw new ApiError("invalid", "thumbnail is larger than 1MB", 400);
    // ストレージに書く前に、書き込みのスコープを確かめる（他のショップの商品は api_image_add_file が not_found にして、置いたものを消す）
    if (!(await this.call<boolean>("api_has_scope", { p_scope: "products:write" }))) throw new ApiError("unauthorized", "invalid, expired or insufficiently scoped token", 401);
    const optionsArg = this.imageOptionsArg(options);
    const shop = await this.shopGetIdOnly();
    const key = productImageKey(shop, productId, main.ext);
    const tkey = thumbnail && thumb ? thumbKey(key, thumb.ext) : null;
    const size = imageSize(image, main.contentType);
    const copy = (b: Uint8Array) => b.slice().buffer;
    await this.storage.put(key, copy(image), main.contentType);
    try {
      if (tkey && thumbnail && thumb) await this.storage.put(tkey, copy(thumbnail), thumb.contentType);
      return await this.call<Record<string, unknown>>("api_image_add_file", { p_product_id: productId, p_storage_key: key, p_thumb_key: tkey, p_width: size?.width ?? null, p_height: size?.height ?? null, ...optionsArg });
    } catch (e) {
      await Promise.all([key, tkey].filter((k): k is string => !!k).map((k) => this.storage.delete(k).catch(() => undefined)));
      throw e;
    }
  }

  /**
   * 画像のファイルだけを差し替える（0077）。行・並び順・SKU への結び付けはそのまま。WebP にする外部プラグインなどが使う。
   * 検査は imageUpload と同じ。新しいファイルを置いてから行を差し替え、前のファイルを消す（差し替えに失敗したら新しいほうを消す）
   */
  async imageReplaceFile(imageId: string, image: Uint8Array, thumbnail: Uint8Array | null, variantForm?: Record<string, unknown>): Promise<Record<string, unknown>> {
    uuidOr404(imageId);
    // 中間の段（variant_<横幅>）とサムネイルの横幅（0092。外部の変換プラグインが本画像と一緒に差し替える）
    const withVariants = variantForm !== undefined && Object.keys(variantForm).some((k) => k.startsWith("variant_"));
    const main = sniffImage(image.subarray(0, 256));
    if (!main) throw new ApiError("invalid", "image must be JPEG, PNG, WebP, GIF or AVIF", 400);
    if (image.byteLength > MAX_IMAGE_BYTES) throw new ApiError("invalid", "image is larger than 5MB", 400);
    const thumb = thumbnail ? sniffImage(thumbnail.subarray(0, 256)) : null;
    if (thumbnail && !thumb) throw new ApiError("invalid", "thumbnail must be JPEG, PNG, WebP, GIF or AVIF", 400);
    if (thumbnail && thumbnail.byteLength > MAX_THUMB_BYTES) throw new ApiError("invalid", "thumbnail is larger than 1MB", 400);
    // 置く場所（その画像の商品の下）を決める。スコープとショップもここで確かめる（ストレージに書く前に）
    const target = await this.call<{ shop_id: string; product_id: string }>("api_image_target", { p_image_id: imageId });
    const key = productImageKey(target.shop_id, target.product_id, main.ext);
    const tkey = thumbnail && thumb ? thumbKey(key, thumb.ext) : null;
    const size = imageSize(image, main.contentType);
    const variants = withVariants ? await readVariantFiles(variantForm!, size?.width ?? 0) : [];
    if (variants === null) throw new ApiError("invalid", "variant_<width> must be WebP, one of 800 / 1600 / 2048 / 2560, narrower than the image, at most that wide and 4096px high", 400);
    const vkeys = variants.map((v) => variantKey(key, v.size));
    const thumbWidth = thumbnail && thumb ? thumbWidthOf(thumbnail, thumb.contentType) : null;
    const copy = (b: Uint8Array) => b.slice().buffer;
    await this.storage.put(key, copy(image), main.contentType);
    let r: { image_id: string; previous: { storage_key: string; thumb_key: string | null }; product: Record<string, unknown> };
    try {
      if (tkey && thumbnail && thumb) await this.storage.put(tkey, copy(thumbnail), thumb.contentType);
      await Promise.all(variants.map((v, i) => this.storage.put(vkeys[i]!, copy(v.bytes), "image/webp")));
      r = await this.call("api_image_replace_file", {
        p_image_id: imageId, p_storage_key: key, p_thumb_key: tkey, p_width: size?.width ?? null, p_height: size?.height ?? null,
        p_variants: variants.map((v) => v.size),
        p_thumb_width: thumbWidth,
      });
    } catch (e) {
      await Promise.all([key, tkey, ...vkeys].filter((k): k is string => !!k).map((k) => this.storage.delete(k).catch(() => undefined)));
      throw e;
    }
    // 中間の段（0091）は行から分からないので、あり得る段をすべて消す（無いキーの削除は何もしない）
    await Promise.all(withVariantKeys(r.previous.storage_key, r.previous.thumb_key).map((k) => this.storage.delete(k).catch(() => undefined)));
    return { image_id: r.image_id, product: r.product };
  }

  /**
   * 採寸表（同梱モジュール size_charts、0095）。段は商品（product_id）・カテゴリー（category_id）・どちらも無ければショップ全体。
   * own はその段に置いたもの、effective は上の段を含めて決めた表示される表。表示はモジュールが ON のショップだけ
   */
  async sizeChartGet(level: SizeChartLevel): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("api_size_chart_get", sizeChartArgs(level));
  }
  /** 1 つの段を置き換える（products:write）。columns・rows・note を null にするとその段では決めない（上の段を使う）。図は管理画面だけ */
  async sizeChartSet(level: SizeChartLevel, data: unknown): Promise<Record<string, unknown>> {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new ApiError("invalid", "invalid_size_chart: send an object { hidden?, axis?, columns?, rows?, note? }", 400);
    return this.call<Record<string, unknown>>("api_size_chart_set", { ...sizeChartArgs(level), p_data: data });
  }

  /** 商品画像の大きさの設定（0092、products:read）。外部の変換プラグインが作る段を決めるのに使う */
  async imageSettings(): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("api_image_settings", {});
  }

  async imageDelete(imageId: string): Promise<void> {
    const keys = await this.call<{ storage_key: string; thumb_key: string | null }>("api_image_delete", { p_image_id: imageId });
    await Promise.all(withVariantKeys(keys.storage_key, keys.thumb_key).map((k) => this.storage.delete(k).catch(() => undefined)));
  }

  /**
   * 登録と同時に SKU に結ぶときの引数（0063）。空なら引数を渡さない。
   * 形の検査は SQL（banto_image_options_ok）
   */
  private imageOptionsArg(options: Record<string, unknown> | undefined): { p_options?: Record<string, unknown> } {
    if (!options || Object.keys(options).length === 0) return {};
    return { p_options: options };
  }

  /** 商品の SKU を分ける軸を決める（0065。[] で品番だけ、null で決めない）。返すのは商品 */
  async productSetOptionAxes(productId: string, axes: unknown): Promise<Record<string, unknown>> {
    uuidOr404(productId);
    return this.call<Record<string, unknown>>("api_product_set_option_axes", { p_product_id: productId, p_axes: axes });
  }

  /** 商品の画像の並び順を決める（0078）。その商品の画像の id をすべて、並べたい順に。1 枚目がメインの画像 */
  async imagesReorder(productId: string, imageIds: unknown): Promise<Record<string, unknown>> {
    uuidOr404(productId);
    if (!Array.isArray(imageIds) || imageIds.length > 200 || imageIds.some((v) => typeof v !== "string" || !isUuid(v))) {
      throw new ApiError("invalid", "image_ids must be an array of the product's image ids", 400);
    }
    return this.call<Record<string, unknown>>("api_images_reorder", { p_product_id: productId, p_image_ids: imageIds });
  }

  async imageSetOptions(imageId: string, options: Record<string, unknown>): Promise<Record<string, unknown>> {
    uuidOr404(imageId);
    return this.call<Record<string, unknown>>("api_image_set_options", { p_image_id: imageId, p_options: options });
  }

  // ---- orders ----
  ordersList = async (q: OrdersQuery = {}) => {
    const extra: Record<string, unknown> = {};
    if (q.customerId !== undefined || q.updatedSince !== undefined || q.after !== undefined) {
      if (q.after !== undefined && q.updatedSince === undefined) throw new ApiError("invalid", "invalid_cursor: pass after together with updated_since (both from the previous response's cursor)", 400);
      if (q.updatedSince !== undefined && Number.isNaN(Date.parse(q.updatedSince))) throw new ApiError("invalid", "updated_since must be an ISO 8601 date-time", 400);
      extra["p_customer_id"] = q.customerId !== undefined ? uuidOr404(q.customerId) : null;
      extra["p_updated_since"] = q.updatedSince ?? null;
      extra["p_after"] = q.after !== undefined ? uuidOr404(q.after) : null;
    }
    if (q.tag !== undefined) {
      extra["p_tag"] = q.tag.slice(0, 40);
    }
    const r = await this.call<{ items: Record<string, unknown>[]; total: number; limit: number; offset: number; pii: boolean; cursor?: { updated_since: string; after: string } | null; has_more?: boolean }>("api_orders_list", {
      p_status: q.status ?? null,
      p_from: q.from ?? null,
      p_to: q.to ?? null,
      p_limit: q.limit ?? 50,
      p_offset: q.offset ?? 0,
      p_query: q.query ?? null,
      ...extra,
    });
    return { ...r, items: (r.items ?? []).map((o) => this.orderOut(o)) };
  };

  // ---- お店の画面のダイアログ（0111。dialogs:write、モジュール dialogs が ON のショップだけ。連携に結んだトークンは自分の連携のものだけ）----
  dialogsList = async () => {
    return { items: await this.call<Record<string, unknown>[]>("api_dialogs_list", {}) };
  };
  dialogCreate = async (values: Record<string, unknown>) => {
    return this.call<Record<string, unknown>>("api_dialog_create", { p_values: values });
  };
  dialogUpdate = async (id: string, values: Record<string, unknown>) => {
    return this.call<Record<string, unknown>>("api_dialog_update", { p_id: uuidOr404(id), p_values: values });
  };
  dialogDelete = async (id: string) => {
    await this.call<boolean>("api_dialog_delete", { p_id: uuidOr404(id) });
    return { deleted: true };
  };

  // ---- 会員へのお知らせ（0155。member_news:write、モジュール member_news が ON のショップだけ。連携に結んだトークンは自分の連携のものだけ）----
  memberNewsList = async (customerId?: string) => {
    return this.call<Record<string, unknown>>("api_member_news_list", { p_customer_id: customerId ? uuidOr404(customerId) : null });
  };
  memberNewsCreate = async (values: Record<string, unknown>) => {
    return this.call<Record<string, unknown>>("api_member_news_create", { p_values: values });
  };
  memberNewsDelete = async (id: string) => {
    return this.call<Record<string, unknown>>("api_member_news_delete", { p_id: uuidOr404(id) });
  };

  // ---- 注文の印とメモ（0106。orders:write、メモは orders:pii も）----
  /** body: { tags?: string[]（置き換え）, add_tags?: string[], remove_tags?: string[], note?: string | null } */
  orderAnnotate = async (orderId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    for (const k of Object.keys(body)) if (!["tags", "add_tags", "remove_tags", "note"].includes(k)) throw new ApiError("invalid", `unknown field: ${k} (tags, add_tags, remove_tags, note)`, 400);
    const list = (k: string): string[] | null => {
      const v = body[k];
      if (v === undefined || v === null) return null;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new ApiError("invalid", `${k} must be an array of strings`, 400);
      return v as string[];
    };
    const note = body["note"];
    if (note !== undefined && note !== null && typeof note !== "string") throw new ApiError("invalid", "note must be a string or null", 400);
    return this.orderOut(await this.call<Record<string, unknown>>("api_order_annotate", {
      p_order_id: uuidOr404(orderId),
      p_add: list("add_tags"),
      p_remove: list("remove_tags"),
      p_tags: list("tags"),
      p_note: typeof note === "string" ? note : null,
      p_note_set: note !== undefined,
    }));
  };

  // ---- LINE で送る口（line:send、0105。docs/line.md §4）。LINE の利用者 ID は応答に載せない ----
  lineMessageSend = async (customerId: string, input: Record<string, unknown>, idempotencyKey: string | undefined): Promise<{ id?: string; status: LineSendStatus; limit?: number; count?: number }> => {
    if (!idempotencyKey || !IDEMPOTENCY_KEY_RE.test(idempotencyKey)) throw new ApiError("invalid", "Idempotency-Key header is required: 8 to 64 letters, digits, '-' or '_' (reuse the same key to retry the same message)", 400);
    let messages;
    try {
      messages = lineMessagesFrom(input);
    } catch (e) {
      if (e instanceof LineInputError) throw new ApiError("invalid", e.message, 400);
      throw e;
    }
    const b = await this.call<{ id?: string; status: string; done: boolean; shop_id?: string; line_user_id?: string; retry_key?: string; limit?: number; count?: number }>("api_line_message_begin", {
      p_customer_id: uuidOr404(customerId),
      p_key: idempotencyKey,
    });
    if (b.done || !b.id || !b.shop_id || !b.line_user_id || !b.retry_key) {
      const status = b.status as LineSendStatus;
      return status === "quota" ? { status, ...(b.limit !== undefined ? { limit: b.limit } : {}), ...(b.count !== undefined ? { count: b.count } : {}) } : { ...(b.id ? { id: b.id } : {}), status };
    }
    let token: string | null = null;
    try {
      token = await lineTokenFor({ db: this.db, secret: this.theme?.secret ?? null, config: this.config }, b.shop_id);
    } catch {
      token = null;
    }
    if (!token) {
      await this.call("api_line_message_finish", { p_id: b.id, p_status: "failed" });
      throw new ApiError("conflict", "line_not_configured: set the shop's LINE Official Account channel access token in the admin screen first", 409);
    }
    const result = await pushLine(this.fetchImpl, token, b.line_user_id, b.retry_key, messages);
    await this.call("api_line_message_finish", { p_id: b.id, p_status: result });
    if (result === "failed") throw new ApiError("upstream", "line_upstream: LINE did not accept the message; retry later with the same Idempotency-Key", 502);
    return { id: b.id, status: result };
  };
  lineUsage = async () => {
    return this.call<{ month: string; count: number; limit: number }>("api_line_usage", {});
  };
  orderGet = async (id: string) => this.orderOut(await this.call<Record<string, unknown>>("api_order_get", { p_order_id: id }));

  /**
   * お支払いのお願いの中身（0182、orders:read）。KOMOJU の未払いの予約 1 件（hooks checkout.payment_pending の reservation_id）。
   * 宛先・お名前とお支払いに進むリンク（payment_link、同梱プラグインと同じ券）は orders:contact / orders:pii のときだけ。
   * 確定・取りやめ・期限切れは 404
   */
  reservationPaymentReminder = async (id: string) => {
    if (!isUuid(id)) throw new ApiError("not_found", "reservation not found", 404);
    const r = await this.call<Record<string, unknown> & { reservation_id: string; shop_id: string; expires_at: string; shop: { slug: string; domain: string | null } }>("api_reservation_payment_reminder", { p_reservation_id: id });
    const { shop, shop_id, ...rest } = r;
    const contact = "email" in r;
    const pub = this.config.get("PUBLIC_BASE_URL") || this.publicBase;
    const secret = this.theme?.secret ?? null;
    const link = contact && secret && (pub || shop.domain) ? paymentLinkUrl(shopHome(pub ?? "", shop), await sealResumeToken(secret, shop_id, r.reservation_id, r.expires_at)) : null;
    return { ...rest, pay_until: payUntilLabel(r.expires_at), ...(contact ? { payment_link: link } : {}) };
  };
  orderUpdateStatus = (id: string, status: "shipped" | "cancelled", reason?: "refused") =>
    status === "cancelled" ? this.orderCancel(id, reason) : this.call<Record<string, unknown>>("api_order_update_status", { p_order_id: id, p_status: status }).then((o) => this.orderOut(o));

  // ---- お店で試着（0026。注文に準じて orders:read / orders:write、名前・メール・電話は orders:contact、名前だけ orders:address、自由記入は orders:pii）----
  tryonRequestsList = (q: { status?: string; storeId?: string; limit?: number; offset?: number } = {}) =>
    this.call<{ items: Record<string, unknown>[]; total: number; limit: number; offset: number; pii: boolean }>("api_tryon_requests_list", {
      p_status: q.status ?? null,
      p_store_id: q.storeId ?? null,
      p_limit: q.limit ?? 50,
      p_offset: q.offset ?? 0,
    });
  // 1 件の申し込みの応答は明細の画像の候補を image に直す（0175、注文と同じ withOrderItemMedia）
  tryonRequestGet = (number: number) => this.call<Record<string, unknown>>("api_tryon_request_get", { p_number: number }).then((r) => this.itemsOut(r));
  tryonRequestUpdate = (number: number, status: TryonApiStatus, holdUntil?: string) =>
    this.call<Record<string, unknown>>("api_tryon_request_update", { p_number: number, p_status: status, p_hold_until: holdUntil ?? null }).then((r) => this.itemsOut(r));
  /** 終わった申し込み（購入なし・期限切れ・取り消し）の在庫を EC に戻す。2 回目は何もしない */
  tryonRequestRestock = (number: number) => this.call<Record<string, unknown>>("api_tryon_request_restock", { p_number: number }).then((r) => this.itemsOut(r));
  /** 洗濯表示（0127、products:write）。商品・カテゴリーを id か URL の名前で。null で外す（商品ならカテゴリーのものを使う） */
  careSet = async (target: "product" | "category", ref: string, care: unknown) => {
    if (!/^[A-Za-z0-9._-]{1,200}$/.test(ref)) throw new ApiError("not_found", "not_found", 404);
    if (care !== null && (typeof care !== "object" || Array.isArray(care))) throw new ApiError("invalid", "invalid_care: send an object { symbols, notes } or null", 400);
    // 記号も付記も無いもの（{} や空の配列）は外すのと同じ（null = 上の段を使う）。「何も無い」を段に残さない
    const o = (care ?? {}) as Record<string, unknown>;
    const empty = (k: string) => o[k] === undefined || o[k] === null || (Array.isArray(o[k]) && (o[k] as unknown[]).length === 0);
    const value = care === null || (empty("symbols") && empty("notes") && Object.keys(o).every((k) => k === "symbols" || k === "notes")) ? null : care;
    return this.call<Record<string, unknown>>("api_care_set", { p_target: target, p_ref: ref, p_care: value });
  };
  storesList = () => this.call<Record<string, unknown>[]>("api_stores_list", {});
  /** 実店舗の独自項目の値と外部コード（0126、stores:write）。店舗は id か ext:<外部コード> */
  storeUpdate = async (ref: string, values: Record<string, unknown>) => {
    // id（uuid）か ext:<外部コード>。外部コードは大文字・小文字を区別する
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ref);
    if (!uuid && !/^ext:[A-Za-z0-9._:-]{1,64}$/.test(ref)) throw new ApiError("not_found", "not_found", 404);
    return this.call<Record<string, unknown>>("api_store_update", { p_store: uuid ? ref.toLowerCase() : ref, p_values: values });
  };

  // ---- お問い合わせ（0061。inquiries:read / inquiries:write、モジュール inquiries が ON のショップだけ）----
  /** assignee: "none"（未割り当て）か担当者の user_id */
  inquiriesList = async (q: { status?: string; limit?: number; offset?: number; assignee?: string } = {}) => {
    return this.call<{ items: Record<string, unknown>[]; total: number; limit: number; offset: number; pii: boolean }>("api_inquiries_list", {
      p_status: q.status ?? null,
      p_limit: q.limit ?? 50,
      p_offset: q.offset ?? 0,
      ...(q.assignee !== undefined ? { p_assignee: q.assignee } : {}),
    });
  };
  /** 担当者にできる人（そのショップの「お問い合わせ」の項目を持つ運営側の人。user_id と運営者のメールアドレス） */
  inquiryAssignees = async () => {
    return this.call<{ user_id: string; label: string }[]>("api_inquiry_assignees", {});
  };
  /** 担当者を決める・外す（userId = null で外す）。担当になった人にはリンクだけのメール（宛先は AI に返さない） */
  inquiryAssign = async (number: number, userId: string | null): Promise<Record<string, unknown>> => {
    if (userId !== null && !isUuid(userId)) throw new ApiError("invalid", "invalid_assignee: user_id must be a user_id from inquiry_assignees, or null to unassign", 400);
    const r = await this.call<{ inquiry: Record<string, unknown>; mail: { inquiry_id: string; number: number; send: boolean; to: string | null; mail_from: string | null; shop: InquiryMailShop } }>("api_inquiry_assign", { p_number: number, p_user: userId });
    const deps = this.inquiryMail;
    const sent = deps && r.mail.to ? await sendAssignNotice({ mailer: deps.mailer, adminBase: deps.publicBase }, r.mail.shop, r.mail) : false;
    return { ...r.inquiry, mail_sent: sent };
  };
  inquiryGet = (number: number) => this.call<Record<string, unknown>>("api_inquiry_get", { p_number: number });
  /**
   * 返事を書く。お客様にはリンクだけのメール（本文は載せない）。リンクの行き先は管理画面の返事と同じ
   * （連携サイトの画面が今の許可リストにあればそこ、無ければ Banto の画面）。宛先は AI に返さない
   */
  inquiryReply = async (number: number, body: string, files: File[] = []): Promise<Record<string, unknown>> => {
    const deps = this.inquiryMail;
    if (!deps) throw new ApiError("upstream", "not configured (SESSION_SECRET)", 503);
    const token = randomToken(32);
    const args: Record<string, unknown> = { p_number: number, p_body: body, p_link_hash: await inquiryLinkHash(deps.secret, token) };
    // 添付（0064）: 先に公開しない置き場へ置き、返事の関数に鍵を渡す（数・種類・大きさは DB も確かめる）。断られたら置いた実体を消す
    let stored: string[] = [];
    if (files.length > 0) {
      const storage = this.attachmentStorage();
      // 置き場に書く前に、返事の書き込みのスコープを確かめる（スコープの無いトークンに置かせない）
      if (!(await this.call<boolean>("api_has_scope", { p_scope: "inquiries:write" }))) throw new ApiError("unauthorized", "invalid, expired or insufficiently scoped token", 401);
      const shopId = (await this.call<{ shop_id: string }>("api_token_shop", {})).shop_id;
      const r = await storeAttachments(storage, shopId, files);
      if (!r.ok) {
        const message = r.error === "too_many" ? "up to 3 files per reply" : r.error === "too_large" ? "each file must be 5MB or smaller" : "files must be JPEG, PNG, WebP or PDF";
        throw new ApiError("invalid", `invalid_attachment: ${message}`, 400);
      }
      stored = r.stored.map((f) => f.key);
      args["p_attachments"] = r.stored;
    }
    let r: { inquiry: Record<string, unknown>; mail: { send: boolean; to: string | null; mail_from: string | null; return_to: string | null; shop: InquiryMailShop } };
    try {
      r = await this.call("api_inquiry_reply", args);
    } catch (e) {
      if (stored.length > 0) await removeAttachments(this.privateStorage!, stored);
      throw e;
    }
    const shop = r.mail.shop;
    const target = r.mail.return_to ? safeReturnUrl(r.mail.return_to, returnOrigins(shop.settings), "") : "";
    const link = target ? withQueryParam(target, "banto_inquiry", token) : `${shopHome(deps.publicBase, shop)}/inquiries/open?t=${token}`;
    const sent = await sendReplyNotice({ mailer: deps.mailer }, shop, { ...r.mail, number }, link);
    return { ...r.inquiry, mail_sent: sent };
  };
  /** 添付を扱える置き場（公開しない置き場の設定が要る） */
  private attachmentStorage(): StorageAdapter {
    if (!this.privateStorage) throw new ApiError("conflict", "attachments_unavailable: the private bucket (PRIVATE) is not configured", 409);
    return this.privateStorage;
  }
  /** お客様の添付を受け取る（0064。inquiries:read と orders:pii）。中身の種類は DB の値で、nosniff を付けて渡す */
  async inquiryAttachment(number: number, attachmentId: string): Promise<Response> {
    uuidOr404(attachmentId);
    const storage = this.attachmentStorage();
    const meta = await this.call<{ storage_key: string; content_type: string; filename: string }>("api_inquiry_attachment_get", { p_number: number, p_attachment_id: attachmentId });
    const res = await attachmentResponse(storage, meta);
    if (!res) throw new ApiError("not_found", "not found", 404);
    return res;
  }
  inquirySetStatus = (number: number, status: InquiryApiStatus) => this.call<Record<string, unknown>>("api_inquiry_set_status", { p_number: number, p_status: status });

  // ---- クーポン（0036。coupons:read / coupons:write、モジュール coupons が ON のショップだけ）----
  couponsList = (q: { query?: string; active?: boolean; limit?: number; offset?: number } = {}) =>
    this.call<{ items: Record<string, unknown>[]; total: number; limit: number; offset: number }>("api_coupons_list", {
      p_query: q.query ?? null,
      p_active: q.active ?? null,
      p_limit: q.limit ?? 50,
      p_offset: q.offset ?? 0,
    });
  // id の形の検査（uuidOr404）は同期で投げるので、どれも async にして Promise の失敗として返す
  /** id（UUID）かコードで 1 件 */
  couponGet = async (ref: string) => this.call<Record<string, unknown>>("api_coupon_get", isUuid(ref) ? { p_campaign_id: ref, p_code: null } : { p_campaign_id: null, p_code: ref });
  couponCreate = (values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_coupon_create", { p_values: values });
  couponUpdate = async (id: string, values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_coupon_update", { p_campaign_id: uuidOr404(id), p_values: values });
  couponDelete = async (id: string) => this.call<Record<string, unknown>>("api_coupon_delete", { p_campaign_id: uuidOr404(id) });
  couponGrantsList = async (id: string, q: { status?: string; limit?: number; offset?: number } = {}) =>
    this.call<{ items: Record<string, unknown>[]; total: number; limit: number; offset: number }>("api_coupon_grants_list", {
      p_campaign_id: uuidOr404(id),
      p_status: q.status ?? null,
      p_limit: q.limit ?? 50,
      p_offset: q.offset ?? 0,
    });
  /** 会員 ID ごとに 1 枚と、誰でも 1 回使えるコードを count 枚（合わせて 500 まで） */
  couponGrantsIssue = async (id: string, customerIds: string[], count: number) => {
    if (customerIds.some((x) => !isUuid(x))) throw new ApiError("invalid", "customer_ids must be member ids (UUID)", 400);
    return this.call<Record<string, unknown>>("api_coupon_grants_issue", { p_campaign_id: uuidOr404(id), p_customer_ids: customerIds, p_count: count });
  };
  couponGrantRevoke = async (grantId: string) => this.call<Record<string, unknown>>("api_coupon_grant_revoke", { p_grant_id: uuidOr404(grantId) });

  // ---- 会員（0036。customers:read / customers:write。メールアドレスは変えられない）----
  // 0047: external_ref（外部の ID）・attributes（独自項目。定義は shops.settings.customer_fields）・updated_since・upsert（docs/knowledge/13-external-customer-master.md）
  customersList = async (q: { query?: string; email?: string; limit?: number; offset?: number; externalProvider?: string; externalId?: string; updatedSince?: string; marketingConsent?: boolean } = {}) => {
    const extra: Record<string, unknown> = {};
    if (q.marketingConsent !== undefined) extra["p_marketing_consent"] = q.marketingConsent;
    if (q.externalProvider !== undefined || q.externalId !== undefined || q.updatedSince !== undefined) {
      if (q.updatedSince !== undefined && Number.isNaN(Date.parse(q.updatedSince))) throw new ApiError("invalid", "updated_since must be an ISO 8601 date-time", 400);
      if (q.externalId !== undefined && !q.externalProvider) throw new ApiError("invalid", "external_id needs external_provider", 400);
      extra["p_external_provider"] = q.externalProvider ?? null;
      extra["p_external_id"] = q.externalId ?? null;
      extra["p_updated_since"] = q.updatedSince ?? null;
    }
    return this.call<{ items: Record<string, unknown>[]; total: number; limit: number; offset: number }>("api_customers_list", {
      p_query: q.query ?? null,
      p_email: q.email ?? null,
      p_limit: q.limit ?? 50,
      p_offset: q.offset ?? 0,
      ...extra,
    });
  };
  customerGet = async (id: string) => this.call<Record<string, unknown>>("api_customer_get", { p_customer_id: uuidOr404(id) });
  /**
   * 会員の結びつけの一覧（0167、customers:links）。個人情報なし。LINE の UID は HMAC-SHA256(鍵 = linkKey, 本文 = UID) の 16 進だけ。
   * 鍵は呼ぶたびに受け取り、保存しない（docs/ai-access.md「会員の結びつけの一覧」）
   */
  customersLinks = async (q: { linkKey: string | undefined; limit?: number; offset?: number }) => {
    const key = q.linkKey ?? "";
    // 見出しの値は ASCII の見える文字だけ（空白・ASCII の外は、見出しの読み方で前後が削られたり別のバイトになったりして、黙って違うハッシュになるため）
    if (!LINK_KEY_RE.test(key)) throw new ApiError("invalid", `invalid_link_key: send X-Banto-Link-Key with ${LINK_KEY_MIN} to ${LINK_KEY_MAX} visible ASCII characters`, 400);
    return this.call<{ items: Record<string, unknown>[]; total: number; limit: number; offset: number }>("api_customers_links", {
      p_link_key: key,
      p_limit: Math.min(q.limit ?? 100, 100),
      p_offset: Math.min(q.offset ?? 0, 1_000_000_000),
    });
  };
  /** 会員の発行済みのクーポン（0191。coupons:read、状態を問わず新しい順。注文は orders:read もあるときだけ）。続きは前の応答の cursor を after に */
  customerCoupons = async (id: string, q: { after?: string | undefined; limit?: number | undefined } = {}) => {
    const cid = uuidOr404(id);
    const before = readCouponCursor(q.after);
    if (q.after !== undefined && !before) throw new ApiError("invalid", "invalid_cursor: pass the cursor from the previous response as after", 400);
    const r = await this.call<CustomerCouponPage>("api_customer_coupons", { p_customer_id: cid, p_limit: q.limit ?? 50, p_before: before });
    return { items: r.items, cursor: couponCursorOf(r.next) };
  };
  /** 会員のお気に入り（0123、新しい順）。customers:read */
  customerFavorites = async (id: string) => {
    return this.call<{ items: Record<string, unknown>[] }>("api_customer_favorites", { p_customer_id: uuidOr404(id) });
  };
  /** お気に入りを足した順にたどる（0123）。商品で絞れる。続きは前の応答の cursor（since と after） */
  async favoritesList(q: { product?: string | undefined; since?: string | undefined; after?: string | undefined; limit?: number | undefined } = {}) {
    const [afterCustomer, afterProduct] = q.after ? q.after.split(":") : [undefined, undefined];
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (q.after !== undefined && (!q.since || !afterCustomer || !afterProduct || !uuid.test(afterCustomer) || !uuid.test(afterProduct))) {
      throw new ApiError("invalid", "invalid_cursor: pass since and after together (both from the previous response's cursor)", 400);
    }
    if (q.product !== undefined && !uuid.test(q.product)) throw new ApiError("invalid", "invalid_product: pass a product id", 400);
    if (q.since !== undefined && Number.isNaN(Date.parse(q.since))) throw new ApiError("invalid", "invalid_since: pass an ISO 8601 date-time", 400);
    return this.call<{ items: Record<string, unknown>[]; has_more: boolean; cursor: { since: string; after: string } | null }>("api_favorites_list", {
      p_product_id: q.product ?? null,
      p_since: q.since ?? null,
      p_after_customer: afterCustomer ?? null,
      p_after_product: afterProduct ?? null,
      p_limit: q.limit ?? 100,
    });
  }
  customerCreate = (values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_customer_create", { p_values: values });
  customerUpdate = async (id: string, values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_customer_update", { p_customer_id: uuidOr404(id), p_values: values });
  /** メールアドレスで引いて、あれば渡した鍵だけ更新、無ければ作る（外部のマスタからの同期の窓口。email は変えない） */
  customerUpsert = (values: Record<string, unknown>) => this.call<Record<string, unknown>>("api_customer_upsert", { p_values: values });
  customerDelete = async (id: string) => this.call<Record<string, unknown>>("api_customer_delete", { p_customer_id: uuidOr404(id) });
  // ---- ページ・ブログの記事（content:read / content:write、0083。docs/ai-access.md §9） ----

  /** 書く値: アイキャッチはショップの画像の置き場のものだけ（管理画面と同じ規則。ほかのホストの /media/ はホストを外す） */
  private contentValues(values: Record<string, unknown>): Record<string, unknown> {
    const v = { ...values };
    if (typeof v["image_url"] === "string" && v["image_url"] !== "") {
      const img = shopImageUrl(v["image_url"], this.config.get("MEDIA_BASE_URL"));
      if (!img) throw new ApiError("invalid", "invalid_image_url: use an image from this shop's media library (an uploaded page image URL), or null", 400);
      v["image_url"] = img;
    } else if (v["image_url"] === "") v["image_url"] = null;
    return v;
  }

  async pagesList(q: { status?: string | undefined; query?: string | undefined; limit?: number | undefined; offset?: number | undefined } = {}) {
    return this.call<{ items: Record<string, unknown>[]; total: number; limit: number; offset: number }>("api_pages_list", { p_status: q.status ?? null, p_query: q.query ?? null, p_limit: q.limit ?? 50, p_offset: q.offset ?? 0 });
  }
  /** ページ 1 つ（id か handle） */
  async pageGet(ref: string) {
    return this.call<Record<string, unknown>>("api_page_get", { p_page: ref });
  }
  /** 作る・直す（id があればそのページ、無ければ handle が同じページ、無ければ作る。送らなかった鍵は今のまま） */
  async pageSave(values: Record<string, unknown>) {
    return this.call<Record<string, unknown>>("api_page_save", { p_page: this.contentValues(values) });
  }
  async pageTrash(id: string) {
    return this.call<Record<string, unknown>>("api_page_trash", { p_page_id: uuidOr404(id) });
  }
  async blogsList() {
    return this.call<{ items: Record<string, unknown>[] }>("api_blogs_list", {});
  }
  /** ひな形の割り当て（0119）。ページは URL の名前、ブログは URL の名前、カテゴリーはスラッグの形 */
  async pageLayoutsGet() {
    return this.call<Record<string, unknown>>("api_page_layouts_get", {});
  }
  /** ひな形を割り当てる（0119）。送った鍵だけ変える。null か "" で外す。表（articles・blogs・…）は鍵ごとに混ぜる */
  async pageLayoutsSet(changes: Record<string, unknown>) {
    return this.call<Record<string, unknown>>("api_page_layouts_set", { p_changes: changes });
  }
  /**
   * 画像を URL から取り込んでメディアライブラリに置く（0119。content:write）。商品の画像と同じ決まり（http(s)・社内のアドレス不可・5MB・画像だけ、
   * src/media/fetch-image.ts）。返す url はページ・記事のアイキャッチ（image_url）と本文の画像に使える
   */
  async mediaImport(url: string): Promise<Record<string, unknown>> {
    try {
      const u = new URL(url);
      if (u.protocol !== "https:" && u.protocol !== "http:") throw new ImageFetchError("url must be http(s)");
    } catch (e) {
      throw new ApiError("invalid", e instanceof ImageFetchError ? e.message : "url must be an absolute http(s) URL", 400);
    }
    // 外に取りに行く前・置き場に書く前に、書き込みのスコープを確かめる
    if (!(await this.call<boolean>("api_has_scope", { p_scope: "content:write" }))) throw new ApiError("unauthorized", "invalid, expired or insufficiently scoped token", 401);
    let image: Awaited<ReturnType<typeof fetchImage>>;
    try {
      image = await fetchImage(url, this.publicFetch);
    } catch (e) {
      if (e instanceof ImageFetchError) throw new ApiError("invalid", e.message, 400);
      throw e;
    }
    const shop = await this.shopGetIdOnly();
    const key = `pages/${shop}/${randomKey()}.${image.ext}`;
    const base = this.mediaBase();
    await this.storage.put(key, image.body, image.contentType);
    try {
      return await this.call<Record<string, unknown>>("api_page_media_add", { p_storage_key: key, p_url: imageUrl(base, key) });
    } catch (e) {
      await this.storage.delete(key).catch(() => undefined);
      throw e;
    }
  }
  /**
   * ページ・記事のメディア（本文の動画と画像のファイル、0197。content:write、モジュール pages か blog）。本文を読む前に呼び、
   * トークン・スコープ・モジュールを DB で確かめてショップの id を受け取る（だれでも送れる大きな本文を、確かめる前に読まないため）
   */
  async mediaAllow(): Promise<string> {
    return this.call<string>("api_page_video_allow", {});
  }
  /**
   * 確かめた後に、画像のファイルをメディアライブラリに置く（URL からの取り込み mediaImport と同じ置き場・同じ記録）。
   * 種類は中身の先頭のバイトで決め（SVG は受けない）、1 枚 MAX_IMAGE_BYTES まで、変換しない
   */
  async mediaImageStore(shop: string, image: Uint8Array): Promise<Record<string, unknown>> {
    const kind = image.length > 0 ? sniffImage(image.subarray(0, 256)) : null;
    if (!kind) throw new ApiError("invalid", "image must be a JPEG, PNG, WebP, GIF or AVIF file (SVG is not accepted)", 400);
    if (image.length > MAX_IMAGE_BYTES) throw new ApiError("invalid", "image is larger than 5MB", 413);
    return this.mediaPut(shop, image, kind);
  }
  /** 置き場 pages/<ショップ>/ に書いてメディアライブラリに記録する。記録できなければ置いたファイルを消す */
  private async mediaPut(shop: string, bytes: Uint8Array, kind: { contentType: string; ext: string }): Promise<Record<string, unknown>> {
    const key = `pages/${shop}/${randomKey()}.${kind.ext}`;
    const url = imageUrl(this.mediaBase(), key);
    try {
      await this.storage.put(key, wholeBuffer(bytes), kind.contentType);
      return await this.call<Record<string, unknown>>("api_page_media_add", { p_storage_key: key, p_url: url });
    } catch (e) {
      await this.storage.delete(key).catch(() => undefined);
      throw e;
    }
  }
  /**
   * 確かめた後に動画を置く。管理画面の編集の画面と同じ決まり: mp4 だけ（先頭のバイトで確かめる）・1 本 MAX_VIDEO_BYTES まで・変換しない・
   * 置き場は pages/<ショップ>/。動画はメディアライブラリに記録しない。表紙の画像（poster、任意）は画像と同じ決まり（5MB・SVG なし）で置き、記録する
   */
  async mediaVideoStore(shop: string, video: Uint8Array, poster: Uint8Array | null): Promise<{ url: string; poster_url: string | null }> {
    if (video.length === 0 || !sniffMp4(video)) throw new ApiError("invalid", "video must be an mp4 file (H.264 / AAC recommended); mov, HEIF and AVIF are not accepted", 400);
    if (video.length > MAX_VIDEO_BYTES) throw new ApiError("invalid", "video is larger than 20MB", 413);
    const pk = poster ? sniffImage(poster) : null;
    if (poster && (!pk || poster.length > MAX_IMAGE_BYTES)) throw new ApiError("invalid", "poster must be a JPEG, PNG, WebP, GIF or AVIF image up to 5MB", 400);
    const key = `pages/${shop}/${randomKey()}.mp4`;
    const url = imageUrl(this.mediaBase(), key);
    await this.storage.put(key, wholeBuffer(video), "video/mp4");
    if (!poster || !pk) return { url, poster_url: null };
    try {
      const rec = await this.mediaPut(shop, poster, pk);
      return { url, poster_url: String(rec["url"]) };
    } catch (e) {
      await this.storage.delete(key).catch(() => undefined);
      throw e;
    }
  }
  /** ブログの設定を変える（0118。題・説明・メニュー・並び順・フィード・記事の項目の定義。送らなかった鍵は今のまま） */
  async blogUpdate(blog: string, values: Record<string, unknown>) {
    return this.call<Record<string, unknown>>("api_blog_update", { p_blog: blog, p_values: values });
  }
  async articlesList(blog: string, q: { status?: string | undefined; query?: string | undefined; tag?: string | undefined; limit?: number | undefined; offset?: number | undefined } = {}) {
    return this.call<Record<string, unknown>>("api_articles_list", { p_blog: blog, p_status: q.status ?? null, p_query: q.query ?? null, p_tag: q.tag ?? null, p_limit: q.limit ?? 50, p_offset: q.offset ?? 0 });
  }
  async articleGet(blog: string, ref: string) {
    return this.call<Record<string, unknown>>("api_article_get", { p_blog: blog, p_article: ref });
  }
  async articleSave(blog: string, values: Record<string, unknown>) {
    return this.call<Record<string, unknown>>("api_article_save", { p_blog: blog, p_article: await this.articleImageFields(blog, this.contentValues(values)) });
  }
  /**
   * 記事の項目の画像（0120）: このショップの画像の置き場のものだけ（管理画面と同じ規則。ほかのホストの /media/ はホストを外す）。
   * 項目の値を送ったときだけ、ブログの定義を引いて確かめる（ほかの形の検査は DB のトリガー）
   */
  private async articleImageFields(blog: string, values: Record<string, unknown>): Promise<Record<string, unknown>> {
    const fields = values["fields"];
    if (!fields || typeof fields !== "object" || Array.isArray(fields) || Object.keys(fields).length === 0) return values;
    const b = (await this.blogsList()).items.find((x) => x["handle"] === blog || x["id"] === blog);
    const images = articleFieldDefs(b ?? {}).filter((f) => f.type === "image");
    if (images.length === 0) return values;
    const out: Record<string, unknown> = { ...(fields as Record<string, unknown>) };
    for (const f of images) {
      const v = out[f.key];
      if (v === undefined || v === null || v === "") continue;
      const img = typeof v === "string" ? shopImageUrl(v, this.config.get("MEDIA_BASE_URL")) : null;
      if (!img) throw new ApiError("invalid", `article_field_invalid:${f.key}: use an image from this shop's media library (POST /api/v1/media returns one)`, 400);
      out[f.key] = img;
    }
    return { ...values, fields: out };
  }
  async articleTrash(blog: string, id: string) {
    return this.call<Record<string, unknown>>("api_article_trash", { p_blog: blog, p_article_id: uuidOr404(id) });
  }

  // ---- 拡張データ（app_data:write、0084。docs/app-data.md）。トークンに結んだ送信先（プラグイン）の名前の空間だけ ----
  private async appDataReady(kind?: string, key?: string): Promise<void> {
    if (kind === undefined) return;
    if (!isAppDataKind(kind)) throw new ApiError("invalid", "invalid_app_data_kind: the kind must be reviews.v1 or custom.v1", 400);
    if (key !== undefined && kind !== "custom.v1") throw new ApiError("invalid", "invalid_app_data_key: only custom.v1 takes a key", 400);
    if (key !== undefined && !APP_DATA_KEY_RE.test(key)) throw new ApiError("invalid", "invalid_app_data_key: lowercase letters, digits and hyphens, up to 40 characters, starting with a letter", 400);
  }
  async appDataList(q: { productId?: string | undefined; limit?: number | undefined; offset?: number | undefined } = {}) {
    await this.appDataReady();
    return this.call<{ app: string; items: Record<string, unknown>[]; total: number }>("api_app_data_list", { p_product_id: q.productId ? uuidOr404(q.productId) : null, p_limit: q.limit ?? 50, p_offset: q.offset ?? 0 });
  }
  /** 置き直す（同じ商品・同じ形（custom.v1 は同じ名前）の行は丸ごと入れ替え。public が false ならお客様の画面に出さない） */
  async appDataSet(productId: string, kind: string, data: unknown, isPublic = true, key?: string) {
    await this.appDataReady(kind, key);
    if (kind === "custom.v1" && key === undefined) throw new ApiError("invalid", "invalid_app_data_key: custom.v1 needs a key (PUT /products/{id}/app-data/custom.v1/{key})", 400);
    // p_key は custom.v1 の名前（ほかの種類は '' = 名前なし、0085）
    return this.call<Record<string, unknown>>("api_app_data_set", { p_product_id: uuidOr404(productId), p_kind: kind, p_data: data, p_public: isPublic, p_key: key ?? "" });
  }
  /** 消す。custom.v1 で名前を省くと、その種類の自分の行をすべて */
  async appDataDelete(productId: string, kind: string, key?: string) {
    await this.appDataReady(kind, key);
    const deleted = await this.call<boolean>("api_app_data_delete", { p_product_id: uuidOr404(productId), p_kind: kind, ...(key !== undefined ? { p_key: key } : {}) });
    return { deleted };
  }

  // ---- テーマ（theme:write / theme:publish、0072。docs/themes.md） ----
  private async themeReady(): Promise<ThemeApiDeps> {
    if (!this.theme) throw new ApiError("upstream", "not configured", 502);
    return this.theme;
  }

  /** 版の一覧と、取り込める条件（can_render: Workers の有料プランか Node。locale: 取り込む翻訳の言語） */
  async themesList(): Promise<Record<string, unknown>> {
    const deps = await this.themeReady();
    const r = await this.call<Record<string, unknown>>("api_themes_list", {});
    return { ...r, can_render: deps.cpuUnlimited || r["site_plan"] === "paid", locale: getLocale() };
  }

  /** 版を足す: 検査して束ねたファイルを置き、版の行を足す。資産はこのあと assets に 1 つずつ置き、最後に complete */
  async themeCreate(name: string, bundle: unknown): Promise<Record<string, unknown>> {
    const list = await this.themesList();
    if (!list["can_render"]) throw new ApiError("conflict", "theme_requires_paid_plan: Liquid themes need the Workers paid plan (or Node); set the site setting workers_plan", 409);
    const prep = prepareThemeVersion(bundle);
    if (!prep.ok) throw new ApiError("invalid", `invalid_theme: ${prep.errors.slice(0, 20).join("; ")}`, 400);
    const v = prep.version;
    const shopId = String(list["shop_id"]);
    await storeThemeBundle(this.themeFiles, shopId, v);
    try {
      const row = await this.call<Record<string, unknown>>("api_theme_create", { p_id: v.id, p_name: name.trim().slice(0, 100) || "theme", p_size_bytes: v.sizeBytes, p_file_count: v.fileCount, p_manifest: v.manifest });
      return { ...publicTheme(row), assets: v.bundle.assets };
    } catch (e) {
      await removeThemeBundle(this.themeFiles, shopId, v.id);
      throw e;
    }
  }

  private async themeRow(versionId: string): Promise<Record<string, unknown> & { shop_id: string; complete: boolean }> {
    await this.themeReady();
    return this.call("api_theme_get", { p_version_id: uuidOr404(versionId) });
  }

  /** 資産を 1 つ置く（置き終えた版には置けない） */
  async themeAssetPut(versionId: string, name: string, body: ArrayBuffer): Promise<{ ok: true }> {
    const row = await this.themeRow(versionId);
    if (row.complete) throw new ApiError("conflict", "theme_complete: assets of a completed version cannot be replaced; upload a new version", 409);
    const r = await putThemeAsset(this.themeFiles, row.shop_id, versionId, name, body);
    if (!r.ok) {
      if (r.reason === "sealed") throw new ApiError("conflict", "theme_complete: assets of a completed version cannot be replaced; upload a new version", 409);
      if (r.reason === "type") throw new ApiError("invalid", "invalid_asset: this file type cannot be a theme asset (HTML and SVG are not allowed)", 400);
      if (r.reason === "too_large") throw new ApiError("invalid", "invalid_asset: an asset can be up to 5MB", 413);
      throw new ApiError("not_found", "asset not listed in the theme bundle", 404);
    }
    return { ok: true };
  }

  /** 資産を置き終えた（すべての資産が置き場にあるかを確かめてから）。これで公開できる */
  async themeComplete(versionId: string): Promise<Record<string, unknown>> {
    const row = await this.themeRow(versionId);
    if (row.complete) return this.call<Record<string, unknown>>("api_theme_complete", { p_version_id: versionId });
    // 先に資産の受け付けを締めてから揃っているかを見る（確かめた後に資産を差し替えさせない）
    await sealThemeAssets(this.themeFiles, row.shop_id, versionId);
    try {
      const missing = await missingThemeAsset(this.themeFiles, row.shop_id, versionId);
      if (missing === undefined) throw new ApiError("not_found", "not found", 404);
      if (missing !== null) throw new ApiError("conflict", `asset_missing: ${missing}`, 409);
      return await this.call<Record<string, unknown>>("api_theme_complete", { p_version_id: versionId });
    } catch (e) {
      await unsealThemeAssets(this.themeFiles, row.shop_id, versionId);
      throw e;
    }
  }

  /** ショップのドメインでプレビューを開くリンク（30 分。開いたことは監査ログに残る） */
  async themePreview(versionId: string): Promise<{ preview_url: string; expires_in: number }> {
    const deps = await this.themeReady();
    if (!deps.secret) throw new ApiError("upstream", "SESSION_SECRET is not configured", 502);
    const shop = await this.call<{ shop_id: string; slug: string; domain: string }>("api_theme_preview", { p_version_id: uuidOr404(versionId) });
    return { preview_url: await themePreviewUrl(deps.publicBase, shop, shop.shop_id, versionId, deps.secret, "api"), expires_in: THEME_PREVIEW_SECONDS };
  }

  /** 公開していない版を消す（置き場のファイルも） */
  async themeDelete(versionId: string): Promise<{ ok: true }> {
    const row = await this.themeRow(versionId);
    const bundle = await readThemeBundle(this.themeFiles, row.shop_id, versionId);
    const prefix = await this.call<string>("api_theme_delete", { p_version_id: versionId });
    await deleteThemeFiles(this.themeFiles, prefix, bundle);
    return { ok: true };
  }

  /** 公開する（theme:publish）。versionId が null なら取り下げて既定のテーマに戻す。お店の画面は 30 秒ほどで切り替わる */
  async themePublish(versionId: string | null): Promise<Record<string, unknown>> {
    await this.themeReady();
    return this.call<Record<string, unknown>>("api_theme_publish", { p_version_id: versionId === null ? null : uuidOr404(versionId) });
  }

  // ---- stats ----
  /** 日別・月別の区切りはデプロイの時間帯（BANTO_TIMEZONE） */
  async salesSummary(from: string, to: string, groupBy: "day" | "month" | "product" = "day"): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>("api_sales_summary", { p_from: from, p_to: to, p_group_by: groupBy, p_time_zone: getTimeZone() });
  }
  inventoryLow = (threshold?: number) => this.call<Record<string, unknown>[]>("api_inventory_low", { p_threshold: threshold ?? null });
}

/** 画像の行が持ちうるキー（中間の段（0091）はあり得るものすべて） */
function withVariantKeys(storageKey: string, thumbKey: string | null): string[] {
  return imageKeys({ storage_key: storageKey, thumb_key: thumbKey, variants: [...VARIANT_SIZES] });
}
