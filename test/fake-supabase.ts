/**
 * テスト用の Supabase 代替（GoTrue + PostgREST のごく一部をインメモリで再現）。
 * 管理画面・ストアフロントが叩くエンドポイントだけを実装し、RLS に相当する可視性判定も最小限入れる。
 * 本物との差異が疑わしい箇所は test/db/ の実 PostgreSQL テストで裏取りする。
 */

import { checkNoticeText, normalizeNoticeBody, type NoticeChannel, type NoticeKind } from "../src/notices/templates";
import { pageHandleOk } from "../src/pages";
import { searchTooShort, searchWords } from "../src/storefront/search-words";
import { BUNDLED_MIGRATIONS } from "../src/db/migrations";
import { createHmac } from "node:crypto";
import { normalizeTags } from "../src/products/tags";
import { productFields } from "../src/products/fields";
import { audienceFreeRules } from "../src/commerce/shipping";
import { publicShopSettings } from "../src/storefront/data";
import { audienceDisplayOnly, audienceOk } from "../src/members/audience";
import { legalLinksOf } from "../src/storefront/legal-links";
import { codFee, readCodSettings } from "../src/modules/cod";
import { komojuFee } from "../src/commerce/payment-fees";

/** PostgREST の db-max-rows（Supabase の既定）。本物と同じく 1 回の応答をここまでで切る */
const FAKE_MAX_ROWS = 1000;

export interface FakeSupabaseOptions {
  url?: string;
  anonKey?: string;
  /** false なら rpc/banto_setup_state 等が PGRST202（関数なし）を返す */
  migrationsApplied?: boolean;
  /** true なら signup でセッションを返さない（確認メール待ち） */
  confirmEmail?: boolean;
  signupsAllowed?: boolean;
  appliedMigrations?: string[];
  serviceRoleKey?: string;
}

interface User {
  id: string;
  email: string;
  password: string;
  confirmed: boolean;
  /** 運営者の二段階認証（0054。GoTrue の TOTP の代わり。正しい 6 桁は FakeSupabase.TOTP_CODE） */
  factors?: { id: string; status: "verified" | "unverified" }[];
}

export type Row = Record<string, unknown>;

/** 0063 の banto_image_options_ok の大まかな再現（本物は test/db/sku-images.test.ts） */
const badImageOptions = (o: unknown): boolean => !o || typeof o !== "object" || Array.isArray(o) || Object.values(o as Record<string, unknown>).some((v) => typeof v !== "string" || v === "");

type TableName = "shops" | "categories" | "products" | "skus" | "inventory" | "product_images" | "orders" | "order_items" | "reservations" | "hook_endpoints" | "hook_deliveries" | "api_tokens" | "customers" | "coupon_campaigns" | "coupon_redemptions" | "coupon_slots" | "coupon_grants" | "shop_secret_boxes" | "stores" | "shop_stores" | "tryon_requests" | "tryon_items" | "audit_log" | "inquiries" | "inquiry_messages" | "theme_versions" | "pages" | "page_revisions" | "page_media" | "blogs" | "articles" | "article_revisions" | "app_data" | "app_connections" | "size_charts" | "audiences" | "price_rules" | "dialogs" | "customer_favorites" | "shop_notice_texts" | "member_news" | "member_news_reads";

const UNIQUE: Partial<Record<TableName, string[][]>> = {
  customers: [["shop_id", "id"]],
  shops: [["slug"], ["domain"]],
  categories: [["shop_id", "slug"]],
  products: [["shop_id", "slug"]],
  skus: [["shop_id", "code"]],
  coupon_campaigns: [["shop_id", "code"]],
  pages: [["shop_id", "handle"]],
  blogs: [["shop_id", "handle"]],
  articles: [["blog_id", "handle"]],
};

/** 0024: 表ごとの項目（ポリシーの banto_shop_perm 相当） */
const TABLE_PERM: Partial<Record<TableName, string>> = {
  shops: "settings",
  products: "catalog",
  skus: "catalog",
  product_images: "catalog",
  categories: "catalog",
  inventory: "catalog",
  orders: "orders",
  order_items: "orders",
  reservations: "orders",
  customers: "customers",
  coupon_campaigns: "marketing",
  coupon_redemptions: "marketing",
  coupon_grants: "marketing",
  hook_endpoints: "integrations",
  app_connections: "integrations",
  hook_deliveries: "integrations",
  api_tokens: "integrations",
  shop_secret_boxes: "integrations",
  shop_notice_texts: "settings",
  member_news: "marketing",
  member_news_reads: "marketing",
  shop_stores: "stores",
  tryon_requests: "stores",
  tryon_items: "stores",
  inquiries: "support",
  inquiry_messages: "support",
  theme_versions: "design",
  pages: "content",
  page_revisions: "content",
  page_media: "content",
  blogs: "content",
  articles: "content",
  article_revisions: "content",
};

const moduleOn = (shop: Row, id: string) => ((shop["settings"] as Row | undefined)?.["modules"] as Row | undefined)?.[id] === true;

/** POST の本文は 1 行のオブジェクトか行の配列。列の有無を見るために先頭の行を返す */
/** jsonb の @> の小さな写し（オブジェクトは鍵ごと、配列は要素を含むか、ほかは等しいか） */
function jsonContainsFake(a: unknown, b: unknown): boolean {
  if (Array.isArray(b)) return Array.isArray(a) && b.every((x) => a.some((y) => jsonContainsFake(y, x)));
  if (b && typeof b === "object") return Boolean(a) && typeof a === "object" && !Array.isArray(a) && Object.entries(b as Record<string, unknown>).every(([k, v]) => jsonContainsFake((a as Record<string, unknown>)[k], v));
  return a === b;
}

export class FakeSupabase {
  /** 偽の認証アプリが出す 6 桁（これだけを正しいとする） */
  static readonly TOTP_CODE = "123456";
  /** access_token / refresh_token ごとの aal（0054） */
  private readonly tokenAal = new Map<string, string>();
  /** 今処理している REST のリクエストの aal（RPC の中で見る） */
  private currentAal = "aal1";
  readonly url: string;
  readonly anonKey: string;
  readonly users = new Map<string, User>();
  /** 会員のログインのチャレンジ（0012。member_login_challenges の代わり） */
  readonly memberChallenges: Row[] = [];
  /** 0030: 運営者のセッションの世代と、管理者ログインの失敗の記録 */
  readonly adminEpochs = new Map<string, number>();
  readonly adminLoginAttempts: { email_hash: string; ip_hash: string | null; success: boolean; at: number }[] = [];
  /** パスワードの失敗（0013）・外部アカウント（0014）・引き換え券（0014） */
  readonly memberFailures: Row[] = [];
  readonly memberIdentities: Row[] = [];
  /** 0168 の取り込みの画面のテスト: この回数の後の呼び出しを DB のエラーにする（null で失敗させない） */
  identityImportFailAfter: number | null = null;
  identityImportCalls = 0;
  /** LINE で送る口の記録（0105。line_messages の代わり。月の区切りは見ない。本物は test/db/ma-ports.test.ts） */
  readonly lineMessages: Row[] = [];
  readonly memberHandoffs: Row[] = [];
  /** 会員のセッション（0045。member_sessions の代わり）。expires_at・rotated_at・revoked_at は ms */
  readonly memberSessions: Row[] = [];
  /** メールアドレスの変更のコード（0166。member_email_changes の代わり）。created_at・expires_at・consumed_at は ms */
  readonly memberEmailChanges: Row[] = [];
  /** パスキー（0046。member_passkeys / member_passkey_challenges の代わり）。expires_at・consumed_at は ms */
  readonly memberPasskeys: Row[] = [];
  readonly passkeyChallenges: Row[] = [];
  /** ショップごとの提供元の設定（0014。shop_oauth_clients の代わり） */
  readonly oauthClients: Row[] = [];
  /** 偽の bcrypt: 取り込んだ WordPress のハッシュ → 平文（本物の照合は test/db/member-password-line.test.ts） */
  readonly legacyPasswords = new Map<string, string>();
  readonly owners = new Set<string>();
  /** 画像の URL の目印 → SKU の options（0063。product_image_hints の代わり。中身は test/db/sku-images.test.ts） */
  readonly imageHints: { shop_id: string; product_id: string; tag: string; options: Row }[] = [];
  /** 0109 の banto_relay_effective と同じ（求めと許しの重なり。独自の出来事は custom、"x.*" はマニフェストが "x.*" を求めたときだけ） */
  static relayEffective(manifest: Row | undefined, grant: Row | undefined | null): Row | null {
    if (!manifest || !grant) return null;
    const known = ["product_view", "article_view", "page_view", "cart_add", "cart_view", "checkout_start", "purchase", "dialog_view", "dialog_close", "dialog_click"];
    const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]).filter((x): x is string => typeof x === "string") : []);
    const want = list(manifest["types"]);
    const types = [...new Set(list(grant["types"]).filter((x) => known.includes(x) && want.includes(x)))].sort();
    const wantCustom = list(manifest["custom"]);
    const custom = [...new Set(list(grant["custom"]).filter((x) => (x === "x.*" || /^x\.[a-z0-9_.]{1,58}$/.test(x)) && (wantCustom.includes(x) || (x !== "x.*" && wantCustom.includes("x.*")))))].sort();
    if (types.length === 0 && custom.length === 0) return null;
    return { types, ...(custom.length > 0 ? { custom } : {}), visitors: grant["visitors"] === "all" && manifest["visitors"] === "all" ? "all" : "members" };
  }
  readonly tables: Record<TableName, Row[]> = {
    size_charts: [],
    audiences: [],
    dialogs: [],
    customer_favorites: [],
    shop_notice_texts: [],
    member_news: [],
    member_news_reads: [],
    price_rules: [],
    shops: [],
    categories: [],
    products: [],
    skus: [],
    inventory: [],
    product_images: [],
    orders: [],
    order_items: [],
    reservations: [],
    hook_endpoints: [],
    app_data: [],
    app_connections: [],
    hook_deliveries: [],
    api_tokens: [],
    customers: [],
    coupon_campaigns: [],
    coupon_redemptions: [],
    coupon_slots: [],
    coupon_grants: [],
    shop_secret_boxes: [],
    stores: [],
    shop_stores: [],
    tryon_requests: [],
    tryon_items: [],
    inquiries: [],
    inquiry_messages: [],
    audit_log: [],
    theme_versions: [],
    pages: [],
    page_revisions: [],
    page_media: [],
    blogs: [],
    articles: [],
    article_revisions: [],
  };
  readonly calls: string[] = [];
  /** テスト用: 次の N リクエストを 503 で落とす（障害の再現） */
  failNextRequests = 0;
  /** 最後に呼ばれた 0023 の取り込みの RPC */
  lastImport: { fn: string; args: Record<string, unknown> } | null = null;
  /** 最後に restore_commerce（0022）に渡された書き出しの表 */
  lastRestoreCommerce: Record<string, Row[]> | null = null;
  /**
   * 組織・メンバー・ショップごとの項目（0024）。owner を作ると組織ができ、ショップは owner の組織に入る（マイグレーションの移し替えと同じ）。
   * 本物の判定は test/db/organizations.test.ts。ここは管理画面の出し分けを確かめるための最小限
   */
  readonly organizations: Row[] = [];
  readonly orgMembers: { org_id: string; user_id: string; role: "owner" | "admin" | "member"; created_at: string }[] = [];
  readonly orgMemberShops: { org_id: string; user_id: string; shop_id: string; perms: string[] }[] = [];
  readonly orgInvitations: Row[] = [];
  /** 0025: member の実店舗ごとの項目（tryon / hours） */
  readonly orgMemberStores: { org_id: string; user_id: string; store_id: string; perms: string[] }[] = [];
  migrationsApplied: boolean;
  confirmEmail: boolean;
  signupsAllowed: boolean;
  appliedMigrations: string[];
  /** member_free_shipping_over を呼んだ回数（0171。ゲスト・決まりの無いショップで呼ばないことのテスト） */
  memberFreeShippingCalls?: number;
  /** member_free_shipping_over を失敗させる（0171。送料がかかる側に倒すことのテスト） */
  memberFreeShippingFail?: boolean;
  /** product_public_pick / product_member_pick を引いた回数（0112。ページのブロックをまとめて 1 回で引くか） */
  pickCalls = 0;
  /** product_member_images を引いた回数（0185。会員だけに見せる商品がカートにあるときだけ引くか） */
  memberImageCalls = 0;
  /** 0070 のパスキーの追加の券 */
  passkeyTickets: Row[] = [];
  /** 0067 の order_lookup_failures（外れた照会） */
  orderLookupFailures: { shop_id: unknown; number: number; ip: string | null; email: string | null; at: number }[] = [];
  /** legal_links_record に渡った結果（0062） */
  legalLinkRecords: { shop_id: string; results: unknown }[] = [];
  /** 0060 の banto_site_plan（0038 の workers_plan） */
  sitePlan: "free" | "paid" = "free";
  readonly serviceRoleKey: string;
  readonly webhookEvents = new Set<string>();
  /** 0038: サイトの設定（banto_site_settings の 1 行） */
  siteSettings: Record<string, unknown> = {};
  /** 0052: プランの上限。その種類に上限があり、今の数が上限に達していれば「超えた」の印（本物は文単位の AFTER INSERT トリガー） */
  planLimitHit(kind: "shops" | "products" | "customers" | "members" | "mail_per_day"): Response | null {
    const limits = (this.siteSettings["plan_limits"] ?? {}) as Record<string, number | undefined>;
    const limit = limits[kind];
    if (limit == null) return null;
    const n = kind === "members" ? this.orgMembers.length : kind === "mail_per_day" ? this.memberChallenges.length + this.orgInvitations.length + this.memberEmailChanges.length : this.tables[kind].length;
    return n + 1 > limit ? json({ code: "P0001", message: `plan_limit_exceeded:${kind}:${limit}` }, 400) : null;
  }
  /** 0039: 画像を裏で取り込む予約（image_import_jobs）。本物の SQL は test/db/image-import-queue.test.ts */
  imageJobs: { id: number; shop_id: string; product_id: string; url: string; status: string; attempts: number; last_error: string | null }[] = [];
  private seq = 0;
  /** 予約の支払い総額（0180 の banto_reservation_total と同じ式） */
  reservationTotal(r: Record<string, unknown>): number {
    const sub = ((r["items"] as { qty: number; unit_price_jpy: number }[]) ?? []).reduce((a, i) => a + i.qty * i.unit_price_jpy, 0);
    return Math.max(0, sub + Number(r["shipping_jpy"] ?? 0) - Number(r["discount_jpy"] ?? 0)) + Number(r["fee_jpy"] ?? 0);
  }
  private tokens = new Map<string, string>(); // access_token -> user id
  private refreshTokens = new Map<string, string>(); // refresh_token -> user id

  constructor(opts: FakeSupabaseOptions = {}) {
    this.url = opts.url ?? "https://fake.supabase.co";
    this.anonKey = opts.anonKey ?? "anon-key";
    this.migrationsApplied = opts.migrationsApplied ?? true;
    this.confirmEmail = opts.confirmEmail ?? false;
    this.signupsAllowed = opts.signupsAllowed ?? true;
    this.appliedMigrations = opts.appliedMigrations ?? [...BUNDLED_MIGRATIONS];
    this.serviceRoleKey = opts.serviceRoleKey ?? "service-role-key";
  }

  get shops() {
    return this.tables.shops as (Row & { id: string; owner_id: string; slug: string; name: string; published: boolean })[];
  }

  /**
   * 往復の段数（速度の予算の test/perf-budget.test.ts）。latencyMs だけ待たせ、呼び出しごとに「始めた時点で終わっていた呼び出しの段数 + 1」を数える。
   * 並べて引けば同じ段、前の結果を待って引けば次の段。maxDepth は resetDepth() からの最大
   */
  latencyMs = 0;
  maxDepth = 0;
  private doneDepth = 0;
  resetDepth(): void {
    this.maxDepth = 0;
    this.doneDepth = 0;
  }

  /** app に渡す fetch */
  readonly fetch: typeof fetch = async (input, init) => {
    const depth = this.doneDepth + 1;
    this.maxDepth = Math.max(this.maxDepth, depth);
    if (this.latencyMs > 0) await new Promise((r) => setTimeout(r, this.latencyMs));
    try {
      return await this.handle(input, init);
    } finally {
      this.doneDepth = Math.max(this.doneDepth, depth);
    }
  };

  private readonly handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    const u = new URL(req.url);
    this.calls.push(`${req.method} ${u.pathname}${u.search}`);
    if (this.failNextRequests > 0) {
      this.failNextRequests--;
      return json({ message: "service unavailable" }, 503);
    }
    if (!req.url.startsWith(this.url)) return new Response("unknown host", { status: 502 });
    if (req.headers.get("apikey") !== this.anonKey && req.headers.get("apikey") !== this.serviceRoleKey) return json({ message: "Invalid API key" }, 401);
    // 新しいキー（sb_publishable_ / sb_secret_）は JWT ではないので、Supabase の入口は Bearer に載せたものを受けない（apikey だけで役割が決まる）
    if (/^Bearer sb_/.test(req.headers.get("authorization") ?? "")) return json({ message: "Invalid authorization: new API keys go in the apikey header" }, 401);
    if (u.pathname.startsWith("/auth/v1/")) return this.auth(req, u);
    if (u.pathname.startsWith("/rest/v1/")) return this.rest(req, u);
    return new Response("not found", { status: 404 });
  };

  /** restore_shop_data（0006）の再現: 空のショップにだけ入れ、id を振り直す */
  private restoreShopData(shopId: string, data: Record<string, Row[]>): Response {
    if (!this.tables.shops.some((s) => s["id"] === shopId)) return json({ code: "P0001", message: "shop_not_found" }, 400);
    if (this.tables.products.some((p) => p["shop_id"] === shopId) || this.tables.orders.some((o) => o["shop_id"] === shopId)) return json({ code: "P0001", message: "shop_not_empty" }, 400);
    if (!Array.isArray(data["products"] ?? []) || !Array.isArray(data["orders"] ?? [])) return json({ code: "P0001", message: "invalid_export" }, 400);
    const counts: Record<string, number> = {};
    const pmap = new Map<string, string>(), smap = new Map<string, string>(), omap = new Map<string, string>();
    for (const r of data["products"] ?? []) { const id = fakeUuid(++this.seq); pmap.set(String(r["id"]), id); this.tables.products.push({ ...r, tags: [], category_id: null, brand: null, attributes: {}, id, shop_id: shopId }); } // 0006 は拡張列を入れない（restore_catalog が戻す）
    counts["products"] = pmap.size;
    for (const r of data["skus"] ?? []) { const pid = pmap.get(String(r["product_id"])); if (!pid) continue; const id = fakeUuid(++this.seq); smap.set(String(r["id"]), id); this.tables.skus.push({ ...r, options: {}, gtin: null, compare_at_price_jpy: null, id, product_id: pid, shop_id: shopId }); this.tables.inventory.push({ sku_id: id, shop_id: shopId, available: 0 }); }
    counts["skus"] = smap.size;
    for (const r of data["inventory"] ?? []) { const sid = smap.get(String(r["sku_id"])); if (sid) this.tables.inventory.find((i) => i["sku_id"] === sid)!["available"] = Math.max(0, Number(r["available"] ?? 0)); }
    let n = 0;
    for (const r of data["product_images"] ?? []) { const pid = pmap.get(String(r["product_id"])); if (!pid) continue; this.tables.product_images.push({ ...r, id: `img-${++this.seq}`, product_id: pid, shop_id: shopId }); n++; }
    counts["product_images"] = n;
    const okCustomers = new Set<string>(); let skippedC = 0;
    for (const r of data["customers"] ?? []) { const email = String(r["email"] ?? "").trim().toLowerCase(); if (email && !this.tables.customers.some((c) => c["shop_id"] === shopId && String(c["email"] ?? "").toLowerCase() === email)) { this.tables.customers.push({ ...r, email, shop_id: shopId }); okCustomers.add(String(r["id"])); } else skippedC++; }
    counts["customers"] = okCustomers.size; counts["customers_skipped"] = skippedC;
    let maxNumber = 0;
    for (const r of data["orders"] ?? []) { const id = `order-${++this.seq}`; omap.set(String(r["id"]), id); this.tables.orders.push({ ...r, id, shop_id: shopId, reservation_id: null, customer_id: okCustomers.has(String(r["customer_id"])) ? r["customer_id"] : null }); maxNumber = Math.max(maxNumber, Number(r["number"] ?? 0)); }
    counts["orders"] = omap.size;
    const shop = this.tables.shops.find((s) => s["id"] === shopId)!;
    shop["order_seq"] = Math.max(Number(shop["order_seq"] ?? 1000), maxNumber);
    n = 0; let skippedI = 0;
    for (const r of data["order_items"] ?? []) { const oid = omap.get(String(r["order_id"])), sid = smap.get(String(r["sku_id"])); if (oid && sid) { this.tables.order_items.push({ ...r, id: `item-${++this.seq}`, order_id: oid, sku_id: sid, shop_id: shopId }); n++; } else skippedI++; }
    counts["order_items"] = n; counts["order_items_skipped"] = skippedI;
    n = 0;
    for (const r of data["hook_endpoints"] ?? []) { this.tables.hook_endpoints.push({ ...r, id: `ep-${++this.seq}`, shop_id: shopId }); n++; }
    counts["hook_endpoints"] = n;
    return json(counts);
  }

  // ---------- fixtures ----------
  addUser(email: string, password: string, opts: { owner?: boolean; confirmed?: boolean } = {}): User {
    // 本物の Supabase Auth と同じく UUID の形にする（会員 ID をそのまま使う処理があるため）
    const user: User = { id: `00000000-0000-4000-8000-${String(++this.seq).padStart(12, "0")}`, email, password, confirmed: opts.confirmed ?? true };
    this.users.set(user.id, user);
    if (opts.owner) {
      this.owners.add(user.id);
      this.ownerOrg(user.id);
    }
    return user;
  }

  /** owner の組織（0024 の owners のトリガーと同じ）。無ければ作る */
  private ownerOrg(userId: string): string {
    const found = this.orgMembers.find((m) => m.user_id === userId && m.role === "owner");
    if (found) return found.org_id;
    const org = `org-${++this.seq}`;
    this.organizations.push({ id: org, name: "マイ組織", created_at: this.now(), store_fields: [] });
    this.orgMembers.push({ org_id: org, user_id: userId, role: "owner", created_at: this.now() });
    return org;
  }

  addShop(ownerId: string, fields: Partial<Row> = {}): Row & { id: string } {
    const row = {
      id: `shop-${++this.seq}`,
      owner_id: ownerId,
      slug: "shop",
      name: "Shop",
      published: false,
      legal_notice: null,
      privacy_policy: null,
      return_policy: null,
      stripe_account_id: null,
      settings: {},
      domain: null,
      order_seq: 1000,
      created_at: this.now(),
      updated_at: this.now(),
      org_id: this.owners.has(ownerId) ? this.ownerOrg(ownerId) : null,
      ...fields,
    };
    this.tables.shops.push(row);
    return row;
  }

  addProduct(shopId: string, fields: Partial<Row> = {}): Row & { id: string } {
    const row = { id: fakeUuid(++this.seq), shop_id: shopId, slug: "item", name: "Item", description: null, tags: [] as string[], category_id: null as string | null, brand: null as string | null, attributes: {} as Record<string, unknown>, published: false, created_at: this.now(), updated_at: this.now(), ...fields };
    this.tables.products.push(row);
    return row;
  }

  /** import_catalog（0009）の再現（簡略）: slug / code で突き合わせて作るか更新する。商品ごとの不備は errors に返す */
  private importCatalog(args: Row): Response {
      // import_catalog（0009）の再現（簡略）: slug / code で突き合わせて作るか更新する。商品ごとの不備は errors に返す
    const shopId = String(args["p_shop_id"]);
    const batch = args["p_batch"] as { categories?: Row[]; products?: Row[]; overwrite_stock?: boolean };
    const r = { categories: 0, products_created: 0, products_updated: 0, skus_created: 0, skus_updated: 0, errors: [] as Row[] };
    for (const c of batch.categories ?? []) {
      const parent = this.tables.categories.find((x) => x["shop_id"] === shopId && x["slug"] === c["parent_slug"]);
      const cur = this.tables.categories.find((x) => x["shop_id"] === shopId && x["slug"] === c["slug"]);
      if (cur) Object.assign(cur, { name: c["name"], parent_id: parent?.["id"] ?? null });
      else this.addCategory(shopId, { slug: c["slug"], name: c["name"], parent_id: parent?.["id"] ?? null });
      r.categories++;
    }
    for (const p of batch.products ?? []) {
      if (!p["name"]) {
        r.errors.push({ slug: p["slug"], message: "null value in column \"name\"" });
        continue;
      }
      const cat = this.tables.categories.find((x) => x["shop_id"] === shopId && x["slug"] === p["category_slug"]);
      const fields: Row = { name: p["name"], description: p["description"] ?? null, published: p["published"] ?? false, tags: normalizeTags(p["tags"]), brand: p["brand"] ?? null, category_id: cat?.["id"] ?? null };
      // 追加カテゴリー（0042）: 鍵があるときだけ。知らない slug は飛ばす
      if (Array.isArray(p["extra_category_slugs"]))
        fields["extra_category_ids"] = (p["extra_category_slugs"] as unknown[]).flatMap((slug) => this.tables.categories.filter((x) => x["shop_id"] === shopId && x["slug"] === slug && x["id"] !== fields["category_id"]).map((x) => x["id"]));
      let prod = this.tables.products.find((x) => x["shop_id"] === shopId && x["slug"] === p["slug"]);
      if (prod) {
        Object.assign(prod, fields, { attributes: { ...((prod["attributes"] as Row) ?? {}), ...((p["attributes"] as Row) ?? {}) } });
        r.products_updated++;
      } else {
        prod = this.addProduct(shopId, { slug: p["slug"], ...fields, attributes: (p["attributes"] as Row) ?? {} });
        r.products_created++;
      }
      for (const k of (p["skus"] as Row[]) ?? []) {
        const cur = this.tables.skus.find((x) => x["shop_id"] === shopId && x["code"] === k["code"]);
        const vals = { name: k["name"] ?? null, price_jpy: k["price_jpy"], compare_at_price_jpy: k["compare_at_price_jpy"] ?? null, gtin: k["gtin"] ?? null, options: k["options"] ?? {} };
        if (cur) {
          Object.assign(cur, vals);
          r.skus_updated++;
          if (batch.overwrite_stock !== false && k["available"] !== undefined) this.tables.inventory.find((i) => i["sku_id"] === cur["id"])!["available"] = k["available"];
        } else {
          this.addSku(shopId, String(prod["id"]), { code: k["code"], ...vals, available: Number(k["available"] ?? 0) });
          r.skus_created++;
        }
      }
    }
    return json(r);
      }

  /** ショップのページ（0079）。既定は公開中・メニューに出さない */
  addPage(shopId: string, fields: Partial<Row> = {}): Row & { id: string } {
    const row = { id: fakeUuid(++this.seq), shop_id: shopId, handle: "about", title: "About", body: "", seo_title: null, seo_description: null, template_suffix: null, nav: "none", sort_order: 0, published: true, is_part: false, created_at: this.now(), updated_at: this.now(), ...fields };
    if (row["is_part"] === true) row["nav"] = "none";
    this.tables.pages.push(row);
    return row;
  }

  /** 0081: 記事の形（タグを整え、公開したら published_at を入れる） */
  private articleShape(a: Row): void {
    a["tags"] = [...new Set(((a["tags"] as string[] | undefined) ?? []).map((x) => String(x).trim()).filter(Boolean))].sort();
    if (a["published"] === true && !a["published_at"]) a["published_at"] = this.now();
  }

  /** ブログ（0081） */
  addBlog(shopId: string, fields: Partial<Row> = {}): Row & { id: string } {
    const row = { id: fakeUuid(++this.seq), shop_id: shopId, handle: "news", title: "お知らせ", description: null, seo_title: null, seo_description: null, template_suffix: null, nav: "none", sort_order: 0, ...this.blogOrderDefaults(), created_at: this.now(), updated_at: this.now(), ...fields };
    this.tables.blogs.push(row);
    return row;
  }

  /** 記事（0081）。既定は公開中 */
  addArticle(shopId: string, blogId: string, fields: Partial<Row> = {}): Row & { id: string } {
    const row = { id: fakeUuid(++this.seq), shop_id: shopId, blog_id: blogId, handle: "hello", title: "Hello", body: "", excerpt: null, tags: [] as string[], image_url: null, author: null, seo_title: null, seo_description: null, template_suffix: null, published: true, published_at: this.now(), deleted_at: null, created_at: this.now(), updated_at: this.now(), ...fields };
    this.articlePosition(row);
    if (this.appliedMigrations.includes("0117_article_fields")) {
      const r = row as Row;
      r["fields"] ??= {};
      const bad = this.articleFieldsNorm(r);
      if (bad) throw new Error(bad);
    }
    this.tables.articles.push(row);
    return row;
  }

  /** 0116: ブログの並び順とフィードの既定（当たる前の DB には列が無い） */
  private blogOrderDefaults(): Row {
    return {
      ...(this.appliedMigrations.includes("0116_blog_order") ? { article_order: "new", feed: true } : {}),
      ...(this.appliedMigrations.includes("0117_article_fields") ? { article_fields: [] } : {}),
    };
  }

  /** 0117: 記事の項目を定義に合わせて整える（本物は test/db/article-fields.test.ts。ここは形と指す先の小さな写し） */
  articleFieldsNorm(row: Row): string | null {
    if (!this.appliedMigrations.includes("0117_article_fields")) return null;
    const blog = this.tables.blogs.find((b) => b["id"] === row["blog_id"]);
    const defs = (Array.isArray(blog?.["article_fields"]) ? blog!["article_fields"] : []) as Record<string, unknown>[];
    const input = (row["fields"] ?? {}) as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const d of defs) {
      const key = String(d["key"]);
      let v = input[key];
      if (v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0)) continue;
      const type = d["type"];
      if (type === "number") {
        const n = Number(v);
        if (!Number.isFinite(n)) return `article_field_invalid:${key}`;
        out[key] = n;
      } else if (type === "select") {
        if (!((d["options"] as string[]) ?? []).includes(String(v))) return `article_field_invalid:${key}`;
        out[key] = String(v);
      } else if (type === "store") {
        if (!this.tables.shop_stores.some((ss) => ss["shop_id"] === row["shop_id"] && ss["store_id"] === v)) return `article_field_invalid:${key}`;
        out[key] = String(v);
      } else if (type === "date") {
        // 0124: YYYY-MM-DD（ありえない日付は断る）
        if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) !== v) return `article_field_invalid:${key}`;
        out[key] = v;
      } else if (type === "datetime") {
        // 0124: 時差つきだけ。UTC の YYYY-MM-DDTHH:MI:SSZ にそろえる
        if (typeof v !== "string" || !/(Z|[+-]\d{2}:?\d{2})$/.test(v) || Number.isNaN(Date.parse(v))) return `article_field_invalid:${key}`;
        out[key] = `${new Date(v).toISOString().slice(0, 19)}Z`;
      } else if (type === "image") {
        // 0120: 形だけ（/media/ か http(s)、空白・引用符・山かっこ・.. なし）
        if (typeof v !== "string" || v.length > 2000 || !/^(\/media\/|https?:\/\/)[^\s"'<>`\\]+$/.test(v) || v.includes("..")) return `article_field_invalid:${key}`;
        out[key] = v;
      } else if (type === "product" || type === "article") {
        const list = [...new Set((Array.isArray(v) ? v : [v]).map(String))];
        if (list.length > (d["multiple"] ? 24 : 1)) return `article_field_invalid:${key}`;
        for (const x of list) {
          const ok = type === "product" ? this.tables.products.some((p) => p["shop_id"] === row["shop_id"] && p["slug"] === x) : this.tables.articles.some((a) => a["blog_id"] === d["blog"] && a["handle"] === x && !a["deleted_at"]);
          if (!ok) return `article_field_invalid:${key}`;
        }
        out[key] = d["multiple"] ? list : list[0];
      } else out[key] = String(v).trim();
    }
    row["fields"] = out;
    return null;
  }

  /** 0116: 新しい記事はそのブログの最後に（本物は test/db/blog-order.test.ts） */
  private articlePosition(row: Row): void {
    if (!this.appliedMigrations.includes("0116_blog_order")) return;
    if (!row["position"]) row["position"] = Math.max(0, ...this.tables.articles.filter((a) => a["blog_id"] === row["blog_id"]).map((a) => Number(a["position"] ?? 0))) + 1;
  }

  /** 0080: お客様に見えるページ（公開中・公開の日時を過ぎた・ゴミ箱に無い） */
  private pageLive(p: Row): boolean {
    return p["published"] === true && !p["deleted_at"] && (!p["published_at"] || Date.parse(String(p["published_at"])) <= Date.now());
  }

  addCategory(shopId: string, fields: Partial<Row> = {}): Row & { id: string } {
    const row = { id: `category-${++this.seq}`, shop_id: shopId, parent_id: null as string | null, slug: "cat", name: "Cat", sort_order: 0, created_at: this.now(), ...fields };
    this.tables.categories.push(row);
    return row;
  }

  /** api_category_ref の再現: slug → id。空なら null、見つからなければ false */
  /** 追加カテゴリーの slug の配列 → id（0042 の api_category_refs と同じ。見つからなければ false） */
  private categoryRefs(shopId: string, slugs: unknown): string[] | false {
    const out: string[] = [];
    for (const s of Array.isArray(slugs) ? slugs : []) {
      const id = this.categoryRef(shopId, s);
      if (id === false) return false;
      if (id && !out.includes(id)) out.push(id);
    }
    return out;
  }

  private categoryRef(shopId: string, slug: unknown): string | null | false {
    if (slug === undefined || slug === null || String(slug).trim() === "") return null;
    const c = this.tables.categories.find((x) => x["shop_id"] === shopId && x["slug"] === String(slug).trim());
    return c ? String(c["id"]) : false;
  }

  addSku(shopId: string, productId: string, fields: Partial<Row> & { available?: number } = {}): Row & { id: string } {
    const { available, ...rest } = fields;
    const row = { id: fakeUuid(++this.seq), shop_id: shopId, product_id: productId, code: "SKU", name: null, price_jpy: 1000, options: {} as Record<string, unknown>, gtin: null as string | null, compare_at_price_jpy: null as number | null, created_at: this.now(), ...rest };
    this.tables.skus.push(row);
    this.tables.inventory.push({ sku_id: row.id, shop_id: shopId, available: available ?? 0, updated_at: this.now() });
    return row;
  }

  private now(): string {
    return new Date(Date.UTC(2026, 0, 1, 0, 0, this.seq)).toISOString();
  }

  // ---------- auth ----------
  private issueSession(user: User, aal = "aal1") {
    // JWT の形（真ん中に { sub, aal }）。管理画面は aal を読む（src/routes/admin/auth.ts の sessionAal）
    const payload = Buffer.from(JSON.stringify({ sub: user.id, aal })).toString("base64url");
    const access_token = `at.${payload}.${user.id}_${++this.seq}`;
    const refresh_token = `rt_${user.id}_${this.seq}`;
    this.tokens.set(access_token, user.id);
    this.refreshTokens.set(refresh_token, user.id);
    this.tokenAal.set(access_token, aal);
    this.tokenAal.set(refresh_token, aal);
    return { access_token, refresh_token, expires_in: 3600, token_type: "bearer", user: this.publicUser(user) };
  }

  private publicUser(user: User) {
    return {
      id: user.id,
      email: user.email,
      email_confirmed_at: user.confirmed ? this.now() : null,
      factors: (user.factors ?? []).map((f) => ({ id: f.id, factor_type: "totp", status: f.status, friendly_name: "Banto" })),
    };
  }

  /** テスト用: 二段階認証を登録済みにする */
  addFactor(userId: string): string {
    const user = this.users.get(userId)!;
    const id = `00000000-0000-4000-9000-${String(++this.seq).padStart(12, "0")}`;
    user.factors = [...(user.factors ?? []), { id, status: "verified" }];
    return id;
  }

  /** 0054 の banto_pre_request の再現: ok / challenge / enroll */
  private mfaState(uid: string, aal: string): "ok" | "challenge" | "enroll" {
    if (aal === "aal2") return "ok";
    if ((this.users.get(uid)?.factors ?? []).some((f) => f.status === "verified")) return "challenge";
    const orgs = this.orgMembers.filter((m) => m.user_id === uid).map((m) => m.org_id);
    if (this.organizations.some((o) => orgs.includes(String(o["id"])) && o["require_mfa"] === true)) return "enroll";
    return "ok";
  }

  private async auth(req: Request, u: URL): Promise<Response> {
    const body = req.method === "POST" || req.method === "PUT" ? ((await req.json().catch(() => ({}))) as Record<string, string>) : {};
    const path = u.pathname.replace("/auth/v1", "");
    // 0054: 二段階認証（GoTrue の /factors と Admin API）
    const adminUser = /^\/admin\/users\/([^/]+)(?:\/factors\/([^/]+))?$/.exec(path);
    if (adminUser) {
      if (!this.isService(req)) return json({ msg: "not allowed" }, 401);
      const target = this.users.get(adminUser[1]!);
      if (!target) return json({ msg: "User not found" }, 404);
      if (!adminUser[2] && req.method === "GET") return json(this.publicUser(target));
      if (adminUser[2] && req.method === "DELETE") {
        target.factors = (target.factors ?? []).filter((f) => f.id !== adminUser[2]);
        return json({ id: adminUser[2] });
      }
    }
    const factor = /^\/factors(?:\/([^/]+)(?:\/(challenge|verify))?)?$/.exec(path);
    if (factor) {
      const token = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
      const uid = this.userFromAuth(req);
      if (!uid) return json({ msg: "invalid JWT" }, 401);
      const user = this.users.get(uid)!;
      const [, fid, step] = factor;
      if (!fid && req.method === "POST") {
        const id = `00000000-0000-4000-9000-${String(++this.seq).padStart(12, "0")}`;
        user.factors = [...(user.factors ?? []), { id, status: "unverified" }];
        return json({ id, type: "totp", totp: { qr_code: "data:image/svg+xml;utf-8,<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>", secret: "FAKESECRET", uri: "otpauth://totp/Banto" } });
      }
      const f = (user.factors ?? []).find((x) => x.id === fid);
      if (!f) return json({ msg: "Factor not found" }, 404);
      if (step === "challenge") return json({ id: `ch-${++this.seq}`, expires_at: 0 });
      if (step === "verify") {
        if ((body as Record<string, string>).code !== FakeSupabase.TOTP_CODE) return json({ code: 422, error_code: "mfa_verification_failed", msg: "Invalid TOTP code entered" }, 422);
        f.status = "verified";
        return json(this.issueSession(user, "aal2"));
      }
      if (req.method === "DELETE") {
        if (f.status === "verified" && this.tokenAal.get(token) !== "aal2") return json({ code: 403, error_code: "insufficient_aal", msg: "AAL2 required" }, 403);
        user.factors = (user.factors ?? []).filter((x) => x.id !== fid);
        return json({ id: fid });
      }
    }
    if (path === "/admin/users") {
      if (!this.isService(req)) return json({ msg: "not allowed" }, 401);
      if ([...this.users.values()].some((x) => x.email === body.email)) return json({ code: 422, error_code: "email_exists", msg: "A user with this email address has already been registered" }, 422);
      const user = this.addUser(body.email!, body.password ?? "", { confirmed: (body as unknown as { email_confirm?: boolean }).email_confirm === true });
      return json(this.publicUser(user));
    }
    if (path === "/signup") {
      if (!this.signupsAllowed) return json({ code: 422, error_code: "signup_disabled", msg: "Signups not allowed for this instance" }, 422);
      if ([...this.users.values()].some((x) => x.email === body.email)) return json({ code: 422, error_code: "user_already_exists", msg: "User already registered" }, 422);
      const user = this.addUser(body.email!, body.password!, { confirmed: !this.confirmEmail });
      if (this.confirmEmail) return json(this.publicUser(user));
      return json(this.issueSession(user));
    }
    if (path === "/token") {
      const grant = u.searchParams.get("grant_type");
      if (grant === "password") {
        const user = [...this.users.values()].find((x) => x.email === body.email && x.password !== "" && x.password === body.password);
        if (!user) return json({ error: "invalid_grant", error_description: "Invalid login credentials" }, 400);
        if (!user.confirmed) return json({ error: "invalid_grant", error_code: "email_not_confirmed", error_description: "Email not confirmed" }, 400);
        return json(this.issueSession(user));
      }
      if (grant === "refresh_token") {
        const uid = this.refreshTokens.get(body.refresh_token!);
        if (!uid) return json({ error: "invalid_grant", error_description: "Invalid Refresh Token" }, 400);
        this.refreshTokens.delete(body.refresh_token!);
        return json(this.issueSession(this.users.get(uid)!, this.tokenAal.get(body.refresh_token!) ?? "aal1"));
      }
    }
    if (path === "/user") {
      const uid = this.userFromAuth(req);
      if (!uid) return json({ msg: "invalid JWT" }, 401);
      return json(this.publicUser(this.users.get(uid)!));
    }
    if (path === "/logout") return new Response(null, { status: 204 });
    return json({ msg: "not found" }, 404);
  }

  private userFromAuth(req: Request): string | null {
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
    return this.tokens.get(token) ?? null;
  }

  // ---------- RLS 相当 ----------
  private ownedShopIds(uid: string | null): Set<string> {
    const admin = new Set(this.orgMembers.filter((m) => m.user_id === uid && m.role !== "member").map((m) => m.org_id));
    return new Set(this.tables.shops.filter((s) => (s["org_id"] ? admin.has(String(s["org_id"])) : s["owner_id"] === uid)).map((s) => s["id"] as string));
  }

  /** 0024: member のショップごとの項目（owner / admin は ownedShopIds で全権） */
  private memberPerms(uid: string | null, shopId: unknown): string[] {
    if (!uid) return [];
    const shop = this.tables.shops.find((s) => s["id"] === shopId);
    return this.orgMemberShops.find((m) => m.user_id === uid && m.shop_id === shopId && m.org_id === shop?.["org_id"])?.perms ?? [];
  }

  /** 0025 の banto_store_perm / banto_store_visible */
  private storePerm(uid: string | null, storeId: unknown, perm: string): boolean {
    const st = this.tables.stores.find((x) => x["id"] === storeId);
    if (!st || !uid) return false;
    if (this.orgMembers.some((m) => m.org_id === st["org_id"] && m.user_id === uid && m.role !== "member")) return true;
    return this.orgMemberStores.some((m) => m.store_id === storeId && m.user_id === uid && m.org_id === st["org_id"] && m.perms.includes(perm));
  }

  private storeVisible(uid: string | null, st: Row): boolean {
    if (!uid) return false;
    if (this.storePerm(uid, st["id"], "tryon") || this.storePerm(uid, st["id"], "hours")) return true;
    return this.orgMemberShops.some((m) => m.org_id === st["org_id"] && m.user_id === uid && m.perms.includes("stores"));
  }

  /** 0191: 会員ごとの発行済みのクーポン（本物は banto_customer_coupon_grants、test/db/customer-coupon-grants.test.ts） */
  customerCouponGrants(shopId: string, customerId: string, limit: number, before: Row | null, orders: boolean): { items: Row[]; next: Row | null } {
    const n = Math.max(1, Math.min(Number(limit) || 50, 100));
    const key = (g: Row) => `${String(g["created_at"] ?? "")}|${String(g["id"])}`;
    const rows = this.tables.coupon_grants
      .filter((g) => g["shop_id"] === shopId && g["customer_id"] === customerId)
      .filter((g) => !before || key(g) < `${String(before["created_at"])}|${String(before["id"])}`)
      .sort((x, y) => (key(x) < key(y) ? 1 : -1));
    const now = new Date().toISOString();
    const items = rows.slice(0, n).map((g) => {
      const c = this.tables.coupon_campaigns.find((x) => x["id"] === g["campaign_id"]) ?? {};
      const ends = (c["ends_at"] as string | null | undefined) ?? null;
      const exp = (g["expires_at"] as string | null | undefined) ?? null;
      const state = g["status"] !== "available" ? g["status"] : c["active"] === false ? "inactive" : (exp && exp <= now) || (ends && ends <= now) ? "expired" : "available";
      const o = orders && (g["status"] === "used" || g["status"] === "held") && g["reservation_id"] ? this.tables.orders.find((x) => x["shop_id"] === shopId && x["reservation_id"] === g["reservation_id"]) : undefined;
      return {
        id: g["id"], code: g["code"], status: g["status"], state,
        campaign: { id: c["id"], name: c["name"], kind: c["kind"], value: c["value"], active: c["active"] !== false },
        expires_at: exp ?? ends, created_at: g["created_at"] ?? null, used_at: g["used_at"] ?? null,
        order: o ? { id: o["id"], number: o["number"] } : null,
      };
    });
    const last = rows.length > n ? items[n - 1]! : null;
    return { items, next: last ? { created_at: last["created_at"], id: last["id"] } : null };
  }

  private hasPerm(table: TableName, row: Row, uid: string | null): boolean {
    const perm = TABLE_PERM[table];
    const shopId = table === "shops" ? row["id"] : row["shop_id"];
    return perm !== undefined && this.memberPerms(uid, shopId).includes(perm);
  }

  /** メール通知プラグインの送信元（0057 の banto_member_mail_from） */
  private mailFrom(shopId: unknown): string | null {
    const ep = this.tables.hook_endpoints.find((e) => e["shop_id"] === shopId && e["enabled"] !== false && e["url"] === "https://banto.invalid/plugins/email_resend");
    const from = ((ep?.["settings"] ?? {}) as Row)["from"];
    return typeof from === "string" && from.trim() ? from.trim() : null;
  }

  private shopPublished(shopId: unknown): boolean {
    return this.tables.shops.some((s) => s["id"] === shopId && s["published"] === true);
  }

  private productPublished(productId: unknown): boolean {
    const p = this.tables.products.find((x) => x["id"] === productId);
    return Boolean(p && p["published"] === true && this.shopPublished(p["shop_id"]));
  }

  /** 0098: 匿名に見える商品（会員の条件の無い商品と buy の商品）。aud は見る会員が合う条件 */
  private productOpen(p: Row, aud: readonly string[] = []): boolean {
    return !p["audience_id"] || p["audience_mode"] === "buy" || aud.includes(String(p["audience_id"]));
  }
  private productGuestVisible(productId: unknown): boolean {
    const p = this.tables.products.find((x) => x["id"] === productId);
    return Boolean(p && this.productPublished(productId) && this.productOpen(p));
  }
  /** 0099: 会員価格（本物は banto_sku_member_price。カテゴリーの子孫は見ない簡略版）。aud が null ならゲスト向けのいちばん安いもの */
  private memberUnitPrice(skuId: unknown, aud: readonly string[] | null): { price: number; floor: number | null } {
    const k = this.tables.skus.find((x) => x["id"] === skuId);
    const base = Number(k?.["price_jpy"] ?? 0);
    const p = this.tables.products.find((x) => x["id"] === k?.["product_id"]);
    const shop = this.tables.shops.find((x) => x["id"] === k?.["shop_id"]);
    const on = (((shop?.["settings"] as Row | undefined)?.["modules"] as Row | undefined)?.["audiences"]) === true;
    if (!k || !p || !on) return { price: base, floor: null };
    const now = Date.now();
    const leafOk = (c: Row): boolean => {
      if (Array.isArray(c["any"])) return (c["any"] as Row[]).some(leafOk);
      if (Array.isArray(c["all"])) return (c["all"] as Row[]).every(leafOk);
      if (Array.isArray(c["category"])) return (c["category"] as string[]).some((x) => x === p["category_id"] || ((p["extra_category_ids"] ?? []) as string[]).includes(x));
      if (Array.isArray(c["tag"])) return (c["tag"] as string[]).some((x) => ((p["tags"] ?? []) as string[]).includes(x));
      if (Array.isArray(c["brand"])) return (c["brand"] as string[]).some((x) => String(p["brand"] ?? "").toLowerCase() === x.toLowerCase());
      return false;
    };
    // 0188: セール品（通常価格のある SKU）には exclude_sale の決まりを使わない
    const sale = k["compare_at_price_jpy"] !== null && k["compare_at_price_jpy"] !== undefined;
    const rules = this.tables.price_rules.filter((r) => r["shop_id"] === k["shop_id"] && r["enabled"] !== false && !(r["exclude_sale"] === true && sale)
      && (!r["starts_at"] || Date.parse(String(r["starts_at"])) <= now) && (!r["ends_at"] || Date.parse(String(r["ends_at"])) > now)
      && (((r["sku_ids"] ?? []) as string[]).includes(String(k["id"])) || ((r["product_ids"] ?? []) as string[]).includes(String(p["id"])) || (r["product_condition"] ? leafOk(r["product_condition"] as Row) : false)));
    const cand = (r: Row) => (r["price_jpy"] !== null && r["price_jpy"] !== undefined ? Number(r["price_jpy"]) : Math.floor((base * (100 - Number(r["percent_off"]))) / 100));
    const mine = aud ? rules.filter((r) => aud.includes(String(r["audience_id"]))).map(cand) : [];
    const all = rules.map(cand);
    const floor = all.length ? Math.min(...all) : null;
    return { price: Math.min(base, ...mine), floor: floor !== null && floor < base ? floor : null };
  }

  /** 0098: 会員の合う条件（セッションが生きていなければ空。表示用の条件は数えない） */
  private memberAudienceIds(args: Record<string, unknown>): string[] {
    if (!this.liveMemberSession(args["p_shop_id"], args["p_customer_id"], args["p_epoch"], args["p_session_id"], Date.now())) return [];
    return this.memberAudienceIdsFor(String(args["p_shop_id"]), String(args["p_customer_id"]));
  }
  private memberAudienceIdsFor(shopId: string, customerId: string): string[] {
    const args = { p_shop_id: shopId, p_customer_id: customerId };
    const c = this.tables.customers.find((x) => x["id"] === args["p_customer_id"] && x["shop_id"] === args["p_shop_id"]);
    const attrs = (c?.["attributes"] ?? {}) as Record<string, unknown>;
    return this.tables.audiences.filter((a) => a["shop_id"] === args["p_shop_id"] && !audienceDisplayOnly(a["condition"]) && audienceOk(a["condition"], { member: true, attrs })).map((a) => String(a["id"]));
  }

  /** SELECT の可視性（ポリシーの using 相当） */
  private visible(table: TableName, row: Row, uid: string | null): boolean {
    // 0051: 監査ログは組織の owner / admin だけ
    if (table === "audit_log") return Boolean(uid) && this.orgMembers.some((m) => m.org_id === row["org_id"] && m.user_id === uid && m.role !== "member");
    if (uid && this.ownedShopIds(uid).has(row["shop_id"] as string)) return true;
    if (this.hasPerm(table, row, uid)) return true;
    if (table === "shops" && this.memberPerms(uid, row["id"]).length > 0) return true;
    if (table === "shops" && uid && this.ownedShopIds(uid).has(row["id"] as string)) return true;
    if (table === "shops") return row["published"] === true;
    if (table === "products") return row["published"] === true && this.shopPublished(row["shop_id"]) && this.productOpen(row);
    if (table === "categories") return this.shopPublished(row["shop_id"]);
    if (table === "pages") return this.pageLive(row) && this.shopPublished(row["shop_id"]) && !row["audience_id"];
    if (table === "blogs") return this.shopPublished(row["shop_id"]);
    if (table === "articles") return this.pageLive(row) && Boolean(row["published_at"]) && this.shopPublished(row["shop_id"]) && !row["audience_id"];
    if (table === "stores") return this.storeVisible(uid, row);
    if (table === "tryon_requests") return this.storePerm(uid, row["store_id"], "tryon");
    if (table === "tryon_items") return this.tables.tryon_requests.some((r) => r["id"] === row["request_id"] && this.storePerm(uid, r["store_id"], "tryon"));
    if (table === "skus" || table === "product_images") return this.productGuestVisible(row["product_id"]);
    if (table === "inventory") {
      // 0089: anon は在庫の数を読めない（product_public_stock で 0〜99 の段階値を引く）
      if (this.appliedMigrations.includes("0089_security_hardening_3")) return false;
      const sku = this.tables.skus.find((k) => k["id"] === row["sku_id"]);
      return Boolean(sku && this.productPublished(sku["product_id"]));
    }
    return false; // customers / orders / order_items / reservations は owner のみ（上で判定済み）
  }

  /** INSERT / UPDATE の with check 相当（owner のみ） */
  private writable(table: TableName, row: Row, uid: string | null, op: "insert" | "update" | "delete" = "insert"): boolean {
    if (!uid) return false;
    if (table === "audit_log") return false; // 書くのは DB のトリガーだけ（0051）
    if (table === "theme_versions") return false; // 書くのは theme_* の関数だけ（0071）
    if (table === "page_revisions" || table === "article_revisions") return false; // 書くのはトリガーだけ（0080・0081）
    // 0089: ページ・ブログ・記事の物理削除は運営者の JWT からできない（ブログは blog_delete、ページ・記事は Cron の purge だけ）
    if (op === "delete" && (table === "pages" || table === "blogs" || table === "articles") && this.appliedMigrations.includes("0089_security_hardening_3")) return false;
    if (table === "shops") {
      if (op === "insert") return this.orgMembers.some((m) => m.user_id === uid && m.role !== "member");
      return this.ownedShopIds(uid).has(row["id"] as string) || (op === "update" && this.hasPerm(table, row, uid));
    }
    if (table === "stores") return this.orgMembers.some((m) => m.org_id === row["org_id"] && m.user_id === uid && m.role !== "member");
    if (table === "shop_stores") {
      const sh = this.tables.shops.find((x) => x["id"] === row["shop_id"]);
      const st = this.tables.stores.find((x) => x["id"] === row["store_id"]);
      if (!sh || !st || sh["org_id"] !== st["org_id"]) return false;
    }
    if (this.hasPerm(table, row, uid) && !["inventory", "order_items", "reservations", "hook_deliveries", "coupon_redemptions", "coupon_grants", "tryon_requests", "tryon_items", "inquiries", "inquiry_messages"].includes(table)) {
      if (table === "customers") return op === "delete";
      if (table === "orders") return op === "update";
      if (table === "api_tokens") return row["owner_id"] === uid;
      return true;
    }
    if (table === "orders") return op === "update" && this.ownedShopIds(uid).has(row["shop_id"] as string);
    if (table === "inventory" || table === "order_items" || table === "reservations" || table === "hook_deliveries" || table === "coupon_redemptions" || table === "coupon_grants" || table === "tryon_requests" || table === "tryon_items" || table === "inquiries" || table === "inquiry_messages") return false;
    if (table === "api_tokens") return this.ownedShopIds(uid).has(row["shop_id"] as string) && row["owner_id"] === uid;
    // 会員の読み書きは service_role の member_* RPC だけ（0012）。owner は削除だけ
    if (table === "customers") return op === "delete" && this.ownedShopIds(uid).has(row["shop_id"] as string);
    return this.ownedShopIds(uid).has(row["shop_id"] as string);
  }

  /** 一意制約に当たれば、その制約の名前（PostgreSQL のエラーの文に入る。shops.domain は shops_domain_key）。当たらなければ null */
  private uniqueViolation(table: TableName, row: Row, excludeId?: unknown): string | null {
    for (const cols of UNIQUE[table] ?? []) {
      // PostgreSQL と同じく null 同士は重複にしない（shops.domain 等）
      if (cols.some((c) => row[c] === null || row[c] === undefined)) continue;
      // 0080: ページの URL の名前の一意はゴミ箱の外だけ
      if ((table === "pages" || table === "articles") && row["deleted_at"]) continue;
      if (this.tables[table].some((r) => !((table === "pages" || table === "articles") && r["deleted_at"]) && r["id"] !== excludeId && cols.every((c) => r[c] === row[c]))) return `${table}_${cols.join("_")}_key`;
    }
    return null;
  }

  private isService(req: Request): boolean {
    const auth = req.headers.get("authorization") ?? "";
    // 今までのキー: Bearer に service_role の JWT。新しいキー: Bearer なしで apikey が sb_secret_（入口が service_role として通す）
    if (auth === `Bearer ${this.serviceRoleKey}`) return true;
    return auth === "" && this.serviceRoleKey.startsWith("sb_secret_") && req.headers.get("apikey") === this.serviceRoleKey;
  }

  private async rest(req: Request, u: URL): Promise<Response> {
    const service = this.isService(req);
    const uid = this.userFromAuth(req); // null = anon
    const path = u.pathname.replace("/rest/v1/", "");
    // 0054: PostgREST のリクエストの前の関数（banto_pre_request）。運営者の aal1 の JWT を止める
    this.currentAal = this.tokenAal.get((req.headers.get("authorization") ?? "").replace(/^Bearer /, "")) ?? "aal1";
    if (uid && !service && this.migrationsApplied) {
      const state = this.mfaState(uid, this.currentAal);
      if (state !== "ok") return json({ code: "42501", message: `mfa_required:${state}`, details: null, hint: null }, 403);
    }
    const filters: [string, string][] = [];
    const inFilters: [string, Set<string>][] = [];
    const containsFilters: [string, string[]][] = [];
    // jsonb の @>（DbClient の jsonContains、記事の項目 0117）
    const jsonFilters: [string, Record<string, unknown>][] = [];
    for (const [k, v] of u.searchParams) {
      if (["select", "order", "limit", "offset"].includes(k)) continue;
      if (v.startsWith("eq.")) filters.push([k, v.slice(3)]);
      else if (v === "is.null") filters.push([k, "\u0000null"]);
      else if (v.startsWith("in.(") && v.endsWith(")")) inFilters.push([k, new Set(parseInList(v.slice(4, -1)))]);
      else if (v.startsWith("cs.{\"") && /^cs\.\{"[^"]*":/.test(v)) jsonFilters.push([k, JSON.parse(v.slice(3)) as Record<string, unknown>]);
      else if (v.startsWith("cs.{") && v.endsWith("}")) containsFilters.push([k, parseInList(v.slice(4, -1))]);
    }
    // 条件の木（DbClient の where → and=(…)）
    const tree = u.searchParams.get("and");
    const logic = tree ? parseLogic(`and${tree}`) : null;
    const matches = (row: Row) =>
      filters.every(([k, v]) => (v === "\u0000null" ? row[k] === null : String(row[k]) === v)) && inFilters.every(([k, vs]) => vs.has(String(jsonPathValue(row, k)))) && containsFilters.every(([k, vs]) => vs.every((x) => ((row[k] as unknown[] | undefined) ?? []).includes(x))) && jsonFilters.every(([k, o]) => jsonContainsFake((row[k] ?? {}) as Record<string, unknown>, o)) && (!logic || evalLogic(logic, row));

    if (path.startsWith("rpc/")) {
      const fn = path.slice(4);
      if (!this.migrationsApplied) return json({ code: "PGRST202", message: `Could not find the function public.${fn} in the schema cache`, hint: null, details: null }, 404);
      const args = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      return service ? this.serviceRpc(fn, args) : this.rpc(fn, args, uid);
    }
    if (!this.migrationsApplied) return json({ code: "PGRST205", message: `Could not find the table 'public.${path}' in the schema cache` }, 404);

    if (path === "owners") {
      if (req.method === "GET") return json([...this.owners].filter((o) => o === uid).map((id) => ({ id })).filter(matches));
      if (req.method === "POST") {
        const rows = (await req.json()) as { id: string }[];
        for (const r of rows) {
          if (!uid || r.id !== uid || this.owners.size > 0 || this.orgMembers.length > 0 || this.tables.shops.length > 0) return rlsError("owners");
          this.owners.add(r.id);
          this.ownerOrg(r.id);
        }
        return json(rows, 201);
      }
    }
    if ((path === "org_members" || path === "organizations" || path === "org_invitations")) {
      const admin = (org: unknown) => this.orgMembers.some((m) => m.org_id === org && m.user_id === uid && m.role !== "member");
      if (path === "org_members" && req.method === "GET") return json(this.orgMembers.filter((m) => m.user_id === uid || admin(m.org_id)).filter(matches));
      if (path === "organizations" && req.method === "GET") return json(this.organizations.filter((o) => this.orgMembers.some((m) => m.org_id === o["id"] && m.user_id === uid)).filter(matches));
      if (path === "organizations" && req.method === "PATCH") {
        const values = (await req.json()) as Row;
        const hit = this.organizations.filter((o) => admin(o["id"]) && matches(o));
        for (const o of hit) Object.assign(o, values);
        return json(hit);
      }
      if (path === "org_invitations" && req.method === "GET") return json(this.orgInvitations.filter((i) => admin(i["org_id"])).filter(matches));
      return rlsError(path);
    }
    if (path === "banto_site_settings" && req.method === "GET") {
      if (uid && this.orgMembers.some((m) => m.user_id === uid && m.role !== "member")) return json([{ settings: this.siteSettings }]);
      return json([]);
    }
    if (path === "banto_migrations" && req.method === "GET") {
      if (uid && this.orgMembers.some((m) => m.user_id === uid && m.role !== "member")) return json(this.appliedMigrations.map((version) => ({ version })));
      return json([]);
    }

    const table = path as TableName;
    if (!(table in this.tables)) return json({ code: "PGRST205", message: `Could not find the table 'public.${path}'` }, 404);
    const rows = this.tables[table];

    if (req.method === "GET") {
      // 0025: 実店舗の表は購入者（anon）に読ませない（お客様の画面は shop_store_list）
      if ((table === "stores" || table === "shop_stores") && !service && !uid) return json({ code: "42501", message: `permission denied for table ${table}` }, 401);
      let out = rows.filter((r) => (service || this.visible(table, r, uid)) && matches(r));
      const order = u.searchParams.get("order");
      if (order) {
        // created_at.desc,id.desc のような複数の列（同じ値なら次の列で）
        const keys = order.split(",").map((part) => part.split(".") as [string, string | undefined, string | undefined]);
        // 列は jsonb の 1 段の鍵（fields->>starts）も。.nullslast は値の無い行を後ろへ（0124）
        const colValue = (r: Row, col: string): unknown => {
          const [base, key] = col.split("->>") as [string, string | undefined];
          if (key === undefined) return r[base];
          const o = r[base];
          const v = o && typeof o === "object" ? (o as Row)[key] : undefined;
          return v === undefined || v === null ? null : typeof v === "string" ? v : JSON.stringify(v);
        };
        out = [...out].sort((a, b) => {
          for (const [col, dir, nulls] of keys) {
            const av = colValue(a, col), bv = colValue(b, col);
            if (nulls === "nullslast" && (av === null) !== (bv === null)) return av === null ? 1 : -1;
            if (typeof av === "number" && typeof bv === "number") {
              if (av !== bv) return (av < bv ? -1 : 1) * (dir === "desc" ? -1 : 1);
              continue;
            }
            const x = String(av), y = String(bv);
            if (x !== y) return (x < y ? -1 : 1) * (dir === "desc" ? -1 : 1);
          }
          return 0;
        });
      }
      const offset = Number(u.searchParams.get("offset") ?? 0);
      const limit = u.searchParams.get("limit");
      const total = out.length;
      // PostgREST の max_rows（Supabase の既定 1,000）: limit を大きくしても 1 回に返すのはそこまで
      out = out.slice(offset, offset + Math.min(limit ? Number(limit) : FAKE_MAX_ROWS, FAKE_MAX_ROWS));
      // PostgREST の埋め込み: skus の inventory(available)（一対一。src/routes/admin/products.tsx の商品の CSV）
      if (table === "skus" && (u.searchParams.get("select") ?? "").includes("inventory(")) {
        out = out.map((k) => {
          const inv = this.tables.inventory.find((i) => i["sku_id"] === k["id"]);
          return { ...k, inventory: inv ? { available: inv["available"] } : null };
        });
      }
      // Prefer: count=exact（DbClient の count）
      if ((req.headers.get("prefer") ?? "").includes("count=exact")) {
        const res = json(out);
        res.headers.set("content-range", `*/${total}`);
        return res;
      }
      return json(out);
    }
    if (req.method === "POST") {
      const incoming = (await req.json()) as Row[];
      const created: Row[] = [];
      for (const r of incoming) {
        if (!this.writable(table, r, uid)) return rlsError(table);
        const dup = this.uniqueViolation(table, r);
        if (dup) return json({ code: "23505", message: `duplicate key value violates unique constraint "${dup}"` }, 409);
        if (table === "shops" || table === "products" || table === "customers") {
          const hit = this.planLimitHit(table);
          if (hit) return hit;
        }
        const row: Row = { id: `${table}-${++this.seq}`, created_at: this.now(), updated_at: this.now(), published: false, ...r };
        if (table === "shops") Object.assign(row, { legal_notice: null, privacy_policy: null, return_policy: null, stripe_account_id: null, settings: {}, ...r });
        if (table === "shops" && !row["org_id"]) {
          row["org_id"] = this.orgMembers.find((m) => m.user_id === uid && m.role !== "member")?.org_id ?? null;
          if (row["owner_id"] && !this.owners.has(String(row["owner_id"]))) row["owner_id"] = null;
        }
        if (table === "products" && (row["option_axes"] === undefined || row["option_axes"] === null) && !row["option_axes_custom"]) row["option_axes"] = this.resolveAxes(String(row["shop_id"]), (row["category_id"] as string | null) ?? null);
        if (table === "skus") {
          const bad = this.axesViolation(row);
          if (bad) return json({ code: "P0001", message: bad }, 400);
        }
        if (table === "skus") this.tables.inventory.push({ sku_id: row["id"], shop_id: row["shop_id"], available: 0, updated_at: this.now() });
        if (table === "pages") {
          // 0079 の既定値と CHECK（本物は test/db/pages.test.ts）
          Object.assign(row, { body: "", seo_title: null, seo_description: null, template_suffix: null, nav: "none", sort_order: 0, is_part: false, ...r });
          // 0122: 部品のページはメニューに出さない
          if (row["is_part"] === true) row["nav"] = "none";
          if (!pageHandleOk(String(row["handle"]))) return json({ code: "23514", message: 'new row for relation "pages" violates check constraint "pages_handle_check"' }, 400);
          if (this.tables.pages.filter((x) => x["shop_id"] === row["shop_id"]).length >= 100) return json({ code: "P0001", message: "pages_full" }, 400);
        }
        if (table === "articles") {
          // 0081 の既定値と形（本物は test/db/blog.test.ts）
          Object.assign(row, { body: "", excerpt: null, tags: [], image_url: null, author: null, seo_title: null, seo_description: null, template_suffix: null, published: false, published_at: null, deleted_at: null, ...r });
          if (!this.tables.blogs.some((b) => b["id"] === row["blog_id"] && b["shop_id"] === row["shop_id"])) return json({ code: "23514", message: "article_blog_mismatch" }, 400);
          this.articleShape(row);
          this.articlePosition(row);
          if (this.appliedMigrations.includes("0117_article_fields")) {
            row["fields"] ??= {};
            const bad = this.articleFieldsNorm(row);
            if (bad) return json({ code: "22023", message: bad }, 400);
          }
        }
        if (table === "blogs") {
          Object.assign(row, { description: null, seo_title: null, seo_description: null, template_suffix: null, nav: "none", sort_order: 0, ...this.blogOrderDefaults(), ...r });
          if ("article_order" in row && !["new", "title", "manual"].includes(String(row["article_order"]))) return json({ code: "23514", message: 'new row for relation "blogs" violates check constraint "blogs_article_order_check"' }, 400);
        }
        if (table === "product_images" && !Object.keys((row["options"] as Row | undefined) ?? {}).length) {
          row["options"] = this.imageHints.find((h) => h.product_id === row["product_id"] && String(row["storage_key"]).includes(h.tag))?.options ?? {};
        }
        rows.push(row);
        created.push(row);
      }
      return json(created, 201);
    }
    if (req.method === "PATCH") {
      const values = (await req.json()) as Row;
      const targets = rows.filter((r) => this.visible(table, r, uid) && this.writable(table, r, uid, "update") && matches(r));
      const updated: Row[] = [];
      for (const r of targets) {
        const next: Row = { ...r, ...values, updated_at: this.now() };
        if (!this.writable(table, next, uid, "update")) return rlsError(table);
        if (table === "shops" && next["published"] === true && !(next["legal_notice"] && next["privacy_policy"] && next["return_policy"])) {
          return json({ code: "23514", message: 'new row for relation "shops" violates check constraint "shops_publish_requires_legal"' }, 400);
        }
        const dup = this.uniqueViolation(table, next, r["id"]);
        if (dup) return json({ code: "23505", message: `duplicate key value violates unique constraint "${dup}"` }, 409);
        // 0065 の守り（規則は test/db/sku-option-axes.test.ts）
        if (table === "skus" && "options" in values) {
          const bad = this.axesViolation(next);
          if (bad) return json({ code: "P0001", message: bad }, 400);
        }
        if (table === "products" && "option_axes" in values && Array.isArray(next["option_axes"]) && JSON.stringify(next["option_axes"]) !== JSON.stringify(r["option_axes"])) {
          const bad = this.productAxesViolation(String(r["id"]), next["option_axes"] as Row[]);
          if (bad) return json({ code: "P0001", message: bad }, 400);
        }
        // 0080: タイトルか本文が変わったら前の版を残す（20 まで）
        if (table === "articles") this.articleShape(next);
        if (table === "articles" && "fields" in values) {
          const bad = this.articleFieldsNorm(next);
          if (bad) return json({ code: "22023", message: bad }, 400);
        }
        if (table === "articles" && (next["title"] !== r["title"] || next["body"] !== r["body"])) {
          this.tables.article_revisions.push({ id: fakeUuid(++this.seq), shop_id: r["shop_id"], article_id: r["id"], title: r["title"], body: r["body"], created_by: uid, created_at: this.now() });
        }
        if (table === "pages" && next["is_part"] === true) next["nav"] = "none";
        if (table === "pages" && (next["title"] !== r["title"] || next["body"] !== r["body"])) {
          this.tables.page_revisions.push({ id: fakeUuid(++this.seq), shop_id: r["shop_id"], page_id: r["id"], title: r["title"], body: r["body"], created_by: uid, created_at: this.now() });
          const mine = this.tables.page_revisions.filter((x) => x["page_id"] === r["id"]);
          for (const old of mine.slice(0, Math.max(0, mine.length - 20))) this.tables.page_revisions.splice(this.tables.page_revisions.indexOf(old), 1);
        }
        Object.assign(r, next);
        updated.push(r);
      }
      return json(updated);
    }
    if (req.method === "DELETE") {
      const targets = rows.filter((r) => this.visible(table, r, uid) && this.writable(table, r, uid, "delete") && matches(r));
      for (const r of targets) this.cascadeDelete(table, r);
      return new Response(null, { status: 204 });
    }
    return json({ message: "method not allowed" }, 405);
  }

  /** 0065: 主カテゴリーから上へ、無ければショップの軸 */
  resolveAxes(shopId: string, categoryId: string | null): unknown {
    let cur = categoryId ? this.tables.categories.find((c) => c["id"] === categoryId && c["shop_id"] === shopId) : undefined;
    for (let i = 0; cur && i < 10; i++) {
      if (cur["option_axes"] !== undefined && cur["option_axes"] !== null) return cur["option_axes"];
      const parent = cur["parent_id"];
      cur = parent ? this.tables.categories.find((c) => c["id"] === parent) : undefined;
    }
    return this.tables.shops.find((x) => x["id"] === shopId)?.["option_axes"] ?? null;
  }

  private static fits(options: unknown, axes: Row[]): boolean {
    const o = (options ?? {}) as Record<string, unknown>;
    const keys = Object.keys(o).sort();
    const want = axes.map((a) => String(a["key"])).sort();
    return keys.length === want.length && keys.every((k, i) => k === want[i]) && Object.values(o).every((v) => String(v ?? "").trim() !== "");
  }

  private static sameOptions(a: unknown, b: unknown): boolean {
    const norm = (o: unknown) => JSON.stringify(Object.entries((o ?? {}) as Record<string, unknown>).sort());
    return norm(a) === norm(b);
  }

  /** SKU の行が商品の軸に合わなければエラーの文 */
  private axesViolation(sku: Row): string | null {
    const axes = this.tables.products.find((p) => p["id"] === sku["product_id"])?.["option_axes"];
    if (!Array.isArray(axes)) return null;
    if (!FakeSupabase.fits(sku["options"], axes as Row[])) return "option_axes_mismatch";
    if (axes.length > 0 && this.tables.skus.some((k) => k["product_id"] === sku["product_id"] && k["id"] !== sku["id"] && FakeSupabase.sameOptions(k["options"], sku["options"]))) return "option_combination_exists";
    return null;
  }

  private productAxesViolation(productId: string, axes: Row[]): string | null {
    const skus = this.tables.skus.filter((k) => k["product_id"] === productId);
    if (skus.some((k) => !FakeSupabase.fits(k["options"], axes))) return "option_axes_mismatch";
    if (axes.length > 0 && skus.some((k, i) => skus.some((o, j) => j > i && FakeSupabase.sameOptions(k["options"], o["options"])))) return "option_combination_exists";
    return null;
  }

  private cascadeDelete(table: TableName, row: Row) {
    const remove = (t: TableName, pred: (r: Row) => boolean) => {
      this.tables[t] = this.tables[t].filter((r) => !pred(r));
    };
    const id = row["id"];
    remove(table, (r) => r === row);
    if (table === "products") {
      for (const sku of this.tables.skus.filter((k) => k["product_id"] === id)) this.cascadeDelete("skus", sku);
      remove("product_images", (r) => r["product_id"] === id);
    }
    if (table === "skus") remove("inventory", (r) => r["sku_id"] === id);
    if (table === "blogs") remove("articles", (r) => r["blog_id"] === id);
    // 0084・0088: 連携を消すとトークン・拡張データ・接続も消える（外す）
    if (table === "hook_endpoints") {
      remove("api_tokens", (r) => r["endpoint_id"] === id);
      remove("app_data", (r) => r["endpoint_id"] === id);
      remove("app_connections", (r) => r["endpoint_id"] === id);
    }
  }

  /** 0024 の org_* / banto_* の関数（規則は test/db/organizations.test.ts で裏取り済みのものを最小限） */
  private orgRpc(fn: string, args: Record<string, unknown>, uid: string | null): Response | null {
    const ALL = ["catalog", "orders", "orders_cancel", "customers", "marketing", "reports", "stores", "settings", "integrations", "support", "design", "content", "apps"];
    const role = (org: unknown) => this.orgMembers.find((m) => m.org_id === org && m.user_id === uid)?.role ?? null;
    const isAdmin = (org: unknown) => ["owner", "admin"].includes(role(org) ?? "");
    const err = (message: string) => json({ code: "P0001", message }, 400);
    const setShops = (org: string, user: string, shops: unknown) => {
      for (let i = this.orgMemberShops.length - 1; i >= 0; i--) if (this.orgMemberShops[i]!.org_id === org && this.orgMemberShops[i]!.user_id === user) this.orgMemberShops.splice(i, 1);
      for (let i = this.orgMemberStores.length - 1; i >= 0; i--) if (this.orgMemberStores[i]!.org_id === org && this.orgMemberStores[i]!.user_id === user) this.orgMemberStores.splice(i, 1);
      for (const e of (Array.isArray(shops) ? shops : []) as { shop_id?: string; store_id?: string; perms: string[] }[]) {
        if (e.store_id) {
          if (this.tables.stores.some((x) => x["id"] === e.store_id && x["org_id"] === org)) this.orgMemberStores.push({ org_id: org, user_id: user, store_id: e.store_id, perms: [...new Set((e.perms ?? []).filter((p) => p === "tryon" || p === "hours"))] });
          continue;
        }
        if (!this.tables.shops.some((s) => s["id"] === e.shop_id && s["org_id"] === org)) continue;
        this.orgMemberShops.push({ org_id: org, user_id: user, shop_id: e.shop_id!, perms: [...new Set((e.perms ?? []).filter((p) => ALL.includes(p)))] });
      }
    };
    const guard = (org: unknown, target: string | null, current: string | null) => {
      if (!isAdmin(org)) return "org_not_found";
      if (role(org) !== "owner" && (target === "owner" || current === "owner")) return "owner_only";
      return null;
    };
    switch (fn) {
      // 0086: 編集の画面に出すプラグインのブロック（有効・名前のある連携のマニフェストの blocks だけ）
      case "shop_app_blocks":
        return json(
          this.tables.hook_endpoints
            .filter((e) => e["shop_id"] === args["p_shop_id"] && e["enabled"] !== false && e["app_handle"] && Array.isArray((e["manifest"] as Row | null)?.["blocks"]) && ((e["manifest"] as Row)["blocks"] as unknown[]).length > 0)
            .map((e) => ({ app: e["app_handle"], name: e["name"], blocks: (e["manifest"] as Row)["blocks"] })),
        );
      case "banto_admin_shop": {
        const s = this.tables.shops.find((x) => x["id"] === args["p_shop_id"]);
        if (!s) return json(null);
        if (this.ownedShopIds(uid).has(String(s["id"]))) return json({ shop: s, role: role(s["org_id"]) ?? "owner", perms: ALL });
        const perms = this.memberPerms(uid, s["id"]);
        return json(perms.length > 0 ? { shop: s, role: "member", perms } : null);
      }
      case "banto_my_shops":
        return json(
          this.tables.shops
            .map((s) => ({ s, perms: this.ownedShopIds(uid).has(String(s["id"])) ? ALL : this.memberPerms(uid, s["id"]) }))
            .filter((x) => x.perms.length > 0)
            .map(({ s, perms }) => ({ id: s["id"], slug: s["slug"], name: s["name"], published: s["published"], org_id: s["org_id"], perms })),
        );
      case "org_members_list":
        if (!isAdmin(args["p_org_id"])) return json({ code: "42501", message: "org_not_found" }, 403);
        return json(
          this.orgMembers
            .filter((m) => m.org_id === args["p_org_id"])
            .map((m) => ({ ...m, email: this.users.get(m.user_id)?.email, shops: this.orgMemberShops.filter((x) => x.org_id === m.org_id && x.user_id === m.user_id).map((x) => ({ shop_id: x.shop_id, perms: x.perms })), stores: this.orgMemberStores.filter((x) => x.org_id === m.org_id && x.user_id === m.user_id).map((x) => ({ store_id: x.store_id, perms: x.perms })) })),
        );
      case "org_invite": {
        const org = String(args["p_org_id"]);
        const email = String(args["p_email"] ?? "").trim().toLowerCase();
        const g = guard(org, String(args["p_role"]), null);
        if (g) return err(g);
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err("invalid_email");
        if (this.orgMembers.some((m) => m.org_id === org && this.users.get(m.user_id)?.email === email)) return err("already_member");
        {
          const limitHit = this.planLimitHit("mail_per_day"); // 0053
          if (limitHit) return limitHit;
        }
        for (let i = this.orgInvitations.length - 1; i >= 0; i--) if (this.orgInvitations[i]!["org_id"] === org && this.orgInvitations[i]!["email"] === email && this.orgInvitations[i]!["accepted_at"] == null) this.orgInvitations.splice(i, 1);
        const id = `inv-${++this.seq}`;
        this.orgInvitations.push({ id, org_id: org, email, role: args["p_role"], shops: args["p_role"] === "member" ? args["p_shops"] : [], token_hash: args["p_token_hash"], expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(), accepted_at: null, created_at: this.now() });
        const from = this.tables.hook_endpoints.find((e) => e["enabled"] === true && e["url"] === "https://banto.invalid/plugins/email_resend" && this.tables.shops.some((s) => s["id"] === e["shop_id"] && s["org_id"] === org) && (e["settings"] as Row | undefined)?.["from"]);
        return json({ id, mail_from: from ? String((from["settings"] as Row)["from"]) : null });
      }
      case "org_invitation_revoke": {
        const i = this.orgInvitations.find((x) => x["id"] === args["p_invitation_id"] && x["org_id"] === args["p_org_id"]);
        const g = guard(args["p_org_id"], i ? String(i["role"]) : null, null);
        if (g) return err(g);
        if (i && i["accepted_at"] == null) this.orgInvitations.splice(this.orgInvitations.indexOf(i), 1);
        return json(null);
      }
      case "org_invitation_accept": {
        if (!uid) return json({ code: "42501", message: "login_required" }, 403);
        const i = this.orgInvitations.find((x) => x["token_hash"] === args["p_token_hash"]);
        if (!i || i["accepted_at"] != null || String(i["expires_at"]) <= this.now()) return err("invitation_invalid");
        if (i["email"] !== this.users.get(uid)?.email) return err("invitation_email_mismatch");
        const org = String(i["org_id"]);
        if (!this.orgMembers.some((m) => m.org_id === org && m.user_id === uid)) {
          const limitHit = this.planLimitHit("members");
          if (limitHit) return limitHit;
          this.orgMembers.push({ org_id: org, user_id: uid, role: i["role"] as "owner" | "admin" | "member", created_at: this.now() });
        }
        if (i["role"] === "member") setShops(org, uid, i["shops"]);
        i["accepted_at"] = this.now();
        return json(org);
      }
      case "org_member_set": {
        const org = String(args["p_org_id"]);
        const m = this.orgMembers.find((x) => x.org_id === org && x.user_id === args["p_user_id"]);
        if (!m) return err("member_not_found");
        const next = String(args["p_role"]);
        const g = guard(org, next, m.role);
        if (g) return err(g);
        if (m.role === "owner" && next !== "owner" && this.orgMembers.filter((x) => x.org_id === org && x.role === "owner").length <= 1) return err("last_owner");
        m.role = next as "owner" | "admin" | "member";
        setShops(org, m.user_id, next === "member" ? args["p_shops"] : []);
        return json(null);
      }
      case "tryon_store_shops": {
        if (!this.storePerm(uid, args["p_store_id"], "tryon")) return json([]);
        const st = this.tables.stores.find((x) => x["id"] === args["p_store_id"]);
        return json(
          this.tables.shops
            .filter((s) => s["org_id"] === st?.["org_id"] && (this.tables.shop_stores.some((l) => l["shop_id"] === s["id"] && l["store_id"] === st?.["id"]) || this.tables.tryon_requests.some((r) => r["shop_id"] === s["id"] && r["store_id"] === st?.["id"])))
            .map((s) => ({ id: s["id"], name: s["name"] })),
        );
      }
      case "banto_my_stores":
        return json(this.orgMemberStores.filter((m) => m.user_id === uid && m.perms.length > 0).map((m) => ({ id: m.store_id, org_id: m.org_id, name: this.tables.stores.find((x) => x["id"] === m.store_id)?.["name"], perms: m.perms })));
      case "store_set_hours": {
        if (!this.storePerm(uid, args["p_store_id"], "hours")) return json({ code: "42501", message: "store_not_found" }, 403);
        const st = this.tables.stores.find((x) => x["id"] === args["p_store_id"])!;
        Object.assign(st, { hours: args["p_hours"], special_days: args["p_special_days"] });
        return json(true);
      }
      case "stores_set_special_days": {
        const days = args["p_days"] as Row[];
        const dates = new Set(days.map((d) => String(d["date"])));
        let n = 0;
        for (const st of this.tables.stores.filter((x) => x["org_id"] === args["p_org_id"] && (args["p_store_ids"] as string[]).includes(String(x["id"])))) {
          if (!this.storePerm(uid, st["id"], "hours")) continue;
          const keep = ((st["special_days"] as Row[]) ?? []).filter((d) => !dates.has(String(d["date"])));
          const add = days.filter((d) => d["remove"] !== true).map(({ remove: _r, ...d }) => d);
          st["special_days"] = [...keep, ...add].sort((a, b) => (String(a["date"]) < String(b["date"]) ? -1 : 1));
          n++;
        }
        return json(n);
      }
      case "admin_item_media": {
        const shopId = args["p_shop_id"];
        const ok = this.ownedShopIds(uid).has(String(shopId)) || this.memberPerms(uid, shopId).includes("orders") || this.memberPerms(uid, shopId).includes("stores")
          || this.tables.shop_stores.some((x) => x["shop_id"] === shopId && this.storePerm(uid, x["store_id"], "tryon"));
        if (!ok) return json(null);
        const sh = this.tables.shops.find((x) => x["id"] === shopId);
        const images = (sh?.["settings"] as Row | undefined)?.["admin_item_images"] === true;
        const ids = (args["p_sku_ids"] as string[]) ?? [];
        const items = this.tables.skus.filter((k) => k["shop_id"] === shopId && ids.includes(String(k["id"]))).map((k) => ({
          sku_id: k["id"], product_name: this.tables.products.find((p) => p["id"] === k["product_id"])?.["name"] ?? null, options: k["options"] ?? {},
          ...(images ? { image_candidates: this.tables.product_images.filter((i) => i["product_id"] === k["product_id"]).sort((a, b) => Number(a["sort_order"] ?? 0) - Number(b["sort_order"] ?? 0)).map((i) => ({ options: i["options"] ?? {}, storage_key: i["storage_key"], thumb_key: i["thumb_key"] ?? null })) } : {}),
        }));
        return json({ images, items });
      }
      case "tryon_request_detail": {
        const r = this.tables.tryon_requests.find((x) => x["id"] === args["p_request_id"]);
        if (!r) return json(null);
        const shopPerm = this.ownedShopIds(uid).has(String(r["shop_id"])) || this.memberPerms(uid, r["shop_id"]).includes("stores");
        if (!shopPerm && !this.storePerm(uid, r["store_id"], "tryon")) return json(null);
        const st = this.tables.stores.find((x) => x["id"] === r["store_id"]);
        const sh = this.tables.shops.find((x) => x["id"] === r["shop_id"])!;
        const items = this.tables.tryon_items.filter((x) => x["request_id"] === r["id"]).map((it) => {
          const sku = this.tables.skus.find((k) => k["id"] === it["sku_id"]);
          return { sku_id: it["sku_id"], code: sku?.["code"] ?? null, product: this.tables.products.find((p) => p["id"] === sku?.["product_id"])?.["name"] ?? null, sku: sku?.["name"] ?? null, qty: it["qty"], unit_price_jpy: it["unit_price_jpy"] };
        });
        return json({ request: r, store: st ? { id: st["id"], name: st["name"], hours: st["hours"], special_days: st["special_days"] } : null, shop: { id: sh["id"], name: sh["name"], settings: { store_tryon: (sh["settings"] as Row | undefined)?.["store_tryon"] ?? null } }, can_restock: shopPerm, items });
      }
      case "org_member_remove": {
        const org = String(args["p_org_id"]);
        const m = this.orgMembers.find((x) => x.org_id === org && x.user_id === args["p_user_id"]);
        if (!m) return err("member_not_found");
        const g = guard(org, null, m.role);
        if (g) return err(g);
        if (m.role === "owner" && this.orgMembers.filter((x) => x.org_id === org && x.role === "owner").length <= 1) return err("last_owner");
        this.orgMembers.splice(this.orgMembers.indexOf(m), 1);
        setShops(org, m.user_id, []);
        return json(null);
      }
    }
    return null;
  }

  /** Cron ハートビート（0006）。null = 一度も記録なし */
  heartbeats = new Map<string, number>();
  /** お問い合わせの添付の後始末の待ち（置き場のキー。inquiry_attachment_trash_claim / _done） */
  inquiryTrash: string[] = [];

  /** 0058 の list_price_jpy / list_compare_at_jpy（いちばん安い SKU。同額なら作成順・id 順） */
  private listPrice(productId: unknown): { price: number | null; compareAt: number | null } {
    const skus = this.tables.skus
      .filter((k) => k["product_id"] === productId)
      .sort((a, b) => Number(a["price_jpy"]) - Number(b["price_jpy"]) || String(a["created_at"]).localeCompare(String(b["created_at"])) || String(a["id"]).localeCompare(String(b["id"])));
    const k = skus[0];
    return k ? { price: Number(k["price_jpy"]), compareAt: (k["compare_at_price_jpy"] as number | null) ?? null } : { price: null, compareAt: null };
  }

  private productPublicList(args: Record<string, unknown>, aud: readonly string[] = [], audienceOnly = false): Response {
    const shopId = args["p_shop_id"];
    if (!this.shopPublished(shopId)) return json({ items: [], next: null });
    const limit = Math.min(Math.max(Number(args["p_limit"] ?? 24) || 24, 1), 100);
    const offset = Math.max(Number(args["p_offset"] ?? 0) || 0, 0);
    if (offset > (typeof args["p_q"] === "string" && args["p_q"].trim() ? 1000 : 10000)) return json({ code: "22023", message: "offset_too_large" }, 400);
    // 0150: 複数のタグ（すべてを持つ）と価格の上下限。当たる前の DB には引数が無い（PostgREST は関数なしの 404）
    const filterArgs = ["p_tags", "p_price_min", "p_price_max"].filter((k) => k in args);
    if (filterArgs.length > 0 && !this.appliedMigrations.includes("0150_product_list_filters")) return json({ code: "PGRST202", message: "Could not find the function public.product_public_list" }, 404);
    // 0153: 選択肢（在庫のある SKU の選択肢、同じ鍵はどれか・鍵どうしはすべて）
    if ("p_options" in args && !this.appliedMigrations.includes("0153_product_option_stock")) return json({ code: "PGRST202", message: "Could not find the function public.product_public_list" }, 404);
    // 0184: セール中（通常価格のある SKU を 1 つでも持つ）
    if ("p_sale" in args && !this.appliedMigrations.includes("0184_product_sale_filter")) return json({ code: "PGRST202", message: "Could not find the function public.product_public_list" }, 404);
    const wantSale = args["p_sale"] === true;
    // 0187: 独自項目（同じ鍵はどれか、鍵どうしはすべて。絞り込みに使う公開の選択肢の項目だけ）
    if ("p_attrs" in args && !this.appliedMigrations.includes("0187_product_attr_filter")) return json({ code: "PGRST202", message: "Could not find the function public.product_public_list" }, 404);
    const wantAttrs = (args["p_attrs"] ?? null) as Record<string, string[]> | null;
    if (wantAttrs && Object.keys(wantAttrs).some((k) => !this.attrFilterKeys(shopId).includes(k))) return json({ code: "22023", message: "invalid_attr_filter" }, 400);
    const wantOptions = (args["p_options"] ?? null) as Record<string, string[]> | null;
    const wantTags = [...new Set([...((args["p_tags"] as string[] | null) ?? []), ...(typeof args["p_tag"] === "string" ? [args["p_tag"]] : [])].map((t) => [...t.trim()].slice(0, 50).join("")).filter(Boolean))];
    if (wantTags.length > 5) return json({ code: "22023", message: "too_many_tags" }, 400);
    const priceMin = args["p_price_min"] == null ? null : Number(args["p_price_min"]);
    const priceMax = args["p_price_max"] == null ? null : Number(args["p_price_max"]);
    if ((priceMin !== null && priceMin < 0) || (priceMax !== null && priceMax < 0)) return json({ code: "22023", message: "invalid_price_filter" }, 400);
    const rawQ = typeof args["p_q"] === "string" ? args["p_q"].trim() : "";
    if (searchTooShort(rawQ) && wantTags.length === 0 && !args["p_category_ids"] && !args["p_brand"] && !wantSale && !wantAttrs) return json({ code: "22023", message: "q_too_short" }, 400);
    const sort = String(args["p_sort"] ?? "new");
    const cats = args["p_category_ids"] as string[] | null;
    const brand = args["p_brand"] as string | null;
    const qWords = searchWords(typeof args["p_q"] === "string" ? args["p_q"] : null);
    const since = args["p_updated_since"] ? Date.parse(String(args["p_updated_since"])) : null;
    type Entry = { p: Row; key: string | number; price: number | null; compareAt: number | null };
    const keyOf: Record<string, (e: { p: Row; price: number | null }) => string | number> = {
      // 0146: 発売日、無ければ作成日（banto_product_list の coalesce(released_at, created_at)）
      new: (e) => String(e.p["released_at"] ?? e.p["created_at"]),
      updated: (e) => String(e.p["updated_at"]),
      price_asc: (e) => e.price ?? 2147483647,
      price_desc: (e) => e.price ?? -1,
      name: (e) => String(e.p["name"]),
    };
    const desc = sort === "new" || sort === "updated" || sort === "price_desc";
    if (!keyOf[sort]) return json({ code: "22023", message: "invalid_sort" }, 400);
    const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);
    const order = (x: Entry, y: Entry) => (desc ? -1 : 1) * (cmp(x.key, y.key) || cmp(String(x.p["id"]), String(y.p["id"])));
    const tagsOf = (p: Row) => (Array.isArray(p["tags"]) ? (p["tags"] as string[]) : []);
    // 0163 から検索用のキーワードも
    const withKeywords = this.appliedMigrations.includes("0163_product_search_keywords");
    const text = (p: Row) => [p["name"], p["brand"] ?? "", tagsOf(p).join(" "), String(p["description"] ?? "").slice(0, 300), withKeywords ? String(p["search_keywords"] ?? "") : ""].join(" ").toLowerCase();
    let rows: Entry[] = this.tables.products
      .filter((p) => p["shop_id"] === shopId && p["published"] === true && this.productOpen(p, aud) && (!audienceOnly || aud.includes(String(p["audience_id"]))))
      .filter((p) => wantTags.every((t) => tagsOf(p).includes(t)))
      .filter((p) => !wantOptions || Object.entries(wantOptions).every(([k, vals]) => vals.length === 0 || this.optionStock(p["id"]).some((o) => o.key === k && vals.includes(o.value))))
      .filter((p) => !cats || cats.includes(String(p["category_id"])) || ((p["extra_category_ids"] ?? []) as string[]).some((c) => cats.includes(c)))
      .filter((p) => !brand || p["brand"] === brand)
      .filter((p) => !wantSale || this.hasSale(p["id"]))
      .filter((p) => !wantAttrs || Object.entries(wantAttrs).every(([k, vals]) => vals.includes(String(((p["attributes"] ?? {}) as Row)[k] ?? ""))))
      .filter((p) => qWords.every((w) => text(p).includes(w)))
      .filter((p) => since === null || Date.parse(String(p["updated_at"])) > since)
      .map((p) => {
        const lp = this.listPrice(p["id"]);
        return { p, key: keyOf[sort]!({ p, price: lp.price }), price: lp.price, compareAt: lp.compareAt };
      })
      .filter((e) => (priceMin === null || (e.price !== null && e.price >= priceMin)) && (priceMax === null || (e.price !== null && e.price <= priceMax)))
      .sort(order);
    const total = rows.length;
    const after = args["p_after"] as { k: string | number; id: string } | null;
    if (after) rows = rows.filter((e) => (desc ? -1 : 1) * (cmp(e.key, typeof e.key === "number" ? Number(after.k) : String(after.k)) || cmp(String(e.p["id"]), after.id)) > 0);
    else rows = rows.slice(offset);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const items = page.map((e) => {
      const img = this.tables.product_images.filter((i) => i["product_id"] === e.p["id"]).sort((a, b) => Number(a["sort_order"]) - Number(b["sort_order"]))[0];
      return {
        id: e.p["id"], slug: e.p["slug"], name: e.p["name"], brand: e.p["brand"] ?? null, category_id: e.p["category_id"] ?? null,
        extra_category_ids: e.p["extra_category_ids"] ?? [], tags: tagsOf(e.p), created_at: e.p["created_at"], updated_at: e.p["updated_at"],
        ...(this.appliedMigrations.includes("0146_product_released_at") ? { released_at: e.p["released_at"] ?? null } : {}),
        min_price_jpy: e.price, compare_at_price_jpy: e.compareAt,
        attributes: this.cardAttributes(e.p),
        image: img ? { storage_key: img["storage_key"], thumb_key: img["thumb_key"] ?? null, width: img["width"] ?? null, height: img["height"] ?? null } : null,
      };
    });
    return json({
      items,
      next: rows.length > limit && last ? { k: last.key, id: last.p["id"] } : null,
      ...(args["p_count"] ? { total: Math.min(total, 10000), total_capped: total > 10000 } : {}),
    });
  }

  /** 0121: カードに出す独自項目（定義で card を付けた公開の項目だけ。banto_card_product_attributes の写し） */
  private cardAttributes(p: Row): Row {
    const shop = this.tables.shops.find((x) => x["id"] === p["shop_id"]);
    const defs = (((shop?.["settings"] as Row | undefined)?.["product_fields"] ?? []) as Row[]).filter((f) => f && f["public"] !== false && f["card"] === true);
    const attrs = (p["attributes"] ?? {}) as Row;
    return Object.fromEntries(Object.entries(attrs).filter(([k]) => defs.some((f) => f["key"] === k)));
  }

  /** 0112: 選んだ slug の商品を書いた順に（一覧と同じ列。見えない商品は飛ばす） */
  private productPick(args: Record<string, unknown>, aud: readonly string[] = []): Response {
    const shopId = args["p_shop_id"];
    const slugs = Array.isArray(args["p_slugs"]) ? (args["p_slugs"] as string[]) : [];
    if (slugs.length > 100) return json({ code: "22023", message: "too_many_slugs" }, 400);
    if (!this.shopPublished(shopId)) return json({ items: [] });
    this.pickCalls++;
    const items = slugs.flatMap((slug) => {
      const p = this.tables.products.find((x) => x["shop_id"] === shopId && x["slug"] === slug && x["published"] === true && this.productOpen(x, aud));
      if (!p) return [];
      const lp = this.listPrice(p["id"]);
      const img = this.tables.product_images.filter((i) => i["product_id"] === p["id"]).sort((a, b) => Number(a["sort_order"]) - Number(b["sort_order"]))[0];
      return [{
        id: p["id"], slug: p["slug"], name: p["name"], brand: p["brand"] ?? null, category_id: p["category_id"] ?? null,
        extra_category_ids: p["extra_category_ids"] ?? [], tags: Array.isArray(p["tags"]) ? p["tags"] : [], created_at: p["created_at"], updated_at: p["updated_at"],
        min_price_jpy: lp.price, compare_at_price_jpy: lp.compareAt,
        attributes: this.cardAttributes(p),
        image: img ? { storage_key: img["storage_key"], thumb_key: img["thumb_key"] ?? null, width: img["width"] ?? null, height: img["height"] ?? null } : null,
      }];
    });
    return json({ items });
  }

  /** 0153 の product_option_stock の真似: 在庫のある SKU の選択肢 */
  private optionStock(productId: unknown): { key: string; value: string }[] {
    const out: { key: string; value: string }[] = [];
    for (const k of this.tables.skus.filter((x) => x["product_id"] === productId)) {
      const inv = this.tables.inventory.find((i) => i["sku_id"] === k["id"]);
      if (!inv || Number(inv["available"]) <= 0) continue;
      for (const [key, v] of Object.entries((k["options"] ?? {}) as Record<string, unknown>)) {
        if ((typeof v === "string" || typeof v === "number") && String(v).trim() && !out.some((o) => o.key === key && o.value === String(v).trim())) out.push({ key, value: String(v).trim() });
      }
    }
    return out;
  }

  private optionFacets(products: Row[]): { key: string; value: string; count: number }[] {
    const m = new Map<string, { key: string; value: string; count: number }>();
    for (const p of products) for (const o of this.optionStock(p["id"])) {
      const id = `${o.key}\u0000${o.value}`;
      const e = m.get(id) ?? { ...o, count: 0 };
      e.count++;
      m.set(id, e);
    }
    return [...m.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : b.count - a.count));
  }

  private productPublicFacets(shopId: string, tagLimit: number): { tags: { tag: string; count: number }[]; categories: Record<string, number>; price_max?: number | null; brands?: { brand: string; count: number }[]; sale?: number; attrs?: { key: string; value: string; count: number }[] } {
    // 0150 から price_max（公開の一覧に出る商品のいちばん高い一覧の価格）
    const withMax = this.appliedMigrations.includes("0150_product_list_filters");
    if (!this.shopPublished(shopId)) return { tags: [], categories: {}, ...(withMax ? { price_max: null } : {}) };
    const products = this.tables.products.filter((p) => p["shop_id"] === shopId && p["published"] === true);
    const tags = new Map<string, number>();
    for (const p of products) for (const t of new Set(Array.isArray(p["tags"]) ? (p["tags"] as string[]) : [])) tags.set(t, (tags.get(t) ?? 0) + 1);
    const cats = this.tables.categories.filter((c) => c["shop_id"] === shopId);
    const parent = new Map(cats.map((c) => [String(c["id"]), (c["parent_id"] as string | null) ?? null]));
    const counts: Record<string, number> = {};
    for (const p of products) {
      const seen = new Set<string>();
      for (const start of [p["category_id"], ...((p["extra_category_ids"] ?? []) as string[])]) {
        for (let id = start ? String(start) : null; id && parent.has(id); id = parent.get(id) ?? null) seen.add(id);
      }
      for (const id of seen) counts[id] = (counts[id] ?? 0) + 1;
    }
    return {
      tags: [...tags].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0)).slice(0, tagLimit),
      categories: counts,
      ...(withMax ? { price_max: products.filter((p) => this.productOpen(p, [])).reduce<number | null>((m, p) => { const v = this.listPrice(p["id"]).price; return v !== null && (m === null || v > m) ? v : m; }, null) } : {}),
      ...(this.appliedMigrations.includes("0153_product_option_stock") ? { options: this.optionFacets(products.filter((p) => this.productOpen(p, []))) } : {}),
      // 0162 から brands（ブランドごとの公開の商品の数、多い順に 100 まで）
      ...(this.appliedMigrations.includes("0162_vendor_facets") ? { brands: this.brandFacets(products.filter((p) => this.productOpen(p, []))) } : {}),
      // 0184 から sale（セール中の公開の商品の数）
      ...(this.appliedMigrations.includes("0184_product_sale_filter") ? { sale: products.filter((p) => this.productOpen(p, []) && this.hasSale(p["id"])).length } : {}),
      // 0187 から attrs（絞り込みに使う独自項目の鍵 × 値ごとの公開の商品の数）
      ...(this.appliedMigrations.includes("0187_product_attr_filter") ? { attrs: this.attrFacets(String(shopId), products.filter((p) => this.productOpen(p, []))) } : {}),
    };
  }

  /** 絞り込みに使う独自項目の鍵（0187 の banto_attr_filter_keys） */
  private attrFilterKeys(shopId: unknown): string[] {
    const shop = this.tables.shops.find((x) => x["id"] === shopId);
    const defs = ((shop?.["settings"] ?? {}) as Row)["product_fields"];
    return Array.isArray(defs) ? (defs as Row[]).filter((f) => f["type"] === "select" && f["filter"] === true && f["public"] !== false).map((f) => String(f["key"])) : [];
  }
  private attrFacets(shopId: string, products: Row[]): { key: string; value: string; count: number }[] {
    const keys = this.attrFilterKeys(shopId);
    const counts = new Map<string, number>();
    for (const p of products) for (const [k, v] of Object.entries((p["attributes"] ?? {}) as Row)) if (keys.includes(k) && typeof v === "string" && v) counts.set(`${k}\u0000${v}`, (counts.get(`${k}\u0000${v}`) ?? 0) + 1);
    return [...counts].map(([kv, count]) => ({ key: kv.split("\u0000")[0]!, value: kv.split("\u0000")[1]!, count })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : b.count - a.count || (a.value < b.value ? -1 : 1)));
  }

  /** セール中（通常価格のある SKU を 1 つでも持つ。0184 の products.has_sale） */
  private hasSale(productId: unknown): boolean {
    return this.tables.skus.some((k) => k["product_id"] === productId && k["compare_at_price_jpy"] != null);
  }

  private brandFacets(products: Row[]): { brand: string; count: number }[] {
    const m = new Map<string, number>();
    for (const p of products) if (typeof p["brand"] === "string" && p["brand"]) m.set(p["brand"], (m.get(p["brand"]) ?? 0) + 1);
    return [...m].map(([brand, count]) => ({ brand, count })).sort((a, b) => b.count - a.count || (a.brand < b.brand ? -1 : a.brand > b.brand ? 1 : 0)).slice(0, 100);
  }

  /** 0055: 商品詳細（公開中のショップの公開中の商品だけ。attributes は公開の項目だけ） */
  private productPublicGet(args: Record<string, unknown>): Row | null {
    if (!this.shopPublished(args["p_shop_id"])) return null;
    const p = this.tables.products.find((x) => x["shop_id"] === args["p_shop_id"] && x["slug"] === args["p_slug"] && x["published"] === true && this.productOpen(x));
    if (!p) return null;
    const shop = this.tables.shops.find((s) => s["id"] === args["p_shop_id"]);
    const fields = productFields((shop?.["settings"] ?? {}) as Record<string, unknown>);
    const attrs = (p["attributes"] ?? {}) as Record<string, unknown>;
    const pub: Record<string, unknown> = {};
    for (const f of fields) if (f.public && f.key in attrs) pub[f.key] = attrs[f.key];
    // 0084: 外部プラグインの拡張データ（公開・送信先が有効・名前あり）
    const appData = this.tables.app_data
      .filter((d) => d["product_id"] === p["id"] && d["public"] !== false)
      .flatMap((d) => this.tables.hook_endpoints.filter((e) => e["id"] === d["endpoint_id"] && e["enabled"] !== false && e["app_handle"]).map((e) => {
        // 0087: マニフェストの more の、その種類の https の URL
        const more = ((e["manifest"] as Row | null)?.["more"] as Row | undefined)?.[String(d["kind"])];
        return { app: e["app_handle"], kind: d["kind"], key: d["key"] ?? "", data: d["data"], updated_at: d["updated_at"], ...(typeof more === "string" && /^https:\/\/[A-Za-z0-9.-]+(\/[^\s"'<>`]*)?$/.test(more) ? { more_url: more } : {}) };
      }))
      .sort((a, b) => `${String(a.app)}/${a.kind}/${a.key}`.localeCompare(`${String(b.app)}/${b.kind}/${b.key}`));
    // 0095: 採寸表（モジュールが ON のときだけ）
    const mods = ((shop?.["settings"] ?? {}) as Record<string, unknown>)["modules"] as Record<string, unknown> | undefined;
    const sizeChart = mods?.["size_charts"] === true ? this.sizeChartResolve(String(p["shop_id"]), (p["category_id"] as string | null) ?? null, String(p["id"])) : null;
    // 0163: 検索用のキーワードは返さない
    return { ...p, attributes: pub, app_data: appData, size_chart: sizeChart, search_keywords: undefined };
  }

  private rpc(fn: string, args: Record<string, unknown>, uid: string | null): Response {
    if (fn === "shop_store_list") {
      if (!this.shopPublished(args["p_shop_id"])) return json([]);
      return json(
        this.tables.shop_stores
          .filter((ss) => ss["shop_id"] === args["p_shop_id"])
          .map((ss) => ({ ss, st: this.tables.stores.find((x) => x["id"] === ss["store_id"] && x["active"] !== false) }))
          .filter((x) => x.st)
          .sort((a, b) => Number(a.ss["sort_order"] ?? 0) - Number(b.ss["sort_order"] ?? 0))
          .map(({ ss, st }) => {
            // 0126: 公開の独自項目（private を除く）と、その定義（表示名・種類）
            const defs = ((this.organizations.find((o) => o["id"] === st!["org_id"])?.["store_fields"] ?? []) as Row[]).filter((d) => d["private"] !== true);
            const values = (st!["fields"] ?? {}) as Row;
            const fields = Object.fromEntries(defs.filter((d) => values[String(d["key"])] !== undefined).map((d) => [String(d["key"]), values[String(d["key"])]]));
            return { id: st!["id"], shop_id: ss["shop_id"], name: st!["name"], postal_code: st!["postal_code"] ?? null, address: st!["address"] ?? null, phone: st!["phone"] ?? null, hours: st!["hours"] ?? {}, special_days: st!["special_days"] ?? [], note: st!["note"] ?? null, tryon: ss["tryon"] !== false, active: true, sort_order: ss["sort_order"] ?? 0, fields, field_defs: defs.map((d) => ({ key: d["key"], label: d["label"], type: d["type"] })) };
          }),
      );
    }
    // 0126: 実店舗の独自項目の定義（組織の owner / admin）。形の検査は本物のトリガー（test/db/store-fields.test.ts）
    if (fn === "store_fields_set") {
      const org = this.organizations.find((o) => o["id"] === args["p_org_id"]);
      if (!org || !this.orgMembers.some((m) => m.org_id === org["id"] && m.user_id === uid && m.role !== "member")) return json({ code: "P0001", message: "org_not_found" }, 400);
      if (!Array.isArray(args["p_defs"])) return json({ code: "P0001", message: "store_fields_invalid" }, 400);
      org["store_fields"] = args["p_defs"];
      return json(null);
    }
    // 0030: 運営者のセッションの世代
    if (fn === "banto_admin_me") {
      if (!uid || !this.orgMembers.some((m) => m.user_id === uid)) return json({ member: false });
      return json({ member: true, epoch: this.adminEpochs.get(uid) ?? 0 });
    }
    if (fn === "admin_session_bump") {
      if (!uid) return json({ code: "42501", message: "unauthorized" }, 403);
      const next = (this.adminEpochs.get(uid) ?? 0) + 1;
      this.adminEpochs.set(uid, next);
      return json(next);
    }
    // 0054: 運営者の二段階認証
    if (fn === "org_set_require_mfa") {
      const org = this.organizations.find((o) => o["id"] === args["p_org_id"]);
      if (!org || !this.orgMembers.some((m) => m.org_id === org["id"] && m.user_id === uid && m.role === "owner")) return json({ code: "42501", message: "forbidden" }, 403);
      if (args["p_required"] === true && this.currentAal !== "aal2") return json({ code: "P0001", message: "mfa_self_first" }, 400);
      org["require_mfa"] = args["p_required"] === true;
      return json(null);
    }
    // 0057: 二段階認証の登録・解除の監査（本物は audit_log に書く。ここでは呼べたことだけ）
    if (fn === "org_member_mfa_self") {
      if (!uid) return json({ code: "42501", message: "forbidden" }, 403);
      return json(null);
    }
    if (fn === "org_members_mfa") {
      const isAdmin = this.orgMembers.some((m) => m.org_id === args["p_org_id"] && m.user_id === uid && m.role !== "member");
      if (!isAdmin) return json([]);
      return json(this.orgMembers.filter((m) => m.org_id === args["p_org_id"]).map((m) => ({ user_id: m.user_id, has_mfa: (this.users.get(m.user_id)?.factors ?? []).some((f) => f.status === "verified") })));
    }
    if (fn === "org_member_mfa_reset_authorize") {
      const target = String(args["p_user_id"]);
      const ok = target !== uid && this.orgMembers.some((me) => me.user_id === uid && me.role !== "member" && this.orgMembers.some((them) => them.org_id === me.org_id && them.user_id === target && (them.role !== "owner" || me.role === "owner")));
      return ok ? json(true) : json({ code: "42501", message: "forbidden" }, 403);
    }
    const orgResult = this.orgRpc(fn, args, uid);
    if (orgResult) return orgResult;
    // 0088: つなぐの券（integrations の項目。スコープの細かい規則は test/db/app-connect.test.ts）
    if (fn === "app_connect_begin") {
      const shopId = String(args["p_shop_id"]);
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.hasPerm("hook_endpoints", { shop_id: shopId }, uid))) return json({ code: "42501", message: "forbidden" }, 403);
      const ep = this.tables.hook_endpoints.find((e) => e["id"] === args["p_endpoint_id"] && e["shop_id"] === shopId);
      if (!ep) return json({ code: "P0001", message: "not_found" }, 400);
      const scopes = (args["p_scopes"] ?? []) as string[];
      if (scopes.includes("app_data:write") && !ep["app_handle"]) return json({ code: "P0001", message: "app_handle_required" }, 400);
      const exp = new Date(Date.now() + 120_000).toISOString();
      const row = this.tables.app_connections.find((x) => x["endpoint_id"] === ep["id"]);
      const values = { scopes, created_by: uid, ticket_hash: args["p_ticket_hash"], ticket_expires_at: exp, updated_at: this.now() };
      if (row) Object.assign(row, values);
      else this.tables.app_connections.push({ endpoint_id: ep["id"], shop_id: shopId, secret_box: null, token_id: null, connected_at: null, created_at: this.now(), ...values });
      return json(exp);
    }
    if (fn === "heartbeat_age_seconds") {
      const at = this.heartbeats.get(String(args["p_name"]));
      return json(at === undefined ? null : Math.floor((Date.now() - at) / 1000));
    }
    if (fn === "banto_setup_state") {
      return json({ has_owner: this.owners.size > 0 || this.orgMembers.length > 0 || this.tables.shops.length > 0, shop_count: this.tables.shops.length, migrations: this.appliedMigrations });
    }
    if (fn === "shop_payment_options") return json(this.paymentOptions(args["p_shop_id"]));
    if (fn === "shop_public_get") return json(this.shopPublicGet(args));
    if (fn === "shop_public_list") return json(this.tables.shops.filter((s) => s["published"] === true).map((s) => this.shopPublicJson(s)));
    // 0071: テーマの版（design の項目。本物の規則は test/db/themes.test.ts）
    if (fn.startsWith("theme_")) {
      const can = (shopId: unknown) => Boolean(uid) && (this.ownedShopIds(uid).has(String(shopId)) || this.memberPerms(uid, shopId).includes("design"));
      const err = (message: string, code = "P0001") => json({ code, message }, 400);
      if (fn === "theme_version_create") {
        if (!can(args["p_shop_id"])) return err("shop_not_found", "42501");
        if (this.tables.theme_versions.filter((v) => v["shop_id"] === args["p_shop_id"]).length >= 20) return err("theme_versions_full");
        this.tables.theme_versions.push({ id: args["p_id"], shop_id: args["p_shop_id"], name: args["p_name"], storage_key: `themes/${String(args["p_shop_id"])}/${String(args["p_id"])}/bundle.json`, size_bytes: args["p_size_bytes"], file_count: args["p_file_count"], manifest: args["p_manifest"] ?? {}, settings: args["p_settings"] ?? {}, complete: false, created_by: uid, created_at: new Date().toISOString() });
        return json(args["p_id"]);
      }
      const v = this.tables.theme_versions.find((x) => x["id"] === args["p_version_id"]);
      const mine = v?.["shop_id"] === args["p_shop_id"] && can(args["p_shop_id"]);
      if (fn === "theme_version_complete" || fn === "theme_preview_audit" || fn === "theme_version_set_settings") {
        if (!v || !mine) return err("theme_not_found", "42501");
        if (fn === "theme_version_complete") v["complete"] = true;
        if (fn === "theme_version_set_settings") v["settings"] = args["p_settings"] ?? {};
        if (fn === "theme_preview_audit") this.tables.audit_log.push({ id: this.tables.audit_log.length + 1, org_id: this.tables.shops.find((x) => x["id"] === args["p_shop_id"])?.["org_id"] ?? null, shop_id: args["p_shop_id"], actor_kind: "user", actor_id: uid, action: "shop.theme_previewed", target_type: "shop", target_id: String(args["p_shop_id"]), detail: { version: v["id"] }, created_at: new Date().toISOString() });
        return json(null);
      }
      if (fn === "theme_version_delete") {
        if (!v || !mine) return err("theme_not_found", "42501");
        const shop = this.tables.shops.find((x) => x["id"] === v["shop_id"]);
        if (shop?.["theme_version_id"] === v["id"]) return err("theme_published");
        this.tables.theme_versions.splice(this.tables.theme_versions.indexOf(v), 1);
        return json(`themes/${String(v["shop_id"])}/${String(v["id"])}/`);
      }
      if (fn === "theme_publish") {
        if (!can(args["p_shop_id"])) return err("shop_not_found", "42501");
        const shop = this.tables.shops.find((x) => x["id"] === args["p_shop_id"])!;
        if (args["p_version_id"]) {
          if (!v || v["shop_id"] !== shop["id"]) return err("theme_not_found", "42501");
          if (!v["complete"]) return err("theme_incomplete");
          if (!shop["domain"]) return err("theme_requires_domain");
        }
        shop["theme_version_id"] = args["p_version_id"] ?? null;
        shop["theme_public"] = v && args["p_version_id"] ? { id: v["id"], storage_key: v["storage_key"], settings: v["settings"] } : null;
        return json(null);
      }
    }
    if (fn === "legal_links_record") return this.legalLinksRecord(args["p_shop_id"], (args["p_results"] ?? {}) as Record<string, { url?: string; ok?: boolean }>, uid, false);
    // 0089: ブログを消す（記事ごと。項目 content の人だけ）
    if (fn === "blog_delete") {
      const b = this.tables.blogs.find((x) => x["id"] === args["p_blog_id"] && x["shop_id"] === args["p_shop_id"]);
      if (!b || !(this.hasPerm("blogs", b, uid) || this.ownedShopIds(uid).has(String(b["shop_id"])))) return json({ code: "42501", message: "blog_not_found" }, 403);
      this.cascadeDelete("blogs", b);
      return json(null);
    }
    // 0089: 公開中の SKU の在庫（0〜99 に頭打ち。anon は inventory を読めない）
    if (fn === "product_public_stock") {
      const ids = (args["p_sku_ids"] ?? []) as string[];
      if (ids.length > 200) return json({ code: "P0001", message: "too_many_skus" }, 400);
      if (!this.shopPublished(args["p_shop_id"])) return json([]);
      const out: { sku_id: string; available: number }[] = [];
      for (const i of this.tables.inventory) {
        const sku = this.tables.skus.find((k) => k["id"] === i["sku_id"]);
        if (!sku || sku["shop_id"] !== args["p_shop_id"] || !ids.includes(String(i["sku_id"])) || !this.productGuestVisible(sku["product_id"])) continue;
        out.push({ sku_id: String(i["sku_id"]), available: Math.min(Math.max(Number(i["available"]), 0), 99) });
      }
      return json(out);
    }
    // 0055: 商品詳細（公開中のショップの公開中の商品だけ。attributes は公開の項目だけ）
    // 0098: 会員の読み取りの経路と、ゲストの「会員の方だけ」
    if (fn === "product_public_gate") {
      const p = this.tables.products.find((x) => x["shop_id"] === args["p_shop_id"] && x["slug"] === args["p_slug"] && x["published"] === true);
      return json(p && this.shopPublished(args["p_shop_id"]) && p["audience_id"] && p["audience_mode"] !== "buy" && !p["audience_hide"] ? "members" : null);
    }
    if (fn === "product_member_list") {
      // 0190: その条件の商品だけ（会員がその条件に合うときだけ）/ ふつうの一覧はショップが混ぜないと決めた条件を足さない
      if (("p_list" in args || "p_audience" in args) && !this.appliedMigrations.includes("0190_list_exclude_audiences")) return json({ code: "PGRST202", message: "Could not find the function public.product_member_list" }, 404);
      const aud = this.memberAudienceIds(args);
      if (typeof args["p_audience"] === "string") return this.productPublicList(args, aud.includes(args["p_audience"]) ? [args["p_audience"]] : [], true);
      if (args["p_list"] === true) {
        const shop = this.tables.shops.find((x) => x["id"] === args["p_shop_id"]);
        const ex = ((shop?.["settings"] as Row | undefined)?.["audiences_list_exclude"] ?? []) as string[];
        return this.productPublicList(args, aud.filter((a) => !ex.includes(a)));
      }
      return this.productPublicList(args, aud);
    }
    // 0123: 商品ごとのお気に入りの人数（本物は catalog か customers の項目を確かめる。test/db/favorites.test.ts）
    if (fn === "product_favorite_counts") {
      const out: Record<string, number> = {};
      for (const f of this.tables.customer_favorites) if (f["shop_id"] === args["p_shop_id"] && ((args["p_product_ids"] as string[] | undefined) ?? []).includes(String(f["product_id"]))) out[String(f["product_id"])] = (out[String(f["product_id"])] ?? 0) + 1;
      return json(out);
    }
    if (fn === "product_public_pick") return this.productPick(args);
    if (fn === "product_member_pick") return this.productPick(args, this.memberAudienceIds(args));
    // 0100: 会員限定のページ・記事
    if (fn === "content_public_gate") {
      const rows = args["p_kind"] === "page" ? this.tables.pages.filter((p) => p["shop_id"] === args["p_shop_id"] && p["handle"] === args["p_handle"]) : this.tables.articles.filter((a) => a["shop_id"] === args["p_shop_id"] && a["blog_id"] === args["p_blog_id"] && a["handle"] === args["p_handle"]);
      const r = rows.find((x) => this.pageLive(x) && x["audience_id"] && !x["audience_hide"]);
      return json(r && this.shopPublished(args["p_shop_id"]) ? "members" : null);
    }
    if (fn === "article_positions_set") {
      // 0116（本物は test/db/blog-order.test.ts）: 項目 content・このブログの記事だけ・1..1000000
      const b = this.tables.blogs.find((x) => x["id"] === args["p_blog_id"]);
      if (!b || !(this.hasPerm("blogs", b, uid) || this.ownedShopIds(uid).has(String(b["shop_id"])))) return json({ code: "42501", message: "forbidden" }, 403);
      const pos = args["p_positions"] as Record<string, unknown>;
      if (!pos || typeof pos !== "object" || Object.values(pos).some((v) => !Number.isInteger(v) || Number(v) < 1 || Number(v) > 1000000)) return json({ code: "22023", message: "invalid_positions" }, 400);
      let n = 0;
      for (const a of this.tables.articles) {
        const v = pos[String(a["id"])];
        if (a["blog_id"] === b["id"] && v !== undefined && a["position"] !== v) {
          a["position"] = v;
          n++;
        }
      }
      return json(n);
    }
    if (fn === "page_member_get" || fn === "article_member_get" || fn === "articles_member_page" || fn === "articles_member_multi") {
      // 0140: ブログをまたぐ一覧（ブログの配列。並びは new / title / field:<key> だけ）
      if (fn === "articles_member_multi") {
        const ids = args["p_blog_ids"];
        if (!Array.isArray(ids) || ids.length < 1 || ids.length > 20) return json({ code: "22023", message: "invalid_blogs" }, 400);
        if (args["p_sort"] === "manual") return json({ code: "22023", message: "invalid_sort" }, 400);
      }
      const aud = this.memberAudienceIds(args);
      const open = (x: Row) => this.pageLive(x) && (!x["audience_id"] || aud.includes(String(x["audience_id"])));
      if (fn === "page_member_get") return json(this.tables.pages.find((p) => p["shop_id"] === args["p_shop_id"] && p["handle"] === args["p_handle"] && open(p)) ?? null);
      const inBlog = (a: Row) => (fn === "articles_member_multi" ? (args["p_blog_ids"] as unknown[]).includes(a["blog_id"]) : a["blog_id"] === args["p_blog_id"]);
      const arts = this.tables.articles.filter((a) => a["shop_id"] === args["p_shop_id"] && inBlog(a) && Boolean(a["published_at"]) && open(a));
      if (fn === "article_member_get") return json(arts.find((a) => a["handle"] === args["p_handle"]) ?? null);
      const tag = args["p_tag"] as string | null;
      // 0116: p_sort が無ければブログの並び順（同じなら新しい順）
      if ("p_sort" in args && !this.appliedMigrations.includes("0116_blog_order")) return json({ code: "PGRST202", message: "Could not find the function public.articles_member_page" }, 404);
      const sort = (args["p_sort"] as string | undefined) ?? (fn === "articles_member_multi" ? "new" : String(this.tables.blogs.find((b) => b["id"] === args["p_blog_id"])?.["article_order"] ?? "new"));
      const newer = (x: Row, y: Row) => String(y["published_at"]).localeCompare(String(x["published_at"])) || String(y["id"]).localeCompare(String(x["id"]));
      const cmp = (x: Row, y: Row) =>
        (sort === "manual" ? Number(x["position"] ?? 0) - Number(y["position"] ?? 0) : 0) || (sort === "title" ? (String(x["title"]) < String(y["title"]) ? -1 : String(x["title"]) > String(y["title"]) ? 1 : 0) : 0) || newer(x, y);
      if ("p_fields" in args && !this.appliedMigrations.includes("0117_article_fields")) return json({ code: "PGRST202", message: "Could not find the function public.articles_member_page" }, 404);
      const pf = args["p_fields"] as Record<string, unknown> | null | undefined;
      // 0124: p_sort = field:<key>（その値の早い順・値の無い記事は後ろ）と p_field_from（その値以降だけ）
      const fkey = sort.startsWith("field:") ? sort.slice(6) : null;
      const fv = (a: Row): string | null => {
        const v = ((a["fields"] ?? {}) as Row)[fkey ?? ""];
        return typeof v === "string" ? v : null;
      };
      const from = args["p_field_from"] as string | undefined;
      // 0125: いつまで出すかの項目（値があればその値で、無ければ並び順の項目で今日以降を決める）
      const ukey = args["p_until_key"] as string | undefined;
      const ufrom = args["p_until_from"] as string | undefined;
      const live = (a: Row): boolean => {
        const u = ukey ? ((a["fields"] ?? {}) as Row)[ukey] : undefined;
        if (ukey && typeof u === "string") return u >= String(ufrom);
        return fv(a) !== null && (fv(a) ?? "") >= String(from);
      };
      const fcmp = (x: Row, y: Row) => {
        const a = fv(x), b = fv(y);
        if (a === b) return newer(x, y);
        if (a === null) return 1;
        if (b === null) return -1;
        return a < b ? -1 : 1;
      };
      const list = arts.filter((a) => (!tag || ((a["tags"] ?? []) as string[]).includes(tag)) && (!pf || jsonContainsFake(a["fields"] ?? {}, pf)) && (!from || live(a))).sort(fkey ? fcmp : cmp);
      return json(list.slice(Number(args["p_offset"] ?? 0), Number(args["p_offset"] ?? 0) + Number(args["p_limit"] ?? 12) + 1));
    }
    if (fn === "product_public_member_prices") {
      const ids = (args["p_sku_ids"] ?? []) as string[];
      return json(ids.map((id) => ({ sku_id: id, member_price_jpy: this.memberUnitPrice(id, null).floor })).filter((x) => x.member_price_jpy !== null));
    }
    if (fn === "product_member_images") {
      // 0185: 会員の読み取りの経路の画像（見せる商品は product_member_skus と同じ）
      if (!this.appliedMigrations.includes("0185_member_cart_images")) return json({ code: "PGRST202", message: "Could not find the function public.product_member_images" }, 404);
      this.memberImageCalls++;
      const aud = this.memberAudienceIds(args);
      const ids = (args["p_product_ids"] ?? []) as string[];
      if (ids.length > 100) return json({ code: "P0001", message: "too_many_products" }, 400);
      if (!this.shopPublished(args["p_shop_id"])) return json([]);
      const open = new Set(this.tables.products.filter((x) => x["shop_id"] === args["p_shop_id"] && ids.includes(String(x["id"])) && x["published"] === true && this.productOpen(x, aud)).map((x) => x["id"]));
      return json(this.tables.product_images.filter((i) => open.has(i["product_id"])).sort((a, b) => Number(a["sort_order"]) - Number(b["sort_order"])));
    }
    if (fn === "product_member_get" || fn === "product_member_skus") {
      const aud = this.memberAudienceIds(args);
      const stock = (skuId: unknown) => Math.min(Math.max(Number(this.tables.inventory.find((i) => i["sku_id"] === skuId)?.["available"] ?? 0), 0), 99);
      const can = (p: Row) => !p["audience_id"] || aud.includes(String(p["audience_id"]));
      if (fn === "product_member_get") {
        const p = this.tables.products.find((x) => x["shop_id"] === args["p_shop_id"] && x["slug"] === args["p_slug"] && x["published"] === true);
        if (!p || !this.shopPublished(args["p_shop_id"]) || !this.productOpen(p, aud)) return json(null);
        return json({
          // 0163: 検索用のキーワードは返さない
          product: { ...p, attributes: {}, app_data: [], size_chart: null, search_keywords: undefined },
          images: this.tables.product_images.filter((i) => i["product_id"] === p["id"]),
          skus: this.tables.skus.filter((k) => k["product_id"] === p["id"]).map((k) => ({ ...k, available: stock(k["id"]), price_jpy: this.memberUnitPrice(k["id"], aud).price, regular_price_jpy: k["price_jpy"] })),
          purchasable: can(p),
        });
      }
      const ids = (args["p_sku_ids"] ?? []) as string[];
      const out: Row[] = [];
      for (const k of this.tables.skus.filter((x) => x["shop_id"] === args["p_shop_id"] && ids.includes(String(x["id"])))) {
        const p = this.tables.products.find((x) => x["id"] === k["product_id"]);
        if (!p || !this.productPublished(p["id"]) || !this.productOpen(p, aud)) continue;
        out.push({ sku: { ...k, available: stock(k["id"]), price_jpy: this.memberUnitPrice(k["id"], aud).price, regular_price_jpy: k["price_jpy"] }, product: p, purchasable: can(p) });
      }
      return json(out);
    }
    // 0164: ゲストの商品ページを 1 回で（product_public_get と同じ商品・画像・SKU と在庫（0〜99）・会員価格（audiences が ON のときだけ））
    if (fn === "product_public_page") {
      const product = this.productPublicGet(args);
      if (!product) return json(null);
      const shop = this.tables.shops.find((x) => x["id"] === args["p_shop_id"]);
      const member = ((shop?.["settings"] as Row | undefined)?.["modules"] as Row | undefined)?.["audiences"] === true;
      const stock = (skuId: unknown) => Math.min(Math.max(Number(this.tables.inventory.find((i) => i["sku_id"] === skuId)?.["available"] ?? 0), 0), 99);
      return json({
        product,
        images: this.tables.product_images.filter((i) => i["product_id"] === product["id"]).sort((x, y) => Number(x["sort_order"] ?? 0) - Number(y["sort_order"] ?? 0)),
        skus: this.tables.skus
          .filter((k) => k["product_id"] === product["id"] && k["shop_id"] === args["p_shop_id"])
          .map((k) => {
            const floor = member ? this.memberUnitPrice(k["id"], null).floor : null;
            return { ...k, available: stock(k["id"]), ...(floor !== null ? { member_price_jpy: floor } : {}) };
          }),
      });
    }
    if (fn === "product_public_get") return json(this.productPublicGet(args));
    // 0058: 商品の一覧（キーセット）とタグ・カテゴリーの件数。本物の SQL と同じ並べ替え・絞り込みをメモリで
    if (fn === "product_public_list") return this.productPublicList(args);
    // 0060: サイトマップの分割と商品フィードの 1 ページ
    if (fn === "product_public_count") return json(this.shopPublished(args["p_shop_id"]) ? this.tables.products.filter((p) => p["shop_id"] === args["p_shop_id"] && p["published"] === true).length : 0);
    if (fn === "product_public_slugs") {
      if (!this.shopPublished(args["p_shop_id"])) return json([]);
      const rows = this.tables.products.filter((p) => p["shop_id"] === args["p_shop_id"] && p["published"] === true).sort((a, b) => String(a["id"]).localeCompare(String(b["id"])));
      const offset = Number(args["p_offset"] ?? 0);
      return json(rows.slice(offset, offset + Math.min(Number(args["p_limit"] ?? 0), 10000)).map((p) => [p["slug"], p["updated_at"]]));
    }
    if (fn === "product_feed_page") {
      const feedShop = this.tables.shops.find((x) => x["id"] === args["p_shop_id"]);
      const feedOn = ((feedShop?.["settings"] as { modules?: Record<string, unknown> } | undefined)?.modules ?? {})["product_feed"] === true;
      if (!this.shopPublished(args["p_shop_id"]) || !feedOn) return json({ products: [], skus: [], inventory: [], images: [] });
      const after = args["p_after"] as string | null;
      const products = this.tables.products
        .filter((p) => p["shop_id"] === args["p_shop_id"] && p["published"] === true && (!after || String(p["id"]) > after))
        .sort((a, b) => String(a["id"]).localeCompare(String(b["id"])))
        .slice(0, Math.min(Number(args["p_limit"] ?? 0), 1000))
        .map(({ attributes: _attrs, ...p }) => p);
      const ids = new Set(products.map((p) => p["id"]));
      const skus = this.tables.skus.filter((k) => ids.has(k["product_id"]));
      const skuIds = new Set(skus.map((k) => k["id"]));
      return json({
        products,
        skus,
        inventory: this.tables.inventory.filter((i) => skuIds.has(i["sku_id"])).map((i) => ({ sku_id: i["sku_id"], in_stock: Number(i["available"]) > 0 })),
        images: this.tables.product_images.filter((i) => ids.has(i["product_id"])).sort((a, b) => Number(a["sort_order"]) - Number(b["sort_order"])),
      });
    }
    if (fn === "banto_site_plan") return json(this.sitePlan);
    if (fn === "banto_site_liquid") {
      const limit = ((this.siteSettings["plan_limits"] ?? {}) as Record<string, number | undefined>)["theme_versions"];
      return json({ plan: this.sitePlan, themes: limit === undefined || limit > 0 });
    }
    if (fn === "theme_preview_settings") return json({ code: "42501", message: "permission denied" }, 403); // 0074: service_role だけ（serviceRpc）
    if (fn === "product_public_facets") return json(this.productPublicFacets(String(args["p_shop_id"]), Number(args["p_tag_limit"] ?? 200)));
    if (fn === "set_stock") {
      const sku = this.tables.skus.find((k) => k["id"] === args["p_sku_id"]);
      const available = Number(args["p_available"]);
      if (!Number.isInteger(available) || available < 0) return json({ code: "P0001", message: "invalid_available" }, 400);
      if (!sku || !uid || !this.ownedShopIds(uid).has(sku["shop_id"] as string)) return json({ code: "42501", message: "sku_not_found" }, 403);
      const inv = this.tables.inventory.find((i) => i["sku_id"] === sku["id"])!;
      inv["available"] = available;
      return json(available);
    }
    if (fn === "enqueue_hook") {
      if (!uid || !this.ownedShopIds(uid).has(args["p_shop_id"] as string)) return json({ code: "42501", message: "shop_not_found" }, 403);
      return json(this.enqueue(args["p_shop_id"] as string, args["p_event"] as string, (args["p_payload"] ?? {}) as Row));
    }
    if (fn === "coupon_claim_info") {
      const k = this.tables.coupon_campaigns.find((x) => x["id"] === args["p_campaign_id"] && x["shop_id"] === args["p_shop_id"] && x["claimable"] === true && this.shopPublished(x["shop_id"]));
      if (!k) return json(null);
      const claimed = this.tables.coupon_grants.filter((g) => g["campaign_id"] === k["id"]).length;
      return json({ id: k["id"], name: k["name"], kind: k["kind"], value: k["value"] ?? 0, starts_at: k["starts_at"] ?? null, ends_at: k["ends_at"] ?? null, live: k["active"] !== false, conditions: {}, remaining: k["usage_limit"] == null ? null : Math.max(0, Number(k["usage_limit"]) - claimed) });
    }
    if (fn === "lookup_order") {
      const o = this.tables.orders.find((x) => x["shop_id"] === args["p_shop_id"] && x["number"] === Number(args["p_number"]) && String(x["customer_email"] ?? "").toLowerCase() === String(args["p_email"]).trim().toLowerCase() && this.shopPublished(x["shop_id"]));
      if (!o) return json(null);
      return json(this.orderJson(o));
    }
    if (fn === "sales_summary") {
      if (!uid || !this.ownedShopIds(uid).has(args["p_shop_id"] as string)) return json({ code: "42501", message: "shop_not_found" }, 403);
      return json(this.salesSummary(args["p_shop_id"] as string, String(args["p_from"]), String(args["p_to"]), String(args["p_group_by"] ?? "day")));
    }
    // 0095: 採寸表。本物の SQL（形の確かめ・権限）は test/db/size-charts.test.ts。ここは近い段から決める規則だけ同じ
    if (fn === "size_chart_get" || fn === "size_chart_set") {
      const shopId = args["p_shop_id"] as string;
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("catalog"))) return json({ code: "42501", message: "forbidden" }, 403);
      const cat = (args["p_category_id"] as string | null) ?? null;
      const prod = (args["p_product_id"] as string | null) ?? null;
      if (fn === "size_chart_set") {
        const r = this.sizeChartWrite(shopId, cat, prod, args["p_data"] as Row);
        return "error" in r ? json({ code: "P0001", message: r.error }, 400) : json(r);
      }
      return json(this.sizeChartGet(shopId, cat, prod, true));
    }
    if (fn === "hook_storefront_events_set") {
      const shopId = String(args["p_shop_id"]);
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("integrations"))) return json({ code: "42501", message: "forbidden" }, 403);
      const e = this.tables.hook_endpoints.find((x) => x["id"] === args["p_endpoint_id"] && x["shop_id"] === shopId);
      if (!e) return json({ code: "P0001", message: "not_found" }, 400);
      const requested = (e["manifest"] as Row | null)?.["storefront_events"] as Row | undefined;
      if (args["p_grant"] && !requested) return json({ code: "P0001", message: "not_requested" }, 400);
      e["storefront_events"] = args["p_grant"] ? FakeSupabase.relayEffective(requested, args["p_grant"] as Row) : null;
      return json(e["storefront_events"]);
    }
    if (fn === "hook_deliveries_retry") {
      // 0186: 本物は test/db/hook-retry.test.ts
      if (!this.appliedMigrations.includes("0186_hook_delivery_retry")) return json({ code: "PGRST202", message: "Could not find the function public.hook_deliveries_retry" }, 404);
      const shopId = String(args["p_shop_id"]);
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("integrations"))) return json({ code: "42501", message: "not_permitted" }, 403);
      const ep = this.tables.hook_endpoints.find((e) => e["id"] === args["p_endpoint_id"] && e["shop_id"] === shopId);
      if (!ep) return json({ code: "P0002", message: "not_found" }, 400);
      if (ep["enabled"] !== true) return json({ code: "22023", message: "endpoint_disabled" }, 400);
      const ids = args["p_ids"] as string[] | null;
      if (ids && ids.length > 100) return json({ code: "22023", message: "too_many_deliveries" }, 400);
      // 本物と同じ: 新しいものから 100 件を候補に、メールへ配り直し済み・LINE を止めたときの失敗・受け取らない出来事は送り直さない
      const cand = this.tables.hook_deliveries
        .filter((d) => d["shop_id"] === shopId && d["endpoint_id"] === ep["id"] && d["status"] === "failed" && (!ids || ids.includes(String(d["id"]))))
        .sort((a, b) => String(b["created_at"]).localeCompare(String(a["created_at"])))
        .slice(0, 100);
      const excluded = (d: Row) =>
        this.tables.hook_deliveries.some((f) => (f["payload"] as Row | undefined)?.["fallback_of"] === String(d["id"])) ||
        String(d["last_error"] ?? "").startsWith("line_disabled:") ||
        !((ep["events"] ?? []) as string[]).includes(String(d["event"]));
      const target = cand.filter((d) => !excluded(d));
      for (const d of target) Object.assign(d, { status: "pending", attempts: 0, next_attempt_at: this.now(), last_status: null, last_error: null });
      return json({ retried: target.length, skipped: cand.length - target.length });
    }
    if (fn === "order_annotate") {
      // 0106: 本物は test/db/order-tags.test.ts
      const shopId = String(args["p_shop_id"]);
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("orders"))) return json({ code: "42501", message: "forbidden" }, 403);
      const o = this.tables.orders.find((x) => x["id"] === args["p_order_id"] && x["shop_id"] === shopId);
      if (!o) return json({ code: "P0001", message: "not_found" }, 400);
      if (Array.isArray(args["p_tags"])) {
        const norm = [...new Set((args["p_tags"] as string[]).map((x) => x.trim()).filter(Boolean))];
        if (norm.length > 20 || norm.some((x) => x.length > 40 || x.includes(","))) return json({ code: "P0001", message: "invalid_tags" }, 400);
        o["tags"] = norm;
      }
      if (args["p_note_set"]) o["note"] = typeof args["p_note"] === "string" && args["p_note"].trim() ? args["p_note"].trim() : null;
      return json({ id: o["id"], tags: o["tags"] ?? [], note: o["note"] ?? null });
    }
    if (fn === "line_marketing_usage") {
      const shop = this.tables.shops.find((x) => x["id"] === args["p_shop_id"]);
      if (!shop || !uid || !(this.ownedShopIds(uid).has(String(shop["id"])) || this.memberPerms(uid, String(shop["id"])).includes("marketing"))) return json({ code: "42501", message: "forbidden" }, 403);
      const lim = (shop["settings"] as Row | undefined)?.["line_marketing_limit"];
      return json({ count: this.lineMessages.filter((m) => m["shop_id"] === shop["id"] && ["pending", "sent"].includes(String(m["status"]))).length, limit: typeof lim === "number" ? lim : 150 });
    }
    if (fn === "page_layouts_set") {
      // 0101: 本物の SQL（形・ショップのページとブログか・権限）は test/db/page-layouts.test.ts
      const shopId = args["p_shop_id"] as string;
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("content"))) return json({ code: "42501", message: "forbidden" }, 403);
      const shop = this.tables.shops.find((x) => x["id"] === shopId)!;
      const l = args["p_layouts"] as { home?: string | null; articles?: Record<string, string>; product?: string | null; product_categories?: Record<string, string>; collection?: string | null; collection_categories?: Record<string, string>; legal?: string | null; legal_pages?: Record<string, string>; blogs?: Record<string, string> };
      const pageOk = (id: string) => this.tables.pages.some((p) => p["id"] === id && p["shop_id"] === shopId && !p["deleted_at"]);
      const out: Record<string, unknown> = {};
      if (l.home) {
        if (!pageOk(l.home)) return json({ code: "P0001", message: "invalid_page_layouts" }, 400);
        out["home"] = l.home;
      }
      const articles: Record<string, string> = {};
      for (const [b, pid] of Object.entries(l.articles ?? {})) {
        if (!pid) continue;
        if (!this.tables.blogs.some((x) => x["id"] === b && x["shop_id"] === shopId) || !pageOk(pid)) return json({ code: "P0001", message: "invalid_page_layouts" }, 400);
        articles[b] = pid;
      }
      if (Object.keys(articles).length > 0) out["articles"] = articles;
      if (l.product) {
        if (!pageOk(l.product)) return json({ code: "P0001", message: "invalid_page_layouts" }, 400);
        out["product"] = l.product;
      }
      const cats: Record<string, string> = {};
      for (const [cid, pid] of Object.entries(l.product_categories ?? {})) {
        if (!pid) continue;
        if (!this.tables.categories.some((x) => x["id"] === cid && x["shop_id"] === shopId) || !pageOk(pid)) return json({ code: "P0001", message: "invalid_page_layouts" }, 400);
        cats[cid] = pid;
      }
      if (Object.keys(cats).length > 0) out["product_categories"] = cats;
      if (l.collection) {
        if (!pageOk(l.collection)) return json({ code: "P0001", message: "invalid_page_layouts" }, 400);
        out["collection"] = l.collection;
      }
      const ccats: Record<string, string> = {};
      for (const [cid, pid] of Object.entries(l.collection_categories ?? {})) {
        if (!pid) continue;
        if (!this.tables.categories.some((x) => x["id"] === cid && x["shop_id"] === shopId) || !pageOk(pid)) return json({ code: "P0001", message: "invalid_page_layouts" }, 400);
        ccats[cid] = pid;
      }
      if (Object.keys(ccats).length > 0) out["collection_categories"] = ccats;
      if (l.legal) {
        if (!pageOk(l.legal)) return json({ code: "P0001", message: "invalid_page_layouts" }, 400);
        out["legal"] = l.legal;
      }
      const lpages: Record<string, string> = {};
      for (const [k, pid] of Object.entries(l.legal_pages ?? {})) {
        if (!pid) continue;
        if (!["legal", "privacy", "returns"].includes(k) || !pageOk(pid)) return json({ code: "P0001", message: "invalid_page_layouts" }, 400);
        lpages[k] = pid;
      }
      if (Object.keys(lpages).length > 0) out["legal_pages"] = lpages;
      const blogLists: Record<string, string> = {};
      for (const [b, pid] of Object.entries(l.blogs ?? {})) {
        if (!pid) continue;
        if (!this.tables.blogs.some((x) => x["id"] === b && x["shop_id"] === shopId) || !pageOk(pid)) return json({ code: "P0001", message: "invalid_page_layouts" }, 400);
        blogLists[b] = pid;
      }
      if (Object.keys(blogLists).length > 0) out["blogs"] = blogLists;
      const settings = { ...((shop["settings"] ?? {}) as Row) };
      if (Object.keys(out).length > 0) settings["page_layouts"] = out;
      else delete settings["page_layouts"];
      shop["settings"] = settings;
      return json(out);
    }
    // 0127: 洗濯表示の記号の絵の表（本物の形・権限は test/db/care-labels.test.ts）
    if (fn === "care_symbols_set") {
      const shop = this.tables.shops.find((x) => x["id"] === args["p_shop_id"]);
      if (!shop) return json({ code: "42501", message: "forbidden" }, 403);
      const next = (args["p_symbols"] ?? {}) as Record<string, Row>;
      const old = (shop["care_symbols"] ?? {}) as Record<string, Row>;
      if (Object.entries(next).some(([code, v]) => !/^\d{3}$/.test(code) || !String(v["key"] ?? "").startsWith(`care/${String(shop["id"])}/`))) return json({ code: "P0001", message: "invalid_care_symbols" }, 400);
      shop["care_symbols"] = next;
      const keep = new Set(Object.values(next).map((v) => v["key"]));
      return json({ symbols: next, removed_image_keys: [...new Set(Object.values(old).map((v) => v["key"]).filter((k) => !keep.has(k)))] });
    }
    if (fn === "option_swatches_set") {
      // 0115: 本物の SQL（形・上限・鍵の場所・権限）は test/db/option-swatches.test.ts
      const shop = this.tables.shops.find((x) => x["id"] === args["p_shop_id"]);
      if (!shop) return json({ code: "42501", message: "forbidden" }, 403);
      const axis = String(args["p_axis"]);
      if (!(axis in ((shop["option_names"] ?? {}) as Row))) return json({ code: "P0001", message: "invalid_option_swatches" }, 400);
      const all = { ...((shop["option_swatches"] ?? {}) as Record<string, Record<string, Row>>) };
      const old = all[axis] ?? {};
      const values = args["p_values"] as Record<string, Row>;
      if (Object.keys(values).length === 0) delete all[axis];
      else all[axis] = values;
      shop["option_swatches"] = all;
      const keyOf = (r: Row | undefined) => ((r?.["image"] as Row | undefined)?.["key"] as string | undefined) ?? null;
      const kept = new Set(Object.values(all[axis] ?? {}).map(keyOf));
      return json({ swatches: all[axis] ?? {}, removed_image_keys: Object.values(old).map(keyOf).filter((k): k is string => Boolean(k) && !kept.has(k)) });
    }
    if (fn === "member_news_save" || fn === "member_news_delete") {
      // 0155: 形の確かめの本物は test/db/member-news.test.ts（ここは見出しとリンクだけ）
      const shopId = args["p_shop_id"] as string;
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("marketing"))) return json({ code: "42501", message: "marketing_required" }, 403);
      const rows = this.tables.member_news;
      if (fn === "member_news_delete") {
        const at = rows.findIndex((r) => r["id"] === args["p_id"] && r["shop_id"] === shopId);
        if (at >= 0) rows.splice(at, 1);
        return json(at >= 0);
      }
      const v = (args["p_values"] ?? {}) as Row;
      const title = typeof v["title"] === "string" ? v["title"].trim() : "";
      if (!title || title.length > 100) return json({ code: "22023", message: "invalid_member_news:title" }, 400);
      const url = typeof v["url"] === "string" && v["url"] ? v["url"] : null;
      if (url && !/^https:\/\/\S+$|^\/(?!\/)\S*$/.test(url)) return json({ code: "22023", message: "invalid_member_news:url" }, 400);
      const vals = { title, body: String(v["body"] ?? "").trim(), url, ends_at: v["ends_at"] ?? null, audience_id: v["audience_id"] ?? null };
      if (args["p_id"]) {
        const r = rows.find((x) => x["id"] === args["p_id"] && x["shop_id"] === shopId && x["customer_id"] == null && x["endpoint_id"] == null);
        if (!r) return json({ code: "P0001", message: "not_found" }, 400);
        Object.assign(r, vals, v["starts_at"] ? { starts_at: v["starts_at"] } : {});
        return json(r["id"]);
      }
      const row: Row = { id: crypto.randomUUID(), shop_id: shopId, customer_id: null, endpoint_id: null, starts_at: v["starts_at"] ?? this.now(), created_at: this.now(), ...vals };
      rows.push(row);
      return json(row["id"]);
    }
    if (fn === "notice_text_set") {
      // 0154: 決まりは Worker と同じ checkNoticeText（本物の SQL は test/db/notice-texts.test.ts）
      const shopId = args["p_shop_id"] as string;
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("settings"))) return json({ code: "42501", message: "settings_required" }, 403);
      const kind = args["p_kind"] as NoticeKind;
      const channel = args["p_channel"] as NoticeChannel;
      const rows = this.tables.shop_notice_texts;
      const at = rows.findIndex((r) => r["shop_id"] === shopId && r["kind"] === kind && r["channel"] === channel);
      if (args["p_body"] === null) {
        if (at >= 0) rows.splice(at, 1);
        return json(null);
      }
      const subject = channel === "mail" ? String(args["p_subject"] ?? "").trim() : null;
      const body = normalizeNoticeBody(String(args["p_body"]));
      const err = checkNoticeText(kind, channel, subject, body);
      if (err) return json({ code: "22023", message: `invalid_notice_text:${err.code}${err.tag ? `:${err.tag}` : ""}` }, 400);
      const row = { shop_id: shopId, kind, channel, subject, body, updated_at: this.now() };
      if (at >= 0) rows[at] = row;
      else rows.push(row);
      return json(null);
    }
    if (fn === "option_names_set") {
      // 0094: 本物の SQL（名前の重なり・知らない key）は test/db/option-keys.test.ts
      const shop = this.tables.shops.find((x) => x["id"] === args["p_shop_id"]);
      if (!shop) return json({ code: "P0001", message: "forbidden" }, 403);
      const cur = { ...((shop["option_names"] ?? {}) as Record<string, string>) };
      for (const [k, v] of Object.entries(args["p_names"] as Record<string, string>)) {
        if (!(k in cur) || !v) return json({ code: "P0001", message: "invalid_option_names" }, 400);
        cur[k] = v;
      }
      if (new Set(Object.values(cur).map((v) => v.toLowerCase())).size !== Object.keys(cur).length) return json({ code: "P0001", message: "invalid_option_names" }, 400);
      shop["option_names"] = cur;
      return json(cur);
    }
    if (fn === "option_axes_apply") {
      const shopId = args["p_shop_id"] as string;
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("catalog"))) return json({ code: "42501", message: "forbidden" }, 403);
      const root = (args["p_category_id"] as string | null) ?? null;
      const tree = new Set<string>();
      if (root) {
        tree.add(root);
        for (let changed = true; changed; ) {
          changed = false;
          for (const c of this.tables.categories) if (c["shop_id"] === shopId && c["parent_id"] && tree.has(String(c["parent_id"])) && !tree.has(String(c["id"]))) (tree.add(String(c["id"])), (changed = true));
        }
      }
      let applied = 0, unchanged = 0;
      const skipped: Row[] = [];
      for (const p of this.tables.products.filter((x) => x["shop_id"] === shopId && !x["option_axes_custom"] && (!root || tree.has(String(x["category_id"]))))) {
        const axes = this.resolveAxes(shopId, (p["category_id"] as string | null) ?? null);
        if (JSON.stringify(axes ?? null) === JSON.stringify(p["option_axes"] ?? null)) { unchanged++; continue; }
        const bad = Array.isArray(axes) ? this.productAxesViolation(String(p["id"]), axes as Row[]) : null;
        if (bad) { skipped.push({ slug: p["slug"], reason: bad }); continue; }
        p["option_axes"] = axes;
        applied++;
      }
      return json({ applied, unchanged, skipped });
    }
    if (fn === "product_image_hints_set") {
      const shopId = args["p_shop_id"] as string;
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("catalog"))) return json({ code: "42501", message: "forbidden" }, 403);
      let hints = 0, applied = 0;
      for (const x of args["p_items"] as Row[]) {
        if (!/^\/wc-[0-9a-z]{1,13}\.$/.test(String(x["tag"]))) return json({ code: "P0001", message: "invalid_items" }, 400);
        const p = this.tables.products.find((r) => r["shop_id"] === shopId && r["slug"] === x["slug"]);
        if (!p) continue;
        const tag = String(x["tag"]);
        const at = this.imageHints.findIndex((h) => h.product_id === p["id"] && h.tag === tag);
        if (at >= 0) this.imageHints.splice(at, 1);
        const options = x["options"] as Row;
        if (!Object.keys(options).length) continue;
        this.imageHints.push({ shop_id: shopId, product_id: String(p["id"]), tag, options });
        hints++;
        for (const i of this.tables.product_images.filter((r) => r["product_id"] === p["id"] && String(r["storage_key"]).includes(tag) && !Object.keys((r["options"] as Row | undefined) ?? {}).length)) { i["options"] = options; applied++; }
      }
      return json({ hints, applied });
    }
    if (fn === "import_catalog") {
      if (!uid || !this.ownedShopIds(uid).has(args["p_shop_id"] as string)) return json({ code: "42501", message: "shop_not_found" }, 403);
      return this.importCatalog(args);
    }
    if (fn === "tryon_update" || fn === "tryon_restock") {
      // 0024 の再現（遷移の検査は簡略。中身は test/db/tryon.test.ts）
      const shopId = args["p_shop_id"] as string;
      const shopPerm = !!uid && (this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("stores"));
      const r = this.tables.tryon_requests.find((x) => x["id"] === args["p_request_id"] && x["shop_id"] === shopId);
      if (fn === "tryon_restock" && !shopPerm) return json({ code: "42501", message: "shop_not_found" }, 403);
      if (!r || !(shopPerm || this.storePerm(uid, r["store_id"], "tryon"))) return json({ code: "42501", message: "not_found" }, 403);
      if (fn === "tryon_restock") {
        if (!["not_purchased", "expired", "cancelled"].includes(String(r["status"]))) return json({ code: "P0001", message: "not_restockable" }, 400);
        if (r["restocked"]) return json(0);
        for (const it of this.tables.tryon_items.filter((x) => x["request_id"] === r["id"])) {
          const inv = this.tables.inventory.find((i) => i["sku_id"] === it["sku_id"]);
          if (inv) inv["available"] = Number(inv["available"]) + Number(it["qty"]);
        }
        r["restocked"] = true;
        return json(1);
      }
      const status = String(args["p_status"]);
      const allowed: Record<string, string[]> = { sent: ["requested"], ready: ["requested", "sent", "ready"], purchased: ["ready", "expired"], not_purchased: ["ready", "expired"], cancelled: ["requested", "sent", "ready"] };
      if (!(allowed[status] ?? []).includes(String(r["status"]))) return json({ code: "P0001", message: "invalid_transition" }, 400);
      Object.assign(r, { status, hold_until: status === "ready" ? args["p_hold_until"] : r["hold_until"] });
      this.enqueue(shopId, "tryon.updated", { request_id: r["id"], number: r["number"], shop_id: shopId, store_id: r["store_id"], status, hold_until: r["hold_until"] ?? null, customer_id: r["customer_id"] ?? null });
      return json({ id: r["id"], status, hold_until: r["hold_until"] ?? null });
    }
    if (fn === "coupon_grants_for_emails") {
      // 0023 の再現: 会員はその会員に、それ以外はコードだけ
      if (!uid || !this.ownedShopIds(uid).has(args["p_shop_id"] as string)) return json({ code: "42501", message: "shop_not_found" }, 403);
      const out: Row[] = [];
      for (const e of [...new Set(((args["p_emails"] as string[]) ?? []).map((x) => x.toLowerCase()))].sort()) {
        const cust = this.tables.customers.find((c) => c["shop_id"] === args["p_shop_id"] && String(c["email"]).toLowerCase() === e);
        const code = `G${++this.seq}`;
        this.tables.coupon_grants.push({ id: `grant-${this.seq}`, shop_id: args["p_shop_id"], campaign_id: args["p_campaign_id"], code, customer_id: cust?.["id"] ?? null, status: "available" });
        out.push({ email: e, code, member: !!cust });
      }
      return json(out);
    }
    if (fn === "import_coupons") {
      // 0043 の再現（簡略）: 既にあるか・知らない商品・会員でない人だけを見る。値の検査は test/db/coupon-import.test.ts（実 PostgreSQL）
      const shopId = args["p_shop_id"] as string;
      if (!uid || !this.ownedShopIds(uid).has(shopId)) return json({ code: "42501", message: "shop_not_found" }, 403);
      this.lastImport = { fn, args };
      const out: Row[] = [];
      const seen = new Set<string>();
      for (const r of (args["p_rows"] as Row[]) ?? []) {
        const v = { ...(r["values"] as Row) };
        const emails = (r["member_emails"] as string[]) ?? [];
        const missing = ((r["product_slugs"] as string[]) ?? []).filter((slug) => !this.tables.products.some((p) => p["shop_id"] === shopId && p["slug"] === slug));
        if (missing.length > 0) {
          out.push({ line: r["line"], status: "error", error: `unknown_products: ${missing.join(", ")}` });
          continue;
        }
        const notMembers = emails.filter((e) => !this.tables.customers.some((c) => c["shop_id"] === shopId && String(c["email"]).toLowerCase() === e));
        if (notMembers.length > 0) {
          out.push({ line: r["line"], status: "error", error: `not_members: ${notMembers.join(", ")} (${notMembers.length})` });
          continue;
        }
        const code = emails.length > 0 || !v["code"] ? null : String(v["code"]).toUpperCase();
        const ref = (v["external_ref"] as string | undefined) ?? (emails.length > 0 && v["code"] ? `csv:${String(v["code"]).toUpperCase()}` : null);
        const exists = this.tables.coupon_campaigns.some((x) => x["shop_id"] === shopId && ((code && x["code"] === code) || (ref && x["external_ref"] === ref)));
        if (exists || (code && seen.has(`c:${code}`)) || (ref && seen.has(`r:${ref}`))) {
          out.push({ line: r["line"], status: "existing", code, name: v["name"] });
          continue;
        }
        if (code) seen.add(`c:${code}`);
        if (ref) seen.add(`r:${ref}`);
        if (!args["p_dry_run"]) {
          const id = `camp-${++this.seq}`;
          this.tables.coupon_campaigns.push({ id, shop_id: shopId, name: v["name"], code, external_ref: ref, kind: v["kind"], value: v["value"] ?? 0, active: v["active"] ?? true, audience: v["audience"] ?? "public", conditions: r["conditions"] ?? {}, combinable: v["combinable"] ?? false, created_at: new Date().toISOString() });
          for (const e of emails) this.tables.coupon_grants.push({ id: `grant-${++this.seq}`, shop_id: shopId, campaign_id: id, code: `G${this.seq}`, customer_id: this.tables.customers.find((c) => c["shop_id"] === shopId && String(c["email"]).toLowerCase() === e)!["id"], status: "available" });
        }
        out.push({ line: r["line"], status: args["p_dry_run"] ? "ok" : "created", code, name: v["name"], members: emails.length, active: v["active"] ?? true });
      }
      return json(out);
    }
    if (fn === "import_coupon_usage" || fn === "import_orders") {
      // 0023 の受け口（中身は DB テスト test/db/woo-history.test.ts）
      if (!uid || !this.ownedShopIds(uid).has(args["p_shop_id"] as string)) return json({ code: "42501", message: "shop_not_found" }, 403);
      this.lastImport = { fn, args };
      return json(fn === "import_orders" ? { created: (args["p_orders"] as unknown[]).length, existing: 0, invalid: 0, items: 0, items_without_sku: 0, conflicts: [] } : { found: true, uses: (args["p_emails"] as unknown[]).length });
    }
    if (fn === "order_payment_record") {
      const shopId = args["p_shop_id"] as string;
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("orders"))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const o = this.tables.orders.find((x) => x["id"] === args["p_order_id"] && x["shop_id"] === shopId);
      if (!o) return json({ code: "P0001", message: "not_found" }, 400);
      const already = o["payment_status"] !== "unpaid";
      const r = this.recordPayment(o);
      if (r) return r;
      return json({ order_id: o["id"], paid_at: o["paid_at"], already });
    }
    if (fn === "ship_orders") {
      // 0022 の再現（番号の検査は簡略）
      const shopId = args["p_shop_id"] as string;
      if (!uid || !this.ownedShopIds(uid).has(shopId)) return json({ code: "42501", message: "shop_not_found" }, 403);
      const r = { shipped: 0, updated: 0, invalid: 0, missing: [] as number[] };
      for (const it of (args["p_items"] as Row[]) ?? []) {
        const tracking = String(it["tracking"] ?? "").replace(/[\s-]/g, "");
        if (!/^[0-9]{1,9}$/.test(String(it["number"])) || !/^[0-9A-Za-z]{4,40}$/.test(tracking)) {
          r.invalid++;
          continue;
        }
        const o = this.tables.orders.find((x) => x["shop_id"] === shopId && x["number"] === Number(it["number"]) && ["pending", "paid", "shipped"].includes(String(x["status"])));
        if (!o) {
          r.missing.push(Number(it["number"]));
          continue;
        }
        Object.assign(o, { tracking_carrier: it["carrier"], tracking_number: tracking });
        if (o["status"] === "paid" || o["status"] === "pending") {
          Object.assign(o, { status: "shipped", shipped_at: new Date().toISOString() });
          this.enqueue(shopId, "order.shipped", { order_id: o["id"], order_number: o["number"], shop_id: shopId, status: "shipped" });
          r.shipped++;
        } else r.updated++;
      }
      return json(r);
    }
    // 0038 / 0039（簡略。権限と値の検査の本物は test/db/image-import-queue.test.ts）
    if (fn === "banto_plan_usage") {
      if (!uid || !this.orgMembers.some((m) => m.user_id === uid && m.role !== "member")) return json({ code: "42501", message: "forbidden" }, 403);
      return json({ limits: this.siteSettings["plan_limits"] ?? {}, usage: { shops: this.tables.shops.length, products: this.tables.products.length, customers: this.tables.customers.length, members: this.orgMembers.length, mail_per_day: this.memberChallenges.length + this.orgInvitations.length } });
    }
    if (fn === "site_settings_set") {
      if (args["p_key"] === "plan_limits") return json({ code: "42501", message: "forbidden" }, 403); // 0052: 組織の owner / admin は書けない
      if (!uid || !this.orgMembers.some((m) => m.user_id === uid && m.role !== "member")) return json({ code: "42501", message: "forbidden" }, 403);
      if (args["p_key"] !== "workers_plan" || !["free", "paid"].includes(String(args["p_value"]))) return json({ code: "P0001", message: "invalid_value" }, 400);
      this.siteSettings = { ...this.siteSettings, workers_plan: args["p_value"] };
      return json(this.siteSettings);
    }
    if (fn.startsWith("image_import_")) {
      const shopId = args["p_shop_id"] as string;
      // 本物（0039）は banto_shop_perm(p_shop_id, 'catalog')。owner / admin のほか catalog の項目の member も通す
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("catalog"))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const mine = this.imageJobs.filter((j) => j.shop_id === shopId);
      if (fn === "image_import_enqueue") {
        const r = { queued: 0, skipped: 0, missing: 0 };
        for (const it of (args["p_items"] as Row[]) ?? []) {
          const p = this.tables.products.find((x) => x["shop_id"] === shopId && x["slug"] === it["slug"]);
          if (!p) {
            r.missing++;
            continue;
          }
          for (const u of (it["urls"] as { url: string; tag: string }[]) ?? []) {
            const have = this.tables.product_images.some((i) => i["product_id"] === p["id"] && String(i["storage_key"]).includes(u.tag));
            const job = this.imageJobs.find((j) => j.product_id === p["id"] && j.url === u.url);
            if (have || (job && job.status !== "failed")) r.skipped++;
            else if (job) Object.assign(job, { status: "pending", attempts: 0, last_error: null }) && r.queued++;
            else {
              this.imageJobs.push({ id: ++this.seq, shop_id: shopId, product_id: p["id"] as string, url: u.url, status: "pending", attempts: 0, last_error: null });
              r.queued++;
            }
          }
        }
        return json(r);
      }
      if (fn === "image_import_summary") {
        const n = (st: string) => mine.filter((j) => j.status === st).length;
        const plan = this.siteSettings["workers_plan"] === "paid" ? "paid" : "free";
        return json({ pending: n("pending"), running: n("running"), done: n("done"), failed: n("failed"), last_done_at: null, batch: plan === "paid" ? 150 : 12, plan,
          failures: mine.filter((j) => j.status === "failed").map((j) => ({ slug: this.tables.products.find((p) => p["id"] === j.product_id)?.["slug"], url: j.url, code: j.last_error })) });
      }
      if (fn === "image_import_cancel") {
        const before = this.imageJobs.length;
        this.imageJobs = this.imageJobs.filter((j) => !(j.shop_id === shopId && (j.status === "pending" || j.status === "failed")));
        return json(before - this.imageJobs.length);
      }
      if (fn === "image_import_resolve") {
        const hit = mine.filter((j) => j.product_id === args["p_product_id"] && j.url === args["p_url"] && (j.status === "pending" || j.status === "failed"));
        for (const j of hit) Object.assign(j, { status: "done", last_error: null });
        return json(hit.length);
      }
      if (fn === "image_import_retry") {
        const failed = mine.filter((j) => j.status === "failed");
        for (const j of failed) Object.assign(j, { status: "pending", attempts: 0, last_error: null });
        return json(failed.length);
      }
    }
    if (fn === "import_tax_classes") {
      if (!uid || !this.ownedShopIds(uid).has(args["p_shop_id"] as string)) return json({ code: "42501", message: "shop_not_found" }, 403);
      let n = 0;
      for (const it of (args["p_items"] as Row[]) ?? []) {
        const p = this.tables.products.find((x) => x["shop_id"] === args["p_shop_id"] && x["slug"] === it["slug"]);
        if (p && ["standard", "reduced", "exempt"].includes(String(it["tax_class"])) && p["tax_class"] !== it["tax_class"]) {
          p["tax_class"] = it["tax_class"];
          n++;
        }
      }
      return json(n);
    }
    if (fn === "shop_secret_save") {
      if (!uid || !this.ownedShopIds(uid).has(args["p_shop_id"] as string)) return json({ code: "42501", message: "shop_not_found" }, 403);
      this.tables.shop_secret_boxes = this.tables.shop_secret_boxes.filter((r) => !(r["shop_id"] === args["p_shop_id"] && r["purpose"] === args["p_purpose"]));
      if (args["p_secret_box"]) this.tables.shop_secret_boxes.push({ shop_id: args["p_shop_id"], purpose: args["p_purpose"], secret_box: args["p_secret_box"], updated_at: this.now() });
      return json(true);
    }
    if (fn === "coupon_grants_issue") {
      // 0024 から項目 marketing
      if (!uid || !(this.ownedShopIds(uid).has(args["p_shop_id"] as string) || this.memberPerms(uid, args["p_shop_id"]).includes("marketing"))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const c = this.tables.coupon_campaigns.find((x) => x["id"] === args["p_campaign_id"] && x["shop_id"] === args["p_shop_id"]);
      if (!c) return json({ code: "P0001", message: "campaign_not_found" }, 400);
      const days = c["grant_valid_days"] ? Number(c["grant_valid_days"]) : null;
      const expires = days ? new Date(Date.now() + days * 86400_000).toISOString() : (c["ends_at"] ?? null);
      let n = 0;
      for (const cid of (args["p_customer_ids"] as string[]) ?? []) {
        if (!this.tables.customers.some((x) => x["shop_id"] === args["p_shop_id"] && x["id"] === cid)) continue;
        if (this.tables.coupon_grants.some((g) => g["campaign_id"] === c["id"] && g["customer_id"] === cid && (g["status"] === "available" || g["status"] === "held"))) continue;
        this.addGrant(String(args["p_shop_id"]), String(c["id"]), { customer_id: cid, expires_at: expires });
        n++;
      }
      for (let i = 0; i < Number(args["p_count"] ?? 0); i++) {
        this.addGrant(String(args["p_shop_id"]), String(c["id"]), { expires_at: expires });
        n++;
      }
      return json({ issued: n });
    }
    if (fn === "coupon_grant_revoke") {
      // 0024 から項目 marketing
      if (!uid || !(this.ownedShopIds(uid).has(args["p_shop_id"] as string) || this.memberPerms(uid, args["p_shop_id"]).includes("marketing"))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const g = this.tables.coupon_grants.find((x) => x["id"] === args["p_grant_id"] && x["shop_id"] === args["p_shop_id"] && x["status"] === "available");
      if (g) g["status"] = "revoked";
      return json(Boolean(g));
    }
    // 0059: 管理画面の部分一致の検索（本物は権限を 1 回確かめて RLS の外でインデックスを使う）
    if (fn === "admin_search_ids") {
      const shopId = String(args["p_shop_id"]);
      const kind = String(args["p_kind"]) as "products" | "orders" | "customers";
      // 本物と同じく、その種類の項目を持つメンバーも（0059）
      const kindPerm = ({ products: "catalog", orders: "orders", customers: "customers" } as Record<string, string>)[kind] ?? "";
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes(kindPerm))) return json({ code: "42501", message: "forbidden" }, 403);
      const raw = String(args["p_q"] ?? "").trim();
      const q = raw.toLowerCase();
      const f = (args["p_filters"] ?? {}) as Record<string, string>;
      // 0132: 並び・キーワードの読み取り・条件（本物は supabase/migrations/0132_admin_search.sql、test/db/admin-search.test.ts）
      const desc = f["sort"] !== "old";
      const has = (v: unknown) => q !== "" && typeof v === "string" && v.toLowerCase().includes(q);
      // 「+81 (0)90-…」の括弧の 0 も吸収する（0134）
      const jpPhone = (v: string) => v.replace(/[^0-9]/g, "").replace(/^810?/, "0");
      const digits = raw.replace(/[^0-9]/g, "");
      const phone = /^[0-9+() -]{10,20}$/.test(raw) && digits.length >= 10 && digits.length <= 13 ? jpPhone(raw) : null;
      const track = /^[0-9A-Za-z-]{4,60}$/.test(raw) && raw.replace(/-/g, "").length <= 40 ? raw.replace(/-/g, "") : null;
      const num = /^#?\d{1,9}$/.test(raw) ? Number(raw.replace(/^#/, "")) : null;
      const jst = (d: string, plus = 0) => new Date(Date.parse(`${d}T00:00:00+09:00`) + plus * 86400000).toISOString();
      const inStock = (productId: unknown) => this.tables.skus.some((k) => k["product_id"] === productId && this.tables.inventory.some((i) => i["sku_id"] === k["id"] && Number(i["available"]) > 0));
      const afterK = args["p_after_k"] as string | null;
      const afterId = args["p_after_id"] as string | null;
      const rows = this.tables[kind]
        .filter((r) => r["shop_id"] === shopId)
        .filter((r) => {
          if (kind === "products") {
            const bySku = q !== "" && this.tables.skus.some((k) => k["shop_id"] === shopId && k["product_id"] === r["id"] && (k["code"] === raw || k["gtin"] === raw));
            const cats = [r["category_id"], ...((r["extra_category_ids"] as unknown[] | undefined) ?? [])];
            return (
              (!q || has(r["name"]) || has(r["slug"]) || bySku) &&
              (f["state"] !== "published" || r["published"] === true) &&
              (f["state"] !== "draft" || r["published"] !== true) &&
              (!f["category"] || !/^[0-9a-f-]{36}$/.test(f["category"]) || cats.includes(f["category"])) &&
              (f["stock"] !== "out" || !inStock(r["id"])) &&
              (f["stock"] !== "in" || inStock(r["id"]))
            );
          }
          if (kind === "orders") {
            const addr = (r["shipping_address"] ?? {}) as Record<string, unknown>;
            const total = Number(r["total_jpy"]);
            const created = String(r["created_at"]);
            const tags = (r["tags"] as string[] | undefined) ?? [];
            return (
              (!q || has(r["customer_email"]) || has(r["customer_name"]) || r["payment_ref"] === raw || (num !== null && Number(r["number"]) === num) || (phone !== null && jpPhone(String(addr["phone"] ?? "")) === phone) || (track !== null && r["tracking_number"] === track)) &&
              (!f["status"] || r["status"] === f["status"]) &&
              (!f["payment"] || r["payment_provider"] === f["payment"]) &&
              (!/^\d{4}-\d{2}-\d{2}$/.test(f["from"] ?? "") || created >= jst(f["from"]!)) &&
              (!/^\d{4}-\d{2}-\d{2}$/.test(f["to"] ?? "") || created < jst(f["to"]!, 1)) &&
              (!/^\d{1,9}$/.test(f["min"] ?? "") || total >= Number(f["min"])) &&
              (!/^\d{1,9}$/.test(f["max"] ?? "") || total <= Number(f["max"])) &&
              (!f["tag"] || tags.includes(f["tag"].trim()))
            );
          }
          const attrs = (r["attributes"] ?? {}) as Record<string, unknown>;
          const consent = r["marketing_consent"];
          return (
            (!q || has(r["email"]) || has(r["name"])) &&
            (!f["field"] || !f["value"] || String(attrs[f["field"]] ?? "").toLowerCase().includes(f["value"].toLowerCase())) &&
            (f["consent"] !== "yes" || consent === true) && (f["consent"] !== "no" || consent === false) && (f["consent"] !== "none" || consent === null || consent === undefined)
          );
        })
        .filter((r) => {
          if (!afterK || !afterId) return true;
          const k = String(r["created_at"]);
          const id = String(r["id"]);
          return desc ? k < afterK || (k === afterK && id < afterId) : k > afterK || (k === afterK && id > afterId);
        })
        .sort((a, b) => {
          const cmp = String(a["created_at"]) === String(b["created_at"]) ? (String(a["id"]) < String(b["id"]) ? -1 : 1) : String(a["created_at"]) < String(b["created_at"]) ? -1 : 1;
          return desc ? -cmp : cmp;
        });
      return json(rows.slice(0, Math.min(Number(args["p_limit"] ?? 50), 1000)).map((r) => r["id"]));
    }
    if (fn === "coupon_grant_counts") {
      if (!uid || !this.ownedShopIds(uid).has(String(args["p_shop_id"]))) return json(null);
      const out: Record<string, number> = { available: 0, held: 0, used: 0, revoked: 0 };
      for (const g of this.tables.coupon_grants) if (g["shop_id"] === args["p_shop_id"] && g["campaign_id"] === args["p_campaign_id"]) out[String(g["status"])] = (out[String(g["status"])] ?? 0) + 1;
      return json(out);
    }
    if (fn === "coupon_stats" || fn === "coupon_stats_for") {
      if (!uid || !this.ownedShopIds(uid).has(args["p_shop_id"] as string)) return json(null);
      const out: Record<string, { used: number; held: number }> = {};
      // 0059: coupon_stats_for は渡したキャンペーンの分だけ
      const only = fn === "coupon_stats_for" ? new Set(args["p_campaign_ids"] as string[]) : null;
      for (const r of this.tables.coupon_redemptions.filter((x) => x["shop_id"] === args["p_shop_id"] && (!only || only.has(String(x["campaign_id"]))))) {
        const s = (out[String(r["campaign_id"])] ??= { used: 0, held: 0 });
        if (r["status"] === "used") s.used++;
        if (r["status"] === "held") s.held++;
      }
      return json(out);
    }
    if (fn === "shop_oauth_client_save" || fn === "shop_oauth_client_delete") {
      const shopId = String(args["p_shop_id"]);
      if (!this.ownedShopIds(uid).has(shopId) && !this.memberPerms(uid, shopId).includes("integrations")) return json({ code: "42501", message: "shop_not_found" }, 403);
      const shop = this.tables.shops.find((x) => x["id"] === shopId)!;
      const settings = { ...((shop["settings"] ?? {}) as Row) };
      const oauth = { ...((settings["oauth"] ?? {}) as Row) };
      const provider = String(args["p_provider"]);
      const i = this.oauthClients.findIndex((x) => x["shop_id"] === shopId && x["provider"] === provider);
      if (fn === "shop_oauth_client_delete") {
        if (i >= 0) this.oauthClients.splice(i, 1);
        delete oauth[provider];
      } else {
        const clientId = String(args["p_client_id"] ?? "").trim();
        if (!clientId || /\s/.test(clientId)) return json({ code: "P0001", message: "invalid_client_id" }, 400);
        if (args["p_secret_box"] == null && i < 0) return json({ code: "P0001", message: "secret_required" }, 400);
        const row = { shop_id: shopId, provider, client_id: clientId, secret_box: args["p_secret_box"] ?? this.oauthClients[i]!["secret_box"] };
        if (i >= 0) this.oauthClients[i] = row;
        else this.oauthClients.push(row);
        // 0131 からはほかの鍵（友だち追加の設定）を残す
        const keep = oauth[provider] && typeof oauth[provider] === "object" ? (oauth[provider] as Row) : {};
        oauth[provider] = { ...keep, client_id: clientId };
      }
      settings["oauth"] = oauth;
      shop["settings"] = settings;
      return new Response(null, { status: 204 });
    }
    if (fn === "customer_marketing_consent_withdraw") {
      if (!this.ownedShopIds(uid).has(String(args["p_shop_id"]))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const cur = this.tables.customers.find((c) => c["shop_id"] === args["p_shop_id"] && c["id"] === args["p_customer_id"]);
      if (!cur || cur["marketing_consent"] === false) return json(false);
      cur["marketing_consent"] = false; cur["marketing_consent_at"] = this.now(); cur["marketing_consent_source"] = "admin";
      return json(true);
    }
    if (fn === "customer_line_marketing_consent_withdraw") {
      if (!this.ownedShopIds(uid).has(String(args["p_shop_id"]))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const cur = this.tables.customers.find((c) => c["shop_id"] === args["p_shop_id"] && c["id"] === args["p_customer_id"]);
      if (!cur || cur["line_marketing_consent"] === false) return json(false);
      cur["line_marketing_consent"] = false; cur["line_marketing_consent_at"] = this.now(); cur["line_marketing_consent_source"] = "admin";
      return json(true);
    }
    if (fn === "member_passkeys_reset") {
      if (!this.ownedShopIds(uid).has(String(args["p_shop_id"]))) return json({ code: "42501", message: "forbidden" }, 403);
      const before = this.memberPasskeys.length;
      this.memberPasskeys.splice(0, this.memberPasskeys.length, ...this.memberPasskeys.filter((k) => !(k["shop_id"] === args["p_shop_id"] && k["customer_id"] === args["p_customer_id"])));
      return json(before - this.memberPasskeys.length);
    }
    // 0048: 運営者が会員の独自項目を直す（定義に無い鍵は断る。渡した鍵だけ重ね、null で消す）
    if (fn === "views_add" || fn === "views_remove") {
      // 0135: その画面の項目の人だけ。並びは今の値から 1 つ足す / 名前で消す（形と大きさの検査の本物は test/db/admin-views.test.ts）
      const shopId = String(args["p_shop_id"]);
      const screen = String(args["p_screen"]);
      const perm = ({ orders: "orders", customers: "customers", products: "catalog", inquiries: "support" } as Record<string, string>)[screen];
      if (!perm) return json({ code: "22023", message: "invalid_screen" }, 400);
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes(perm))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const shop = this.tables.shops.find((x) => x["id"] === shopId)!;
      const settings = (shop["settings"] ?? {}) as Row;
      const name = String(args["p_name"] ?? "").trim();
      const cur = ((Array.isArray(settings[`views_${screen}`]) ? settings[`views_${screen}`] : []) as { name: string }[]).filter((v) => v.name !== name);
      if (fn === "views_add" && (!name || name.length > 40)) return json({ code: "22023", message: "invalid_view_name" }, 400);
      const out = fn === "views_add" ? [...cur, { name, query: args["p_query"] }] : cur;
      if (out.length > 20) return json({ code: "22023", message: "views_full" }, 400);
      shop["settings"] = { ...settings, [`views_${screen}`]: out };
      return json(out);
    }
    if (fn === "shop_home") {
      // 0139: 見る人の項目にある分だけ数える（本物は test/db/shop-home.test.ts）
      const shopId = String(args["p_shop_id"]);
      const owns = !!uid && this.ownedShopIds(uid).has(shopId);
      const perms = owns ? null : uid ? this.memberPerms(uid, shopId) : [];
      if (!owns && !this.orgMemberShops.some((m) => m.user_id === uid && m.shop_id === shopId)) return json({ code: "42501", message: "shop_not_found" }, 403);
      const has = (p: string) => owns || perms!.includes(p);
      const shop = this.tables.shops.find((x) => x["id"] === shopId)!;
      const orders = this.tables.orders.filter((o) => o["shop_id"] === shopId);
      const products = this.tables.products.filter((p) => p["shop_id"] === shopId);
      const out: Row = {};
      if (has("orders")) out["orders"] = { to_ship: orders.filter((o) => o["status"] === "paid").length };
      if (has("reports")) {
        const recent = orders.filter((o) => (o["status"] === "paid" || o["status"] === "shipped") && Date.parse(String(o["created_at"])) >= Date.now() - 30 * 86400_000);
        out["sales"] = { orders: recent.length, revenue_jpy: recent.reduce((n, o) => n + Number(o["total_jpy"]), 0) };
      }
      if (has("catalog")) {
        const published = new Set(products.filter((p) => p["published"]).map((p) => p["id"]));
        const out0 = this.tables.skus.filter((k) => k["shop_id"] === shopId && published.has(k["product_id"]) && Number(this.tables.inventory.find((i) => i["sku_id"] === k["id"])?.["available"] ?? 0) === 0).length;
        out["catalog"] = { out_of_stock: out0, drafts: products.filter((p) => !p["published"]).length, products: products.length };
      }
      if (has("support")) out["support"] = { waiting: this.tables.inquiries.filter((q) => q["shop_id"] === shopId && q["status"] === "waiting_shop" && !(q["origin"] === "form" && !q["email_verified_at"])).length };
      if (has("content")) out["content"] = { scheduled: 0, drafts: 0 };
      if (owns) out["setup"] = { legal: Boolean(shop["legal_notice"] && shop["privacy_policy"] && shop["return_policy"]), product: products.some((p) => p["published"]), published: Boolean(shop["published"]) };
      return json(out);
    }
    if (fn === "product_images_order") {
      // 0138: 項目 catalog の人だけ。その商品の画像ちょうど全部を受け取り、0 から振り直す（本物は test/db/product-images-order.test.ts）
      const shopId = String(args["p_shop_id"]);
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("catalog"))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const mine = this.tables.product_images.filter((i) => i["shop_id"] === shopId && i["product_id"] === args["p_product_id"]);
      const ids = (Array.isArray(args["p_ids"]) ? args["p_ids"] : []) as string[];
      if (new Set(ids).size !== ids.length || ids.length !== mine.length || ids.some((id) => !mine.some((i) => i["id"] === id))) return json({ code: "22023", message: "invalid_images" }, 400);
      let n = 0;
      ids.forEach((id, i) => { const row = mine.find((x) => x["id"] === id)!; if (row["sort_order"] !== i) { row["sort_order"] = i; n++; } });
      return json(n);
    }
    if (fn === "catalog_bulk_update") {
      // 0137: 項目 catalog の人だけ。開いたときの値と比べ、誤りが 1 つでもあれば何も変えない（形の決まりの本物は test/db/catalog-bulk.test.ts）
      const shopId = String(args["p_shop_id"]);
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("catalog"))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const changes = (Array.isArray(args["p_changes"]) ? args["p_changes"] : []) as Row[];
      const text = (row: Row, col: string): string | null => {
        const v = row[col];
        if (col === "tags") return ((v as string[] | undefined) ?? []).join(", ") || null;
        if (col === "tax_class") return String(v ?? "standard");
        return v === null || v === undefined ? null : String(v);
      };
      const errors: Row[] = [];
      const rows = new Map<Row, Row>();
      for (const x of changes) {
        const table = x["kind"] === "product" ? this.tables.products : this.tables.skus;
        const row = table.find((r) => r["id"] === x["id"] && r["shop_id"] === shopId);
        const base = { kind: x["kind"], id: x["id"], col: x["col"] };
        if (!row) { errors.push({ ...base, error: "not_found" }); continue; }
        const col = String(x["col"]);
        const to = x["to"] == null ? null : String(x["to"]).trim() || null;
        const norm = (v: unknown) => (typeof v === "string" ? v.trim() || null : null);
        if (norm(text(row, col)) !== norm(x["from"])) { errors.push({ ...base, error: "changed", current: text(row, col) }); continue; }
        const ok = col === "name" ? to !== null && to.length <= 200 : col === "published" ? to === "true" || to === "false" : col === "price_jpy" ? to !== null && /^\d{1,9}$/.test(to) : col === "compare_at_price_jpy" ? to === null || /^\d{1,9}$/.test(to) : col === "gtin" ? to === null || /^(\d{8}|\d{12,14})$/.test(to) : col === "category_id" ? to === null || this.tables.categories.some((k) => k["id"] === to && k["shop_id"] === shopId) : true;
        if (!ok) { errors.push({ ...base, error: "invalid" }); continue; }
        rows.set(row, { ...(rows.get(row) ?? {}), [col]: to });
      }
      for (const [row, vals] of rows) {
        if (!("price_jpy" in vals) && !("compare_at_price_jpy" in vals)) continue;
        const price = Number(vals["price_jpy"] ?? row["price_jpy"]);
        const cmp = "compare_at_price_jpy" in vals ? vals["compare_at_price_jpy"] : row["compare_at_price_jpy"];
        if (cmp != null && Number(cmp) <= price) errors.push({ kind: "sku", id: row["id"], col: "compare_at_price_jpy" in vals ? "compare_at_price_jpy" : "price_jpy", error: "compare_at_low" });
      }
      if (errors.length > 0) return json({ ok: false, errors });
      let products = 0;
      let skus = 0;
      for (const [row, vals] of rows) {
        for (const [col, v] of Object.entries(vals)) {
          row[col] = col === "published" ? v === "true" : col === "price_jpy" || col === "compare_at_price_jpy" ? (v == null ? null : Number(v)) : col === "tags" ? normalizeTags(String(v ?? "").split(",")) : v;
        }
        if (this.tables.products.includes(row)) products++;
        else skus++;
      }
      return json({ ok: true, products, skus });
    }
    if (fn === "stock_adjust" || fn === "stock_count" || fn === "inventory_list") {
      // 0136: 項目 catalog の人だけ（形の決まり・全部か無しか・同時の更新の本物は test/db/inventory-ops.test.ts）
      const shopId = String(args["p_shop_id"]);
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("catalog"))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const inv = (skuId: unknown) => this.tables.inventory.find((i) => i["sku_id"] === skuId && i["shop_id"] === shopId);
      const sku = (skuId: unknown) => this.tables.skus.find((k) => k["id"] === skuId && k["shop_id"] === shopId);
      const items = (Array.isArray(args["p_items"]) ? args["p_items"] : []) as Row[];
      if (fn === "stock_adjust") {
        if (items.some((x) => !Number.isInteger(x["delta"]) || !inv(x["sku_id"]))) return json({ code: "22023", message: "invalid_items" }, 400);
        const after = new Map<unknown, number>();
        for (const x of items) after.set(x["sku_id"], (after.get(x["sku_id"]) ?? Number(inv(x["sku_id"])!["available"])) + Number(x["delta"]));
        for (const [id, n] of after) if (n < 0) return json({ code: "P0001", message: `insufficient_stock:${String(sku(id)!["code"])}` }, 400);
        for (const [id, n] of after) inv(id)!["available"] = n;
        return json([...after].map(([sku_id, available]) => ({ sku_id, available })));
      }
      if (fn === "stock_count") {
        if (items.some((x) => !Number.isInteger(x["expected"]) || !Number.isInteger(x["available"]) || Number(x["available"]) < 0 || !inv(x["sku_id"]))) return json({ code: "22023", message: "invalid_items" }, 400);
        const conflicts = items
          .filter((x) => Number(inv(x["sku_id"])!["available"]) !== x["expected"])
          .map((x) => ({ sku_id: x["sku_id"], code: sku(x["sku_id"])!["code"], expected: x["expected"], current: inv(x["sku_id"])!["available"], available: x["available"] }));
        if (conflicts.length > 0) return json({ ok: false, conflicts });
        let updated = 0;
        for (const x of items) if (inv(x["sku_id"])!["available"] !== x["available"]) { inv(x["sku_id"])!["available"] = x["available"]; updated++; }
        return json({ ok: true, updated });
      }
      const q = String(args["p_q"] ?? "").trim();
      const after = args["p_after_code"] == null ? null : String(args["p_after_code"]);
      const rows = this.tables.skus
        .filter((k) => k["shop_id"] === shopId)
        .map((k) => ({ k, p: this.tables.products.find((p) => p["id"] === k["product_id"])!, i: inv(k["id"])! }))
        .filter(({ k, p }) => !q || k["code"] === q || k["gtin"] === q || String(p["name"]).toLowerCase().includes(q.toLowerCase()) || String(k["code"]).toLowerCase().includes(q.toLowerCase()))
        .filter(({ i }) => args["p_stock"] !== "out" || Number(i["available"]) === 0)
        .filter(({ k }) => after === null || String(k["code"]) > after)
        .sort((x, y) => (String(x.k["code"]) < String(y.k["code"]) ? -1 : 1))
        .slice(0, Math.min(Math.max(Number(args["p_limit"] ?? 100), 1), 500));
      return json(rows.map(({ k, p, i }) => ({ sku_id: k["id"], code: k["code"], gtin: k["gtin"] ?? null, name: k["name"] ?? null, options: k["options"] ?? {}, product_id: p["id"], product_name: p["name"], available: i["available"] })));
    }
    if (fn === "customer_set_note") {
      // 0133: 項目 customers の人だけ。2,000 字まで、空は消す（本物は test/db/customer-stats-note.test.ts）
      const shopId = String(args["p_shop_id"]);
      if (!uid || !(this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes("customers"))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const note = String(args["p_note"] ?? "").replace(/\r\n/g, "\n").trim();
      if (note.length > 2000) return json({ code: "22023", message: "note_too_long" }, 400);
      const row = this.tables.customers.find((x) => x["shop_id"] === shopId && x["id"] === args["p_customer_id"]);
      if (!row) return json({ code: "P0002", message: "customer_not_found" }, 404);
      row["note"] = note || null;
      return json(null);
    }
    if (fn === "customer_set_attributes") {
      if (!this.ownedShopIds(uid).has(String(args["p_shop_id"]))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const cur = this.tables.customers.find((c) => c["shop_id"] === args["p_shop_id"] && c["id"] === args["p_customer_id"]);
      if (!cur) return json({ code: "P0001", message: "customer_not_found" }, 400);
      const shopRow = this.tables.shops.find((x) => x["id"] === args["p_shop_id"]);
      const defs = ((shopRow?.["settings"] as Row | undefined)?.["customer_fields"] as Row[] | undefined) ?? [];
      const next = { ...((cur["attributes"] as Row | undefined) ?? {}) };
      for (const [k, v] of Object.entries((args["p_values"] ?? {}) as Row)) {
        const d = defs.find((x) => x["key"] === k);
        if (!d) return json({ code: "P0001", message: `invalid_attribute_${k}` }, 400);
        if (v === null) { delete next[k]; continue; }
        if (d["type"] === "select" && !((d["options"] as string[] | undefined) ?? []).includes(String(v))) return json({ code: "P0001", message: `invalid_attribute_${k}` }, 400);
        if (d["type"] === "number" && typeof v !== "number") return json({ code: "P0001", message: `invalid_attribute_${k}` }, 400);
        next[k] = v;
      }
      cur["attributes"] = next;
      cur["updated_at"] = this.now();
      return json(next);
    }
    if (fn === "customer_coupon_grants") {
      // 0191。会員の詳細の「クーポン」。項目 customers、注文の番号は項目 orders もある人だけ
      const shopId = String(args["p_shop_id"]);
      const can = (p: string) => this.ownedShopIds(uid).has(shopId) || this.memberPerms(uid, shopId).includes(p);
      if (!can("customers")) return json({ code: "42501", message: "shop_not_found" }, 403);
      return json(this.customerCouponGrants(shopId, String(args["p_customer_id"]), Number(args["p_limit"] ?? 50), (args["p_before"] as Row | null) ?? null, can("orders")));
    }
    if (fn === "customer_login_providers") {
      // 0168。会員の詳細の「LINE・Google の連携」（ID は返さない）。項目 customers
      const shopId = String(args["p_shop_id"]);
      if (!this.ownedShopIds(uid).has(shopId) && !this.memberPerms(uid, shopId).includes("customers")) return json({ code: "42501", message: "shop_not_found" }, 403);
      return json([...new Set(this.memberIdentities.filter((i) => i["shop_id"] === shopId && i["customer_id"] === args["p_customer_id"]).map((i) => String(i["provider"])))].sort());
    }
    if (fn === "member_identities_import") {
      // 0168。DB の本物は test/db/member-identity-import.test.ts。ここは画面のテスト用の写し（owner / admin だけ・ちょうど 1 人・上書きしない）
      const shopId = String(args["p_shop_id"]);
      if (!this.ownedShopIds(uid).has(shopId)) return json({ code: "42501", message: "shop_not_found" }, 403);
      const match = String(args["p_match"]);
      const mk = args["p_match_key"] == null ? "" : String(args["p_match_key"]);
      if (!["email", "external_ref", "attribute"].includes(match)) return json({ code: "P0001", message: "invalid_match" }, 400);
      if (match !== "email" && !mk) return json({ code: "P0001", message: "invalid_match_key" }, 400);
      const shopRow = this.tables.shops.find((x) => x["id"] === shopId);
      const defs = ((shopRow?.["settings"] as Record<string, unknown> | undefined)?.["customer_fields"] as { key: string }[] | undefined) ?? [];
      if (match === "attribute" && !defs.some((d) => d.key === mk)) return json({ code: "P0001", message: "invalid_match_key" }, 400);
      const rows = args["p_rows"] as Record<string, unknown>[];
      if (this.identityImportFailAfter !== null && this.identityImportCalls++ >= this.identityImportFailAfter) return json({ code: "57014", message: "canceling statement due to statement timeout" }, 500);
      if (rows.length > 500) return json({ code: "P0001", message: "too_many_rows" }, 400);
      const counts: Record<string, number> = { linked: 0, unchanged: 0, not_found: 0, ambiguous: 0, invalid: 0, subject_taken: 0, member_has_other: 0 };
      const issues: Record<string, unknown>[] = [];
      const added: Row[] = [];
      rows.forEach((r, idx) => {
        const key = String(r["key"] ?? "").trim();
        const line = r["line"] ? String(r["line"]) : "";
        const google = r["google"] ? String(r["google"]) : "";
        if (!key || (!line && !google) || (line && !/^U[0-9a-f]{32}$/.test(line)) || (google && !/^[0-9]{1,200}$/.test(google))) {
          counts["invalid"]!++;
          issues.push({ row: idx, reason: "invalid" });
          return;
        }
        const hits = this.tables.customers.filter((c) => {
          if (c["shop_id"] !== shopId) return false;
          if (match === "email") return String(c["email"] ?? "").toLowerCase() === key.toLowerCase();
          if (match === "external_ref") {
            const ref = c["external_ref"] as Record<string, unknown> | null | undefined;
            return ref?.["provider"] === mk && ref?.["id"] === key;
          }
          const a = c["attributes"] as Record<string, unknown> | null | undefined;
          return a?.[mk] != null && String(a[mk]) === key;
        });
        if (hits.length !== 1) {
          const reason = hits.length === 0 ? "not_found" : "ambiguous";
          counts[reason]!++;
          issues.push({ row: idx, reason });
          return;
        }
        const cid = hits[0]!["id"];
        for (const [provider, subject] of [["line", line], ["google", google]] as const) {
          if (!subject) continue;
          const all = [...this.memberIdentities, ...added];
          const owner = all.find((i) => i["shop_id"] === shopId && i["provider"] === provider && i["subject"] === subject);
          const other = all.find((i) => i["shop_id"] === shopId && i["provider"] === provider && i["customer_id"] === cid);
          if (owner && owner["customer_id"] === cid) counts["unchanged"]!++;
          else if (owner || other) {
            const reason = owner ? "subject_taken" : "member_has_other";
            counts[reason]!++;
            issues.push({ row: idx, provider, reason });
          } else {
            added.push({ shop_id: shopId, provider, subject, customer_id: cid });
            counts["linked"]!++;
          }
        }
      });
      if (!args["p_dry_run"]) this.memberIdentities.push(...added);
      return json({ counts, issues, dry_run: Boolean(args["p_dry_run"]) });
    }
    if (fn === "member_set_email") {
      if (!this.ownedShopIds(uid).has(String(args["p_shop_id"]))) return json({ code: "42501", message: "shop_not_found" }, 403);
      const email = String(args["p_email"] ?? "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ code: "P0001", message: "invalid_email" }, 400);
      const cur = this.tables.customers.find((c) => c["shop_id"] === args["p_shop_id"] && c["id"] === args["p_customer_id"]);
      if (!cur) return json({ code: "P0001", message: "customer_not_found" }, 400);
      if (this.tables.customers.some((c) => c["shop_id"] === args["p_shop_id"] && c !== cur && String(c["email"] ?? "").toLowerCase() === email)) return json({ code: "P0001", message: "email_taken" }, 400);
      const old = cur["email"] ?? null;
      cur["email"] = email;
      cur["session_epoch"] = Number(cur["session_epoch"] ?? 0) + 1;
      return json({ old_email: old, new_email: email });
    }
    if (fn === "mask_customer") {
      if (!uid || !this.ownedShopIds(uid).has(args["p_shop_id"] as string)) return json({ code: "42501", message: "shop_not_found" }, 403);
      let n = 0;
      for (const o of this.tables.orders) {
        if (o["shop_id"] === args["p_shop_id"] && String(o["customer_email"] ?? "").toLowerCase() === String(args["p_email"]).toLowerCase()) {
          Object.assign(o, { customer_email: null, customer_name: "[masked]", shipping_address: null });
          n++;
        }
      }
      // 0159: 会員の既定の住所と氏名も消す
      for (const m of this.tables.customers) {
        if (m["shop_id"] === args["p_shop_id"] && String(m["email"] ?? "").toLowerCase() === String(args["p_email"]).toLowerCase()) Object.assign(m, { default_address: null, name: null });
      }
      return json(n);
    }
    return json({ code: "PGRST202", message: `Could not find the function public.${fn}` }, 404);
  }

  /** 0024 の tryon_request の再現（在庫の条件付きの減算、全体の取り消し） */
  private tryonRequest(args: Row): Response {
    const shopId = args["p_shop_id"] as string;
    const fail = (message: string) => json({ code: "P0001", message }, 400);
    const link = this.tables.shop_stores.find((x) => x["store_id"] === args["p_store_id"] && x["shop_id"] === shopId && x["tryon"] !== false);
    const store = link && this.tables.stores.find((x) => x["id"] === link["store_id"] && x["active"] !== false);
    if (!store) return fail("store_not_available");
    const items = args["p_items"] as { sku_id: string; qty: number }[];
    const customer = args["p_customer"] as Row;
    if (!String(customer["customer_email"] ?? "").includes("@")) return fail("invalid_customer");
    const cid = customer["customer_id"] ? String(customer["customer_id"]) : null;
    const aud = cid ? this.memberAudienceIdsFor(shopId, cid) : [];
    for (const it of items) {
      const sku = this.tables.skus.find((k) => k["id"] === it.sku_id && k["shop_id"] === shopId);
      if (!sku || !this.productPublished(sku["product_id"])) return fail("sku_not_available");
      // 0129: 会員限定の商品は条件に合う会員だけ
      const prod = this.tables.products.find((p) => p["id"] === sku["product_id"]);
      if (prod?.["audience_id"] && !aud.includes(String(prod["audience_id"]))) return fail("sku_not_available");
      const inv = this.tables.inventory.find((i) => i["sku_id"] === it.sku_id)!;
      if (Number(inv["available"]) < it.qty) return fail("insufficient_stock");
    }
    const shop = this.tables.shops.find((x) => x["id"] === shopId)!;
    const number = Number(shop["tryon_seq"] ?? 0) + 1;
    shop["tryon_seq"] = number;
    const id = `tryon-${++this.seq}`;
    this.tables.tryon_requests.push({ id, shop_id: shopId, store_id: store["id"], number, status: "requested", visit_date: args["p_visit_date"] ?? null, hold_until: null, customer_id: customer["customer_id"] ?? null, customer_email: String(customer["customer_email"]).toLowerCase(), customer_name: customer["customer_name"] ?? null, customer_phone: customer["customer_phone"] ?? null, note: customer["note"] ?? null, restocked: false, created_at: this.now() });
    for (const it of items) {
      const inv = this.tables.inventory.find((i) => i["sku_id"] === it.sku_id)!;
      inv["available"] = Number(inv["available"]) - it.qty;
      this.tables.tryon_items.push({ id: `tryon-item-${++this.seq}`, shop_id: shopId, request_id: id, sku_id: it.sku_id, qty: it.qty, unit_price_jpy: this.tables.skus.find((k) => k["id"] === it.sku_id)!["price_jpy"] });
    }
    this.enqueue(shopId, "tryon.requested", { request_id: id, number, shop_id: shopId, store_id: store["id"], status: "requested", visit_date: args["p_visit_date"] ?? null, customer_id: customer["customer_id"] ?? null });
    return json({ id, number });
  }

  enqueue(shopId: string, event: string, payload: Row): number {
    let n = 0;
    for (const e of this.tables.hook_endpoints) {
      if (e["shop_id"] === shopId && e["enabled"] === true && (e["events"] as string[]).includes(event)) {
        this.tables.hook_deliveries.push({ id: `del-${++this.seq}`, shop_id: shopId, endpoint_id: e["id"], event, payload, status: "pending", attempts: 0, next_attempt_at: this.now(), last_status: null, last_error: null, created_at: this.now(), delivered_at: null });
        n++;
      }
    }
    return n;
  }

  /** 0028: 決済プラグイン（stripe / komoju / amazon_pay（0130））の、表示に要る設定だけ */
  paymentOptions(shopId: unknown): Row[] {
    const prefix = "https://banto.invalid/plugins/";
    return this.tables.hook_endpoints
      .filter((e) => e["shop_id"] === shopId && e["enabled"] === true && ["stripe", "komoju", "amazon_pay"].includes(String(e["url"]).slice(prefix.length)) && this.shopPublished(shopId))
      .map((e) => {
        const settings = (e["settings"] ?? {}) as Record<string, unknown>;
        const pick: Record<string, unknown> = {};
        for (const k of ["payment_types", "reservation_hours"]) if (k in settings) pick[k] = settings[k];
        return { id: String(e["url"]).slice(prefix.length), settings: pick };
      });
  }

  /** 0028 の banto_shop_public_json と同じ形（公開の settings だけ、Stripe の接続先は真偽値） */
  shopPublicJson(s: Row): Row {
    return {
      id: s["id"], slug: s["slug"], name: s["name"], published: s["published"],
      legal_notice: s["legal_notice"] ?? null, privacy_policy: s["privacy_policy"] ?? null, return_policy: s["return_policy"] ?? null,
      domain: s["domain"] ?? null, stripe_connected: Boolean(s["stripe_account_id"]),
      settings: publicShopSettings((s["settings"] ?? {}) as Record<string, unknown>),
      // 0094: SKU の選択肢の key → 表示名（テストは shops の行に option_names を置く）
      option_names: (s["option_names"] ?? {}) as Row,
      // 0115: 選択肢の値ごとの見本
      option_swatches: (s["option_swatches"] ?? {}) as Row,
      // 0127: 洗濯表示の記号の絵（モジュール care_labels が ON のときだけ）
      care_symbols: moduleOn(s, "care_labels") ? ((s["care_symbols"] ?? {}) as Row) : {},
      legal_links: this.legalLinksLive(s),
      // 0071: 公開中のテーマの版（独自ドメインのあるショップだけ）。テストは shops の行に theme_public を置く
      theme: s["domain"] && s["theme_public"] ? s["theme_public"] : null,
      // 0079: メニューに出すページ（モジュール pages が ON のショップの、公開中で nav のあるもの）
      pages_nav: moduleOn(s, "pages")
        ? this.tables.pages
            .filter((p) => p["shop_id"] === s["id"] && this.pageLive(p) && p["nav"] !== "none" && p["nav"] !== undefined && !p["audience_id"])
            .sort((a, b) => Number(a["sort_order"] ?? 0) - Number(b["sort_order"] ?? 0))
            .map((p) => ({ handle: p["handle"], title: p["title"], nav: p["nav"] }))
        : [],
      // 0081: メニューに出すブログ（モジュール blog が ON のショップの、nav のあるもの）
      blogs_nav: moduleOn(s, "blog")
        ? this.tables.blogs
            .filter((b) => b["shop_id"] === s["id"] && b["nav"] !== "none" && b["nav"] !== undefined)
            .sort((a, b) => Number(a["sort_order"] ?? 0) - Number(b["sort_order"] ?? 0))
            .map((b) => ({ handle: b["handle"], title: b["title"], nav: b["nav"] }))
        : [],
      // 0108: ゲストの行動を渡す連携があるか（モジュール event_relay が ON のときだけ）
      // 0110: お店の画面のダイアログ（モジュール dialogs が ON のとき。有効で期間内のもの、優先の高い順に 20）
      dialogs: moduleOn(s, "dialogs")
        ? this.tables.dialogs
            .filter((d) => d["shop_id"] === s["id"] && d["enabled"] !== false && (!d["starts_at"] || Date.parse(String(d["starts_at"])) <= Date.now()) && (!d["ends_at"] || Date.parse(String(d["ends_at"])) > Date.now()))
            .sort((a, b) => Number(b["priority"] ?? 0) - Number(a["priority"] ?? 0))
            .slice(0, 20)
            .map((d) => ({ id: d["id"], layout: d["layout"] ?? "bar", title: d["title"], body: d["body"] ?? "", image_url: d["image_url"] ?? null, buttons: d["buttons"] ?? [], coupon_code: d["coupon_code"] ?? null, audience: d["audience"] ?? "all", audience_id: d["audience_id"] ?? null, pages: d["pages"] ?? { kinds: ["all"] }, trigger: d["trigger"] ?? {}, snooze_days: d["snooze_days"] ?? 7 }))
        : [],
      relay_guests:
        moduleOn(s, "event_relay") &&
        this.tables.hook_endpoints.some(
          (e) => e["shop_id"] === s["id"] && e["enabled"] !== false && !String(e["url"]).startsWith("https://banto.invalid/") && FakeSupabase.relayEffective((e["manifest"] as Row | null)?.["storefront_events"] as Row | undefined, e["storefront_events"] as Row | undefined)?.["visitors"] === "all",
        ),
    };
  }

  /** 0062 の banto_legal_links_live: 最後の確認で生きていて、確認した URL が今の設定と同じものだけ */
  private legalLinksLive(s: Row): Record<string, string> {
    const urls = legalLinksOf((s["settings"] ?? {}) as Record<string, unknown>).urls;
    const state = (s["legal_links_state"] ?? {}) as Record<string, { url?: string; ok?: boolean } | undefined>;
    return Object.fromEntries(Object.entries(urls).filter(([k, url]) => state[k]?.ok === true && state[k]?.url === url));
  }

  /** 0062 の legal_links_record（設定と違う URL の結果は捨てる）。uid が null なら service_role */
  legalLinksRecord(shopId: unknown, results: Record<string, { url?: string; ok?: boolean }>, uid: string | null, service: boolean): Response {
    if (!service && !(this.ownedShopIds(uid).has(String(shopId)) || this.memberPerms(uid, shopId).includes("integrations"))) return json({ code: "42501", message: "forbidden" }, 403);
    const shop = this.tables.shops.find((x) => x["id"] === shopId);
    if (!shop) return json({ code: "P0001", message: "not_found" }, 400);
    const urls = legalLinksOf((shop["settings"] ?? {}) as Record<string, unknown>).urls;
    const prev = (shop["legal_links_state"] ?? {}) as Record<string, { url?: string } | undefined>;
    const state: Record<string, unknown> = {};
    for (const [k, url] of Object.entries(urls)) {
      const r = results[k];
      if (r && r.url === url && typeof r.ok === "boolean") state[k] = { url, ok: r.ok, checked_at: new Date().toISOString() };
      else if (prev[k]?.url === url) state[k] = prev[k];
    }
    shop["legal_links_state"] = state;
    this.legalLinkRecords.push({ shop_id: String(shopId), results });
    return json(state);
  }

  /** 0062 の legal_links_due（ここでは外の URL のあるショップを全部、未確認・設定と違う・期限切れのものだけ） */
  legalLinksDue(limit: number): Row[] {
    return this.tables.shops
      .map((s) => ({ s, cfg: legalLinksOf((s["settings"] ?? {}) as Record<string, unknown>) }))
      .filter(({ s, cfg }) => {
        const state = (s["legal_links_state"] ?? {}) as Record<string, { url?: string; checked_at?: string } | undefined>;
        return Object.entries(cfg.urls).some(([k, url]) => state[k]?.url !== url || Date.parse(state[k]?.checked_at ?? "") < Date.now() - cfg.check_hours * 3600_000);
      })
      .slice(0, limit)
      .map(({ s, cfg }) => ({ shop_id: s["id"], urls: cfg.urls }));
  }

  private shopPublicGet(args: Record<string, unknown>): Row | null {
    const s = this.tables.shops.find((x) => x["published"] === true && ((args["p_slug"] != null && x["slug"] === args["p_slug"]) || (args["p_domain"] != null && x["domain"] === args["p_domain"])));
    return s ? this.shopPublicJson(s) : null;
  }

  salesSummary(shopId: string, from: string, to: string, groupBy: string, timeZone: string | null = null): Row {
    const orders = this.tables.orders.filter((o) => o["shop_id"] === shopId && ["paid", "shipped"].includes(String(o["status"])) && String(o["created_at"]) >= from && String(o["created_at"]) < to);
    const items = this.tables.order_items.filter((i) => orders.some((o) => o["id"] === i["order_id"]));
    const revenue = orders.reduce((n, o) => n + Number(o["total_jpy"]), 0);
    const rows: Row[] = groupBy === "product"
      ? [...new Set(items.map((i) => String(i["sku_id"])))].map((sku) => ({ sku_code: this.tables.skus.find((k) => k["id"] === sku)?.["code"] ?? null, qty: items.filter((i) => i["sku_id"] === sku).reduce((n, i) => n + Number(i["qty"]), 0), revenue_jpy: items.filter((i) => i["sku_id"] === sku).reduce((n, i) => n + Number(i["qty"]) * Number(i["unit_price_jpy"]), 0) }))
      : orders.length ? [{ period: String(orders[0]!["created_at"]).slice(0, groupBy === "day" ? 10 : 7), orders: orders.length, revenue_jpy: revenue }] : [];
    return { from, to, group_by: groupBy, timezone: timeZone || "Asia/Tokyo", total: { orders: orders.length, revenue_jpy: revenue, items: items.reduce((n, i) => n + Number(i["qty"]), 0), avg_order_jpy: orders.length ? Math.round(revenue / orders.length) : 0 }, rows };
  }

  /** api_*: トークン検証 → shop 限定。本物の SQL は test/db/api.test.ts で検証 */
  /** 0097: 会員の独自項目のうち、どこかの条件（audiences）で使っている鍵だけ */
  memberAudienceAttrs(shopId: string, customerId: string): Record<string, unknown> {
    const keys = new Set<string>();
    const walk = (c: unknown): void => {
      if (!c || typeof c !== "object") return;
      const o = c as Row;
      for (const k of ["all", "any"]) if (Array.isArray(o[k])) (o[k] as unknown[]).forEach(walk);
      if (o["not"]) walk(o["not"]);
      if (typeof o["attr"] === "string") keys.add(o["attr"]);
    };
    for (const a of this.tables.audiences) if (a["shop_id"] === shopId) walk(a["condition"]);
    const cust = this.tables.customers.find((c) => c["id"] === customerId && c["shop_id"] === shopId);
    const attrs = (cust?.["attributes"] ?? {}) as Row;
    return Object.fromEntries(Object.entries(attrs).filter(([k, v]) => keys.has(k) && ["string", "number", "boolean"].includes(typeof v)));
  }

  private sizeChartRow(shopId: string, cat: string | null, prod: string | null): Row | undefined {
    return this.tables.size_charts.find((r) => r["shop_id"] === shopId && (r["category_id"] ?? null) === cat && (r["product_id"] ?? null) === prod);
  }
  private sizeChartJson(r: Row): Row {
    return { level: r["product_id"] ? "product" : r["category_id"] ? "category" : "shop", category_id: r["category_id"] ?? null, product_id: r["product_id"] ?? null, hidden: r["hidden"] === true, axis: r["axis"] ?? null, columns: r["columns"] ?? null, rows: r["rows"] ?? null, note: r["note"] ?? null, image: r["image_key"] ? { key: r["image_key"], width: r["image_width"], height: r["image_height"] } : null };
  }
  /** 0095 の banto_size_chart_resolve と同じ規則（列・図・軸は列を持つ近い段、行・注記は商品からその段までの近い段） */
  sizeChartResolve(shopId: string, categoryId: string | null, productId: string | null): Row | null {
    const levels: { kind: string; r: Row }[] = [];
    if (productId) {
      const r = this.sizeChartRow(shopId, null, productId);
      if (r?.["hidden"] === true) return null;
      if (r) levels.push({ kind: "product", r });
    }
    for (let cur = categoryId, d = 0; cur && d < 4; d++) {
      const r = this.sizeChartRow(shopId, cur, null);
      if (r) levels.push({ kind: "category", r });
      cur = (this.tables.categories.find((c) => c["id"] === cur)?.["parent_id"] as string | null) ?? null;
    }
    const top = this.sizeChartRow(shopId, null, null);
    if (top) levels.push({ kind: "shop", r: top });
    const c = levels.findIndex((l) => l.r["columns"]);
    if (c < 0) return null;
    const within = levels.slice(0, c + 1);
    const rows = within.find((l) => l.r["rows"]);
    const note = within.find((l) => l.r["note"]);
    const col = levels[c]!.r;
    const names = (this.tables.shops.find((x) => x["id"] === shopId)?.["option_names"] ?? {}) as Record<string, string>;
    const axis = (col["axis"] as string | null) ?? null;
    return {
      axis,
      axis_name: axis ? (names[axis] ?? axis) : null,
      columns: col["columns"],
      rows: rows?.r["rows"] ?? [],
      note: note?.r["note"] ?? null,
      image: col["image_key"] ? { key: col["image_key"], width: col["image_width"], height: col["image_height"] } : null,
      sources: { columns: levels[c]!.kind, rows: rows?.kind ?? null },
    };
  }
  private sizeChartGet(shopId: string, cat: string | null, prod: string | null, withInherited: boolean): Row {
    const own = this.sizeChartRow(shopId, cat, prod);
    const pcat = prod ? ((this.tables.products.find((x) => x["id"] === prod)?.["category_id"] as string | null) ?? null) : cat;
    const out: Row = { own: own ? this.sizeChartJson(own) : null, effective: this.sizeChartResolve(shopId, pcat, prod) };
    if (withInherited) {
      out["inherited"] = prod ? this.sizeChartResolve(shopId, pcat, null) : cat ? this.sizeChartResolve(shopId, (this.tables.categories.find((c) => c["id"] === cat)?.["parent_id"] as string | null) ?? null, null) : null;
    }
    return out;
  }
  /** 形の確かめは最小限（列の key を振る・空を null に）。本物は banto_size_chart_normalize */
  private sizeChartWrite(shopId: string, cat: string | null, prod: string | null, data: Row): Row | { error: string } {
    const names = (this.tables.shops.find((x) => x["id"] === shopId)?.["option_names"] ?? {}) as Record<string, string>;
    let axis: string | null = null;
    if (typeof data["axis"] === "string" && data["axis"]) {
      axis = data["axis"] in names ? data["axis"] : (Object.entries(names).find(([, n]) => n.toLowerCase() === String(data["axis"]).toLowerCase())?.[0] ?? null);
      if (!axis) return { error: "invalid_size_chart_axis" };
    }
    const colsIn = Array.isArray(data["columns"]) ? (data["columns"] as Row[]) : [];
    const used = new Set<string>();
    const columns = colsIn.map((c, i) => {
      let key = typeof c["key"] === "string" && c["key"] ? c["key"] : `c${i + 1}`;
      while (used.has(key)) key = `c${Number(key.slice(1)) + 1}`;
      used.add(key);
      return { key, label: String(c["label"]).trim(), unit: typeof c["unit"] === "string" && c["unit"].trim() ? c["unit"].trim() : null };
    });
    if (columns.some((c) => !c.label || c.label.length > 40)) return { error: "invalid_size_chart_column_label" };
    const rowsIn = Array.isArray(data["rows"]) ? (data["rows"] as Row[]) : [];
    const values = rowsIn.map((r) => String(r["value"] ?? "").trim().toLowerCase());
    if (values.some((v) => !v) || new Set(values).size !== values.length) return { error: "invalid_size_chart_row_value" };
    const rows = rowsIn.map((r) => ({ value: String(r["value"]).trim(), cells: Object.fromEntries(Object.entries((r["cells"] ?? {}) as Row).filter(([, v]) => v !== null && String(v).trim() !== "").map(([k, v]) => [k, String(v).trim()])) }));
    const hidden = data["hidden"] === true;
    if (hidden && !prod) return { error: "invalid_size_chart_hidden" };
    const note = typeof data["note"] === "string" && data["note"].trim() ? data["note"].trim() : null;
    const image = data["image"] as Row | null | undefined;
    const prev = this.sizeChartRow(shopId, cat, prod);
    const old = (prev?.["image_key"] as string | undefined) ?? null;
    const next: Row = { shop_id: shopId, category_id: cat, product_id: prod, hidden, axis, columns: columns.length ? columns : null, rows: rows.length ? rows : null, note, image_key: image?.["key"] ?? null, image_width: image?.["width"] ?? null, image_height: image?.["height"] ?? null };
    const idx = prev ? this.tables.size_charts.indexOf(prev) : -1;
    if (!hidden && !axis && !next["columns"] && !next["rows"] && !note && !next["image_key"]) {
      if (idx >= 0) this.tables.size_charts.splice(idx, 1);
      return { deleted: true, old_image_key: old };
    }
    if (idx >= 0) this.tables.size_charts[idx] = { ...prev, ...next };
    else this.tables.size_charts.push({ id: crypto.randomUUID(), ...next });
    return { ...this.sizeChartJson(next), old_image_key: old !== next["image_key"] ? old : null };
  }

  private apiRpc(fn: string, args: Record<string, unknown>): Response {
    const hash = args["p_token_hash"];
    const tok = this.tables.api_tokens.find((t) => t["token_hash"] === hash && t["revoked_at"] == null && (t["expires_at"] == null || String(t["expires_at"]) > new Date().toISOString()));
    const unauthorized = () => json({ code: "42501", message: "unauthorized" }, 403);
    const notFound = () => json({ code: "P0001", message: "not_found" }, 400);
    // 本物と同じく、無効なトークンでも例外にせず false
    if (fn === "api_has_scope") return json(Boolean(tok && (tok["scopes"] as string[]).includes(args["p_scope"] as string)));
    if (!tok) return unauthorized();
    const scopes = tok["scopes"] as string[];
    const need = (s: string) => scopes.includes(s);
    const shopId = tok["shop_id"] as string;
    if (tok["last_used_at"] === null) tok["last_used_at"] = this.now();
    const product = (p: Row): Row => ({
      id: p["id"], slug: p["slug"], name: p["name"], description: p["description"] ?? null, tags: p["tags"] ?? [], brand: p["brand"] ?? null, attributes: p["attributes"] ?? {},
      category: (() => { const c = this.tables.categories.find((x) => x["id"] === p["category_id"]); return c ? { id: c["id"], slug: c["slug"], name: c["name"], parent_id: c["parent_id"] ?? null, sort_order: c["sort_order"] ?? 0 } : null; })(),
      extra_categories: ((p["extra_category_ids"] ?? []) as string[]).flatMap((id) => this.tables.categories.filter((c) => c["id"] === id).map((c) => ({ id: c["id"], slug: c["slug"], name: c["name"], parent_id: c["parent_id"] ?? null, sort_order: c["sort_order"] ?? 0 }))),
      option_axes: p["option_axes"] ?? null,
      published: p["published"], created_at: p["created_at"], updated_at: p["updated_at"],
      images: this.tables.product_images.filter((i) => i["product_id"] === p["id"]).sort((a, b) => Number(a["sort_order"]) - Number(b["sort_order"])).map((i) => ({ id: i["id"], storage_key: i["storage_key"], thumb_key: i["thumb_key"] ?? null, width: i["width"] ?? null, height: i["height"] ?? null, sort_order: i["sort_order"], options: i["options"] ?? {} })),
      skus: this.tables.skus.filter((k) => k["product_id"] === p["id"]).map((k) => ({ id: k["id"], code: k["code"], name: k["name"] ?? null, price_jpy: k["price_jpy"], compare_at_price_jpy: k["compare_at_price_jpy"] ?? null, options: k["options"] ?? {}, gtin: k["gtin"] ?? null, available: this.tables.inventory.find((i) => i["sku_id"] === k["id"])?.["available"] ?? 0 })),
    });
    // 0173: orders:contact（氏名・メール・電話）と orders:address（氏名・住所）。orders:pii は両方とメモ
    const piiPart = (part: "contact" | "address"): boolean => need("orders:pii") || (this.appliedMigrations.includes("0173_orders_pii_split") && need(`orders:${part}`));
    const customerView = (o: Row): Row => {
      const c = piiPart("contact"), a = piiPart("address");
      const addr = (o["shipping_address"] as Row | null) ?? null;
      if (c && a) return { email: o["customer_email"] ?? null, name: o["customer_name"] ?? null, shipping_address: addr };
      if (c) return { name: o["customer_name"] ?? null, email: o["customer_email"] ?? null, phone: addr?.["phone"] ?? null, prefecture: addr?.["state"] ?? null };
      if (a) {
        // 決まった鍵だけ（電話やほかの鍵は返さない）
        const keep = addr ? Object.fromEntries(["name", "postal_code", "country", "state", "city", "line1", "line2"].filter((k) => addr[k] != null).map((k) => [k, addr[k]])) : null;
        return { name: o["customer_name"] ?? null, shipping_address: keep };
      }
      return { masked: true, prefecture: addr?.["state"] ?? null };
    };
    const order = (o: Row): Row => ({
      id: o["id"], number: o["number"] ?? null, status: o["status"], total_jpy: o["total_jpy"], shipping_jpy: o["shipping_jpy"] ?? 0, customer_id: o["customer_id"] ?? null, payment_provider: o["payment_provider"] ?? null, payment_ref: o["payment_ref"] ?? null, shipped_at: o["shipped_at"] ?? null, created_at: o["created_at"], updated_at: o["updated_at"],
      // 0172: お問い合わせ番号（運送会社の名前と URL は Worker が足す）
      ...(this.appliedMigrations.includes("0172_api_order_tracking") ? { tracking: o["tracking_number"] ? { carrier: o["tracking_carrier"] ?? "other", number: o["tracking_number"] } : null } : {}),
      customer: customerView(o),
      items: this.tables.order_items.filter((i) => i["order_id"] === o["id"]).map((i) => ({ sku_id: i["sku_id"], qty: i["qty"], unit_price_jpy: i["unit_price_jpy"] })),
    });
    const mine = (p: Row | undefined) => (p && p["shop_id"] === shopId ? p : undefined);

    // 0036: クーポンと会員（スコープとショップの限定だけ再現。値の検査・個人情報の列は test/db/api-coupons-customers.test.ts）
    const coupon = (c: Row): Row => ({ ...c, usage: { used: 0, held: 0 }, grants: { available: 0, held: 0, used: 0, revoked: 0 } });
    const member = (c: Row): Row => ({ id: c["id"], email: c["email"] ?? null, name: c["name"] ?? null, default_address: c["default_address"] ?? null, external_ref: c["external_ref"] ?? null, attributes: c["attributes"] ?? {}, marketing_consent: c["marketing_consent"] ?? null, marketing_consent_at: c["marketing_consent_at"] ?? null, marketing_consent_source: c["marketing_consent_source"] ?? null, created_at: c["created_at"] ?? null, updated_at: c["updated_at"] ?? null, last_login_at: c["last_login_at"] ?? null, orders: { count: 0, total_jpy: 0, last_order_at: null } });
    const page = (items: Row[]) => ({ items: items.slice(Number(args["p_offset"] ?? 0), Number(args["p_offset"] ?? 0) + Number(args["p_limit"] ?? 50)), total: items.length, limit: args["p_limit"], offset: args["p_offset"] });
    // 0072: テーマ（スコープとショップの限定・状態だけ再現。本物の規則は test/db/theme-api.test.ts）
    if (fn.startsWith("api_theme")) {
      if (!need(fn === "api_theme_publish" ? "theme:publish" : "theme:write")) return unauthorized();
      const shop = this.tables.shops.find((x) => x["id"] === shopId)!;
      const err = (message: string) => json({ code: "P0001", message }, 400);
      const view = (t: Row): Row => ({ id: t["id"], name: t["name"], complete: Boolean(t["complete"]), published: shop["theme_version_id"] === t["id"], size_bytes: t["size_bytes"], file_count: t["file_count"], manifest: t["manifest"] ?? {}, created_at: t["created_at"] });
      const ver = this.tables.theme_versions.find((t) => t["id"] === args["p_version_id"] && t["shop_id"] === shopId);
      switch (fn) {
        case "api_themes_list":
          return json({ items: this.tables.theme_versions.filter((t) => t["shop_id"] === shopId).reverse().map(view), published_id: shop["theme_version_id"] ?? null, shop_id: shopId, domain: shop["domain"] ?? null, shop_published: shop["published"] === true, site_plan: this.sitePlan, max_versions: 20 });
        case "api_theme_create": {
          if (this.tables.theme_versions.filter((t) => t["shop_id"] === shopId).length >= 20) return err("theme_versions_full");
          const row: Row = { id: args["p_id"], shop_id: shopId, name: args["p_name"], storage_key: `themes/${shopId}/${String(args["p_id"])}/bundle.json`, size_bytes: args["p_size_bytes"], file_count: args["p_file_count"], manifest: args["p_manifest"] ?? {}, settings: {}, complete: false, created_by: tok["owner_id"], created_at: this.now() };
          this.tables.theme_versions.push(row);
          return json({ ...view(row), shop_id: shopId, storage_key: row["storage_key"] });
        }
        case "api_theme_get":
          return ver ? json({ ...view(ver), shop_id: shopId, storage_key: ver["storage_key"] }) : notFound();
        case "api_theme_complete":
          if (!ver) return notFound();
          ver["complete"] = true;
          return json(view(ver));
        case "api_theme_preview":
          if (!ver) return notFound();
          if (!shop["domain"]) return err("theme_requires_domain");
          if (shop["published"] !== true) return err("shop_unpublished");
          this.tables.audit_log.push({ id: this.tables.audit_log.length + 1, org_id: shop["org_id"] ?? null, shop_id: shopId, actor_kind: "api_token", actor_id: tok["id"], action: "shop.theme_previewed", target_type: "shop", target_id: shopId, detail: { version: ver["id"] }, created_at: this.now() });
          return json({ shop_id: shopId, slug: shop["slug"], domain: shop["domain"] });
        case "api_theme_delete":
          if (!ver) return notFound();
          if (shop["theme_version_id"] === ver["id"]) return err("theme_published");
          this.tables.theme_versions.splice(this.tables.theme_versions.indexOf(ver), 1);
          return json(`themes/${shopId}/${String(ver["id"])}/`);
        case "api_theme_publish": {
          if (args["p_version_id"]) {
            if (!ver) return notFound();
            if (!ver["complete"]) return err("theme_incomplete");
            if (!shop["domain"]) return err("theme_requires_domain");
          }
          shop["theme_version_id"] = args["p_version_id"] ?? null;
          shop["theme_public"] = ver && args["p_version_id"] ? { id: ver["id"], storage_key: ver["storage_key"], settings: ver["settings"] } : null;
          return json({ published_id: args["p_version_id"] ?? null });
        }
      }
    }
    // 0084: 拡張データ（送信先に結んだトークンの名前の空間だけ。形の検査は test/db/app-data.test.ts）
    if (/^api_app_data_/.test(fn)) {
      if (!need("app_data:write")) return unauthorized();
      const ep = this.tables.hook_endpoints.find((e) => e["id"] === tok["endpoint_id"] && e["shop_id"] === shopId);
      if (!ep) return unauthorized();
      if (!ep["app_handle"]) return json({ code: "P0001", message: "app_handle_required" }, 400);
      const view = (d: Row) => ({ app: ep["app_handle"], product_id: d["product_id"], kind: d["kind"], key: d["key"] ?? "", public: d["public"], data: d["data"], updated_at: d["updated_at"] });
      const key = (args["p_key"] ?? (fn === "api_app_data_delete" ? null : "")) as string | null;
      const mine = this.tables.app_data.filter((d) => d["endpoint_id"] === ep["id"]);
      if (fn === "api_app_data_list") {
        const items = mine.filter((d) => !args["p_product_id"] || d["product_id"] === args["p_product_id"]);
        return json({ app: ep["app_handle"], items: items.map(view), total: items.length });
      }
      if (!this.tables.products.some((x) => x["id"] === args["p_product_id"] && x["shop_id"] === shopId)) return fn === "api_app_data_delete" ? json(false) : notFound();
      if (fn === "api_app_data_delete") {
        const before = this.tables.app_data.length;
        this.tables.app_data = this.tables.app_data.filter((d) => !(d["endpoint_id"] === ep["id"] && d["product_id"] === args["p_product_id"] && d["kind"] === args["p_kind"] && (key === null || (d["key"] ?? "") === key)));
        return json(this.tables.app_data.length < before);
      }
      const data = args["p_data"] as Row | null;
      const custom = args["p_kind"] === "custom.v1";
      if ((custom && !key) || (!custom && key)) return json({ code: "P0001", message: "invalid_app_data_key" }, 400);
      if (!data || typeof data !== "object" || (!custom && (typeof data["rating_avg"] !== "number" || typeof data["rating_count"] !== "number"))) return json({ code: "P0001", message: "invalid_app_data" }, 400);
      let row = mine.find((d) => d["product_id"] === args["p_product_id"] && d["kind"] === args["p_kind"] && (d["key"] ?? "") === key);
      if (!row) {
        if (custom && mine.filter((d) => d["product_id"] === args["p_product_id"] && d["kind"] === "custom.v1").length >= 20) return json({ code: "P0001", message: "app_data_keys_full" }, 400);
        row = { shop_id: shopId, endpoint_id: ep["id"], product_id: args["p_product_id"], kind: args["p_kind"], key };
        this.tables.app_data.push(row);
      }
      Object.assign(row, { data: custom ? data : { rating_avg: data["rating_avg"], rating_count: data["rating_count"], items: data["items"] ?? [] }, public: args["p_public"] !== false, updated_at: this.now() });
      return json(view(row));
    }
    // 0083: ページ・記事（スコープ・モジュール・ショップの限定と、作る / 直すの振り分けだけ再現。値の検査は test/db/content-api.test.ts）
    // 0197: 本文の動画を置く前の確かめ（content:write・ページかブログが ON）
    if (fn === "api_page_video_allow") {
      if (!need("content:write")) return unauthorized();
      const mods = (((this.tables.shops.find((x) => x["id"] === shopId)!["settings"] as Row | undefined)?.["modules"] as Row | undefined) ?? {});
      if (mods["pages"] !== true && mods["blog"] !== true) return json({ code: "P0001", message: "module_disabled" }, 400);
      return json(shopId);
    }
    if (/^api_(pages?|blogs?|articles?)_/.test(fn)) {
      if (!need(/save|trash|_set|_add/.test(fn) ? "content:write" : "content:read")) return unauthorized();
      const shop = this.tables.shops.find((x) => x["id"] === shopId)!;
      const mods = ((shop["settings"] as Row | undefined)?.["modules"] as Row | undefined) ?? {};
      // 0119: 画像の取り込みはページかブログのどちらかが ON なら
      if (fn === "api_page_media_add") {
        if (mods["pages"] !== true && mods["blog"] !== true) return json({ code: "P0001", message: "module_disabled" }, 400);
        const key = String(args["p_storage_key"] ?? "");
        if (!key.startsWith(`pages/${shopId}/`)) return json({ code: "22023", message: "invalid_storage_key" }, 400);
        const row: Row = { id: fakeUuid(++this.seq), shop_id: shopId, storage_key: key, url: args["p_url"], created_at: this.now() };
        this.tables.page_media.push(row);
        return json({ id: row["id"], url: row["url"] });
      }
      const mod = /page/.test(fn) ? "pages" : "blog";
      if (mods[mod] !== true) return json({ code: "P0001", message: "module_disabled" }, 400);
      // 0119: ひな形の割り当て（名前のまま覚えるだけ。名前と id の読み替え・検査は test/db/content-api.test.ts）
      if (fn === "api_page_layouts_get" || fn === "api_page_layouts_set") {
        const settings = (shop["settings"] ??= {}) as Row;
        const cur = { ...((settings["page_layouts_api"] as Row | undefined) ?? {}) };
        if (fn === "api_page_layouts_set") {
          for (const [k, v] of Object.entries((args["p_changes"] ?? {}) as Row)) {
            if (!["home", "articles", "product", "product_categories", "collection", "collection_categories", "legal", "legal_pages", "blogs"].includes(k)) return json({ code: "22023", message: "invalid_page_layouts:unknown_key" }, 400);
            if (v === null || v === "") delete cur[k];
            else cur[k] = v;
          }
          settings["page_layouts_api"] = cur;
        }
        return json(cur);
      }
      const status = (r: Row) => (r["deleted_at"] ? "trash" : !r["published"] ? "draft" : r["published_at"] && Date.parse(String(r["published_at"])) > Date.now() ? "scheduled" : "published");
      const view = (r: Row, body: boolean): Row => { const { body: b, ...rest } = r; return { ...rest, status: status(r), ...(body ? { body: b } : {}) }; };
      const save = (table: "pages" | "articles", base: Row, values: Row) => {
        const rows = this.tables[table].filter((r) => Object.entries(base).every(([k, v]) => r[k] === v));
        let row = values["id"] ? rows.find((r) => r["id"] === values["id"] && !r["deleted_at"]) : rows.find((r) => r["handle"] === values["handle"] && !r["deleted_at"]);
        if (values["id"] && !row) return notFound();
        if (!row) {
          row = { id: fakeUuid(++this.seq), ...base, body: "", published: false, published_at: null, deleted_at: null, image_url: null, created_at: this.now(), updated_at: this.now() };
          this.tables[table].push(row);
        }
        Object.assign(row, Object.fromEntries(Object.entries(values).filter(([k]) => k !== "id")), { updated_at: this.now() });
        if (row["published"] && !row["published_at"] && table === "articles") row["published_at"] = this.now();
        // 0122: 部品のページはメニューに出さない
        if (table === "pages" && row["is_part"] === true) row["nav"] = "none";
        return json(view(row, true));
      };
      const blog = this.tables.blogs.find((b) => b["shop_id"] === shopId && b["handle"] === args["p_blog"]);
      if (/article/.test(fn) && fn !== "api_blogs_list" && !blog) return notFound();
      const pages = this.tables.pages.filter((r) => r["shop_id"] === shopId);
      const arts = blog ? this.tables.articles.filter((r) => r["blog_id"] === blog["id"]) : [];
      const byStatus = (r: Row) => (args["p_status"] ? status(r) === args["p_status"] : !r["deleted_at"]);
      const ref = (rows: Row[], v: unknown) => rows.find((r) => r["id"] === v || (r["handle"] === v && !r["deleted_at"]));
      const trash = (r: Row | undefined) => { if (!r) return notFound(); r["deleted_at"] ??= this.now(); return json(view(r, false)); };
      switch (fn) {
        case "api_pages_list": return json(page(pages.filter(byStatus).map((r) => view(r, false))));
        case "api_page_get": { const r = ref(pages, args["p_page"]); return r ? json(view(r, true)) : notFound(); }
        case "api_page_save": return save("pages", { shop_id: shopId }, args["p_page"] as Row);
        case "api_page_trash": return trash(pages.find((r) => r["id"] === args["p_page_id"]));
        case "api_blogs_list": return json({ items: this.tables.blogs.filter((b) => b["shop_id"] === shopId).map((b) => ({ ...b, articles: this.tables.articles.filter((a) => a["blog_id"] === b["id"] && !a["deleted_at"]).length })) });
        case "api_articles_list": return json({ blog, ...page(arts.filter(byStatus).map((r) => ({ ...view(r, false), blog: blog!["handle"] }))) });
        case "api_article_get": { const r = ref(arts, args["p_article"]); return r ? json({ ...view(r, true), blog: blog!["handle"] }) : notFound(); }
        case "api_article_save": return save("articles", { shop_id: shopId, blog_id: blog!["id"] }, args["p_article"] as Row);
        case "api_article_trash": return trash(arts.find((r) => r["id"] === args["p_article_id"]));
      }
    }
    if (fn === "api_customer_coupons") {
      // 0191。coupons:read、注文は orders:read もあるときだけ
      if (!need("coupons:read")) return unauthorized();
      const shop = this.tables.shops.find((x) => x["id"] === shopId);
      if (((shop?.["settings"] as Row | undefined)?.["modules"] as Row | undefined)?.["coupons"] !== true) return json({ code: "P0001", message: "module_disabled" }, 400);
      if (!this.tables.customers.some((x) => x["shop_id"] === shopId && x["id"] === args["p_customer_id"])) return json({ code: "P0001", message: "not_found" }, 400);
      return json(this.customerCouponGrants(shopId, String(args["p_customer_id"]), Number(args["p_limit"] ?? 50), (args["p_before"] as Row | null) ?? null, need("orders:read")));
    }
    if (fn.startsWith("api_coupon")) {
      if (!need(/create|update|delete|issue|revoke/.test(fn) ? "coupons:write" : "coupons:read")) return unauthorized();
      const shop = this.tables.shops.find((x) => x["id"] === shopId);
      if (((shop?.["settings"] as Row | undefined)?.["modules"] as Row | undefined)?.["coupons"] !== true) return json({ code: "P0001", message: "module_disabled" }, 400);
      const camps = this.tables.coupon_campaigns.filter((c) => c["shop_id"] === shopId);
      const values = (args["p_values"] ?? {}) as Row;
      switch (fn) {
        case "api_coupons_list": return json(page(camps.map(coupon)));
        case "api_coupon_get": {
          const c = camps.find((x) => (args["p_campaign_id"] ? x["id"] === args["p_campaign_id"] : x["code"] === String(args["p_code"] ?? "").toUpperCase()));
          return c ? json(coupon(c)) : notFound();
        }
        case "api_coupon_create": {
          const code = typeof values["code"] === "string" ? values["code"].toUpperCase() : null;
          if (code && camps.some((x) => x["code"] === code)) return json({ code: "23505", message: "duplicate key value violates unique constraint" }, 409);
          const row: Row = { id: crypto.randomUUID(), shop_id: shopId, active: true, conditions: {}, ...values, code };
          this.tables.coupon_campaigns.push(row);
          return json(coupon(row));
        }
        case "api_coupon_update": {
          const c = camps.find((x) => x["id"] === args["p_campaign_id"]);
          if (!c) return notFound();
          Object.assign(c, values);
          return json(coupon(c));
        }
        case "api_coupon_delete": {
          const c = camps.find((x) => x["id"] === args["p_campaign_id"]);
          if (!c) return notFound();
          if (this.tables.coupon_redemptions.some((r) => r["campaign_id"] === c["id"] && r["status"] !== "released")) return json({ code: "P0001", message: "coupon_in_use" }, 400);
          this.tables.coupon_campaigns = this.tables.coupon_campaigns.filter((x) => x !== c);
          return json({ deleted: true, id: c["id"] });
        }
        case "api_coupon_grants_list": {
          if (!camps.some((x) => x["id"] === args["p_campaign_id"])) return notFound();
          return json(page(this.tables.coupon_grants.filter((g) => g["campaign_id"] === args["p_campaign_id"])));
        }
        case "api_coupon_grants_issue": {
          if (!camps.some((x) => x["id"] === args["p_campaign_id"])) return notFound();
          const ids = ((args["p_customer_ids"] ?? []) as string[]).filter((id) => this.tables.customers.some((c) => c["shop_id"] === shopId && c["id"] === id));
          const grants = [...ids.map((id) => ({ customer_id: id })), ...Array.from({ length: Number(args["p_count"] ?? 0) }, () => ({ customer_id: null }))].map((g, i) => {
            const row: Row = { id: crypto.randomUUID(), shop_id: shopId, campaign_id: args["p_campaign_id"], code: `G${this.tables.coupon_grants.length + i + 1}`, status: "available", expires_at: null, ...g };
            return row;
          });
          this.tables.coupon_grants.push(...grants);
          return json({ issued: grants.length, skipped: ((args["p_customer_ids"] ?? []) as string[]).length - ids.length, grants });
        }
        case "api_coupon_grant_revoke": {
          const g = this.tables.coupon_grants.find((x) => x["shop_id"] === shopId && x["id"] === args["p_grant_id"]);
          if (!g) return notFound();
          g["status"] = "revoked";
          return json({ id: g["id"], status: "revoked" });
        }
      }
    }
    // 0167: 会員の結びつけの一覧（customers:links）。LINE の UID は鍵付きハッシュ（HMAC-SHA256、16 進）だけ
    if (fn === "api_customers_links") {
      if (!need("customers:links")) return unauthorized();
      const key = typeof args["p_link_key"] === "string" ? args["p_link_key"] : "";
      if (!/^[\x21-\x7e]{32,256}$/.test(key)) return json({ code: "P0001", message: "invalid_link_key" }, 400);
      const limit = Math.max(1, Math.min(Number(args["p_limit"] ?? 100) || 100, 100));
      const offset = Math.max(0, Number(args["p_offset"] ?? 0) || 0);
      const rows = this.tables.customers.filter((c) => c["shop_id"] === shopId)
        .sort((a, b) => String(a["created_at"] ?? "").localeCompare(String(b["created_at"] ?? "")) || String(a["id"]).localeCompare(String(b["id"])));
      const items = rows.slice(offset, offset + limit).map((c) => {
        const line = this.memberIdentities.find((i) => i["shop_id"] === shopId && i["customer_id"] === c["id"] && i["provider"] === "line");
        return {
          id: c["id"],
          line_link: line ? createHmac("sha256", key).update(String(line["subject"])).digest("hex") : null,
          external_ref: c["external_ref"] ?? null,
          attributes: c["attributes"] ?? {},
          updated_at: c["updated_at"] ?? c["created_at"] ?? null,
        };
      });
      return json({ items, total: rows.length, limit, offset });
    }
    if (fn.startsWith("api_customer")) {
      if (!need(/create|update|delete|upsert/.test(fn) ? "customers:write" : "customers:read")) return unauthorized();
      const members = this.tables.customers.filter((c) => c["shop_id"] === shopId);
      const values = (args["p_values"] ?? {}) as Row;
      // 0047: 独自項目（定義に無い鍵は断る）と外部の ID（形と一意）。値の検査の本体は test/db/customer-master.test.ts
      const shopRow = this.tables.shops.find((x) => x["id"] === shopId);
      const defs = ((shopRow?.["settings"] as Row | undefined)?.["customer_fields"] as Row[] | undefined) ?? [];
      const applyMaster = (row: Row, v: Row): Response | null => {
        if ("attributes" in v) {
          const a = (v["attributes"] ?? {}) as Row;
          const cur = { ...((row["attributes"] as Row | undefined) ?? {}) };
          for (const [k, val] of Object.entries(a)) {
            if (!defs.some((d) => d["key"] === k)) return json({ code: "P0001", message: `invalid_attribute_${k}` }, 400);
            if (val === null) delete cur[k];
            else cur[k] = val;
          }
          row["attributes"] = cur;
        }
        // 0050: 案内メールの同意は false（取り下げ）だけ
        if ("marketing_consent" in v) {
          if (v["marketing_consent"] === true) return json({ code: "P0001", message: "consent_requires_person" }, 400);
          if (v["marketing_consent"] !== false) return json({ code: "P0001", message: "invalid_marketing_consent" }, 400);
          if (row["marketing_consent"] !== false) { row["marketing_consent"] = false; row["marketing_consent_at"] = this.now(); row["marketing_consent_source"] = "api"; }
        }
        // 0194: LINE の案内の同意も false（取り下げ）だけ
        if ("line_marketing_consent" in v) {
          if (v["line_marketing_consent"] === true) return json({ code: "P0001", message: "consent_requires_person" }, 400);
          if (v["line_marketing_consent"] !== false) return json({ code: "P0001", message: "invalid_line_marketing_consent" }, 400);
          if (row["line_marketing_consent"] !== false) { row["line_marketing_consent"] = false; row["line_marketing_consent_at"] = this.now(); row["line_marketing_consent_source"] = "api"; }
        }
        if ("external_ref" in v) {
          const r = v["external_ref"] as Row | null;
          if (r !== null && (typeof r !== "object" || typeof r["provider"] !== "string" || typeof r["id"] !== "string")) return json({ code: "P0001", message: "invalid_external_ref" }, 400);
          if (r && members.some((c) => c !== row && (c["external_ref"] as Row | undefined)?.["provider"] === r["provider"] && (c["external_ref"] as Row | undefined)?.["id"] === r["id"])) return json({ code: "P0001", message: "external_ref_taken" }, 400);
          row["external_ref"] = r;
        }
        return null;
      };
      switch (fn) {
        case "api_customers_list": {
          const email = typeof args["p_email"] === "string" ? args["p_email"].toLowerCase() : null;
          const prov = typeof args["p_external_provider"] === "string" ? args["p_external_provider"] : null;
          const ext = typeof args["p_external_id"] === "string" ? args["p_external_id"] : null;
          const since = typeof args["p_updated_since"] === "string" ? Date.parse(args["p_updated_since"]) : null;
          const consent = typeof args["p_marketing_consent"] === "boolean" ? args["p_marketing_consent"] : null;
          const hit = members.filter((c) => (!email || String(c["email"]).toLowerCase() === email)
            && (consent === null || c["marketing_consent"] === consent)
            && (!prov || (c["external_ref"] as Row | undefined)?.["provider"] === prov)
            && (!ext || (c["external_ref"] as Row | undefined)?.["id"] === ext)
            && (since === null || Date.parse(String(c["updated_at"] ?? c["created_at"] ?? 0)) >= since));
          return json(page(hit.map(member)));
        }
        case "api_customer_upsert": {
          const email = String(values["email"] ?? "").trim().toLowerCase();
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ code: "P0001", message: "invalid_email" }, 400);
          const cur = members.find((c) => String(c["email"]).toLowerCase() === email);
          if (cur) {
            const { email: _e, ...rest } = values;
            void _e;
            if ("name" in rest) cur["name"] = rest["name"] ?? null;
            if ("default_address" in rest) cur["default_address"] = rest["default_address"] ?? null;
            const err = applyMaster(cur, rest);
            if (err) return err;
            cur["updated_at"] = this.now();
            return json({ ...member(cur), created: false });
          }
          const row: Row = { id: crypto.randomUUID(), shop_id: shopId, email, name: values["name"] ?? null, default_address: values["default_address"] ?? null, attributes: {}, external_ref: null, created_at: this.now(), updated_at: this.now() };
          const err = applyMaster(row, values);
          if (err) return err;
          this.tables.customers.push(row);
          return json({ ...member(row), created: true });
        }
        case "api_customer_favorites": {
          if (!members.some((x) => x["id"] === args["p_customer_id"])) return notFound();
          const slug = (id: unknown) => this.tables.products.find((p) => p["id"] === id)?.["slug"] ?? null;
          return json({ items: this.tables.customer_favorites.filter((x) => x["customer_id"] === args["p_customer_id"]).map((x) => ({ customer_id: x["customer_id"], product_id: x["product_id"], product_slug: slug(x["product_id"]), created_at: x["created_at"] })) });
        }
        case "api_customer_get": {
          const c = members.find((x) => x["id"] === args["p_customer_id"]);
          return c ? json(member(c)) : notFound();
        }
        case "api_customer_create": {
          const email = String(values["email"] ?? "").trim().toLowerCase();
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ code: "P0001", message: "invalid_email" }, 400);
          if (members.some((c) => String(c["email"]).toLowerCase() === email)) return json({ code: "P0001", message: "email_taken" }, 400);
          const limitHit = this.planLimitHit("customers");
          if (limitHit) return limitHit;
          const row: Row = { id: crypto.randomUUID(), shop_id: shopId, email, name: values["name"] ?? null, default_address: values["default_address"] ?? null, attributes: {}, external_ref: null, created_at: this.now(), updated_at: this.now() };
          const err = applyMaster(row, values);
          if (err) return err;
          this.tables.customers.push(row);
          return json(member(row));
        }
        case "api_customer_update": {
          if ("email" in values) return json({ code: "P0001", message: "email_change_not_allowed" }, 400);
          const c = members.find((x) => x["id"] === args["p_customer_id"]);
          if (!c) return notFound();
          const { attributes: _a, external_ref: _r, marketing_consent: _m, line_marketing_consent: _l, ...plain } = values;
          void _a; void _r; void _m; void _l;
          Object.assign(c, plain);
          const err = applyMaster(c, values);
          if (err) return err;
          c["updated_at"] = this.now();
          return json(member(c));
        }
        case "api_customer_delete": {
          const c = members.find((x) => x["id"] === args["p_customer_id"]);
          if (!c) return notFound();
          this.tables.customers = this.tables.customers.filter((x) => x !== c);
          return json({ deleted: true, id: c["id"] });
        }
      }
    }

    switch (fn) {
      case "api_tryon_requests_list":
      case "api_tryon_request_get":
      case "api_tryon_request_update":
      case "api_tryon_request_restock": {
        // 0026 の再現（遷移の中身は test/db/tryon-api.test.ts）
        if (!need(fn === "api_tryon_request_update" || fn === "api_tryon_request_restock" ? "orders:write" : "orders:read")) return unauthorized();
        const pii = piiPart("contact") && piiPart("address");
        const view = (r: Row): Row => ({
          id: r["id"], number: r["number"], status: r["status"], store_id: r["store_id"], store_name: this.tables.stores.find((x) => x["id"] === r["store_id"])?.["name"] ?? null,
          visit_date: r["visit_date"] ?? null, hold_until: r["hold_until"] ?? null, customer_id: r["customer_id"] ?? null, restocked: r["restocked"] ?? false, created_at: r["created_at"],
          items: this.tables.tryon_items.filter((i) => i["request_id"] === r["id"]).map((i) => ({ sku_id: i["sku_id"], qty: i["qty"], unit_price_jpy: i["unit_price_jpy"] })),
          // 0173: 連絡先 → name・email・phone、住所の側 → name、自由記入 → orders:pii だけ
          ...(piiPart("contact") || piiPart("address") ? { customer: {
            ...(piiPart("contact") ? { email: r["customer_email"] ?? null, phone: r["customer_phone"] ?? null } : {}),
            name: r["customer_name"] ?? null,
            ...(need("orders:pii") ? { note: r["note"] ?? null } : {}),
          } } : {}),
        });
        const rows = this.tables.tryon_requests.filter((r) => r["shop_id"] === shopId);
        if (fn === "api_tryon_requests_list") {
          const hit = rows.filter((r) => (args["p_status"] == null || r["status"] === args["p_status"]) && (args["p_store_id"] == null || r["store_id"] === args["p_store_id"])).reverse();
          return json({ items: hit.map(view), total: hit.length, limit: 50, offset: 0, pii });
        }
        const r = rows.find((x) => x["number"] === Number(args["p_number"]));
        if (!r) return notFound();
        if (fn === "api_tryon_request_get") return json(view(r));
        if (fn === "api_tryon_request_restock") {
          if (!["not_purchased", "expired", "cancelled"].includes(String(r["status"]))) return json({ code: "P0001", message: "not_restockable" }, 400);
          let n = 0;
          if (!r["restocked"]) {
            for (const it of this.tables.tryon_items.filter((x) => x["request_id"] === r["id"])) {
              const inv = this.tables.inventory.find((i) => i["sku_id"] === it["sku_id"]);
              if (inv) (inv["available"] = Number(inv["available"]) + Number(it["qty"])), n++;
            }
            r["restocked"] = true;
          }
          return json({ ...view(r), restocked_skus: n });
        }
        const status = String(args["p_status"]);
        const allowed: Record<string, string[]> = { sent: ["requested"], ready: ["requested", "sent", "ready"], purchased: ["ready", "expired"], not_purchased: ["ready", "expired"], cancelled: ["requested", "sent", "ready"] };
        if (!(allowed[status] ?? []).includes(String(r["status"]))) return json({ code: "P0001", message: "invalid_transition" }, 400);
        Object.assign(r, { status, hold_until: status === "ready" ? args["p_hold_until"] : r["hold_until"] });
        this.enqueue(shopId, "tryon.updated", { request_id: r["id"], number: r["number"], shop_id: shopId, store_id: r["store_id"], status, hold_until: r["hold_until"] ?? null, customer_id: r["customer_id"] ?? null });
        return json(view(r));
      }
      case "api_stores_list":
        if (!need("shop:read")) return unauthorized();
        return json(this.tables.shop_stores.filter((l) => l["shop_id"] === shopId).map((l) => ({ ...this.tables.stores.find((x) => x["id"] === l["store_id"]), tryon: l["tryon"], sort_order: l["sort_order"] })));
      // 0126: 使っている店舗の独自項目と外部コードだけ（値の形・重なりは test/db/store-fields.test.ts）
      case "api_store_update": {
        if (!need("stores:write")) return unauthorized();
        const ref = String(args["p_store"] ?? "");
        const st = this.tables.shop_stores.filter((l) => l["shop_id"] === shopId).map((l) => this.tables.stores.find((x) => x["id"] === l["store_id"])).find((x) => x && (ref.startsWith("ext:") ? x["external_ref"] === ref.slice(4) : x["id"] === ref));
        if (!st) return notFound();
        const v = (args["p_values"] ?? {}) as Row;
        if (Object.keys(v).some((k) => k !== "fields" && k !== "external_ref")) return json({ code: "P0001", message: "invalid_store_values" }, 400);
        if ("external_ref" in v) st["external_ref"] = v["external_ref"];
        if (v["fields"] && typeof v["fields"] === "object") {
          const next = { ...((st["fields"] ?? {}) as Row) };
          for (const [k, x] of Object.entries(v["fields"] as Row)) if (x === null) delete next[k]; else next[k] = x;
          st["fields"] = next;
        }
        return json({ id: st["id"], name: st["name"], external_ref: st["external_ref"] ?? null, fields: st["fields"] ?? {} });
      }
      case "api_token_shop": return json({ shop_id: shopId, scopes, name: tok["name"], stripe_account_id: this.tables.shops.find((x) => x["id"] === shopId)?.["stripe_account_id"] ?? null });
      case "api_shop_get": {
        if (!need("shop:read")) return unauthorized();
        const sh = this.tables.shops.find((x) => x["id"] === shopId)!;
        const terms = ((sh["settings"] as Row | undefined)?.["checkout_terms"] ?? {}) as Row;
        const term = (k: string) => (typeof terms[k] === "string" && (terms[k] as string).trim() ? (terms[k] as string).trim() : null);
        const checkoutTerms = { checkout_terms: { delivery: term("delivery"), cancellation: term("cancellation"), payment_note: term("payment_note") } };
        const lim = (section: string, key: string, dflt: number) => {
          const v = String(((sh["settings"] as Row | undefined)?.[section] as Row | undefined)?.[key] ?? "");
          return /^[0-9]{1,4}$/.test(v) ? Number(v) : dflt;
        };
        const ipLimits = { max_pending_per_ip: lim("checkout", "max_pending_per_ip", 20), login_per_ip_per_hour: lim("members_login_limits", "per_ip_per_hour", 30) };
        return json({ id: sh["id"], slug: sh["slug"], name: sh["name"], published: sh["published"], legal_notice: sh["legal_notice"], privacy_policy: sh["privacy_policy"], return_policy: sh["return_policy"], ...checkoutTerms, low_stock_threshold: 3, ...ipLimits, stripe_connected: Boolean(sh["stripe_account_id"]) });
      }
      case "api_shop_update": {
        if (!need("shop:write")) return unauthorized();
        const sh = this.tables.shops.find((x) => x["id"] === shopId)!;
        const v = args["p_values"] as Row;
        if (v["published"] === true && !(sh["legal_notice"] || v["legal_notice"])) return json({ code: "23514", message: 'violates check constraint "shops_publish_requires_legal"' }, 400);
        for (const k of ["name", "legal_notice", "privacy_policy", "return_policy", "published"]) if (v[k] !== undefined) sh[k] = v[k];
        if (v["checkout_terms"] !== undefined) {
          const inTerms = v["checkout_terms"] as Row;
          const settings = (sh["settings"] ?? {}) as Row;
          const terms = { ...((settings["checkout_terms"] ?? {}) as Row) };
          for (const k of ["delivery", "cancellation", "payment_note"]) {
            if (!(k in inTerms)) continue;
            const x = inTerms[k];
            if (x !== null && typeof x !== "string") return json({ code: "P0001", message: "invalid_checkout_terms" }, 400);
            const val = (x ?? "").replace(/\r\n/g, "\n").trim();
            if (val.length > 2000) return json({ code: "P0001", message: "invalid_checkout_terms" }, 400);
            terms[k] = val;
          }
          sh["settings"] = { ...settings, checkout_terms: terms };
        }
        // 0033: IP ごとの上限（1〜9999）
        for (const [k, section, key] of [["max_pending_per_ip", "checkout", "max_pending_per_ip"], ["login_per_ip_per_hour", "members_login_limits", "per_ip_per_hour"]] as const) {
          if (v[k] === undefined) continue;
          const n = Number(v[k]);
          if (!Number.isInteger(n) || n < 1 || n > 9999) return json({ code: "P0001", message: `invalid_${k}` }, 400);
          const settings = { ...((sh["settings"] ?? {}) as Row) };
          settings[section] = { ...((settings[section] ?? {}) as Row), [key]: n };
          sh["settings"] = settings;
        }
        return this.apiRpc("api_shop_get", args);
      }
      case "api_products_list": {
        if (!need("products:read")) return unauthorized();
        const q = args["p_query"] as string | null;
        const all = this.tables.products.filter((p) => p["shop_id"] === shopId && (args["p_published"] == null || p["published"] === args["p_published"]) && (!q || String(p["name"]).includes(q) || String(p["slug"]).includes(q)));
        const limit = Math.min(Number(args["p_limit"] ?? 50), 100);
        const offset = Number(args["p_offset"] ?? 0);
        return json({ items: all.slice(offset, offset + limit).map(product), total: all.length, limit, offset });
      }
      case "api_product_get": {
        if (!need("products:read")) return unauthorized();
        const p = mine(this.tables.products.find((x) => (args["p_product_id"] && x["id"] === args["p_product_id"]) || (!args["p_product_id"] && x["slug"] === args["p_slug"])));
        return p ? json(product(p)) : notFound();
      }
      case "api_product_create": {
        if (!need("products:write")) return unauthorized();
        const v = args["p_values"] as Row;
        if (this.tables.products.some((p) => p["shop_id"] === shopId && p["slug"] === v["slug"])) return json({ code: "23505", message: "duplicate key value violates unique constraint" }, 409);
        const cat = this.categoryRef(shopId, v["category"]);
        if (cat === false) return json({ code: "P0001", message: "category_not_found" }, 400);
        const extra = this.categoryRefs(shopId, v["extra_categories"]);
        if (extra === false) return json({ code: "P0001", message: "category_not_found" }, 400);
        const p = this.addProduct(shopId, { slug: v["slug"], name: v["name"], description: v["description"] ?? null, tags: normalizeTags(v["tags"]), brand: v["brand"] || null, attributes: (v["attributes"] as Row) ?? {}, category_id: cat, extra_category_ids: extra.filter((id) => id !== cat), published: v["published"] ?? false });
        this.enqueue(shopId, "product.updated", { product_id: p.id });
        return json(product(p));
      }
      case "api_product_update": {
        if (!need("products:write")) return unauthorized();
        const p = mine(this.tables.products.find((x) => x["id"] === args["p_product_id"]));
        if (!p) return notFound();
        const v = args["p_values"] as Row;
        for (const k of ["slug", "name", "description", "published"]) if (v[k] !== undefined) p[k] = v[k];
        if (v["tags"] !== undefined) p["tags"] = normalizeTags(v["tags"]);
        if (v["brand"] !== undefined) p["brand"] = v["brand"] || null;
        if (v["attributes"] !== undefined) p["attributes"] = v["attributes"];
        if (v["category"] !== undefined) {
          const cat = this.categoryRef(shopId, v["category"]);
          if (cat === false) return json({ code: "P0001", message: "category_not_found" }, 400);
          p["category_id"] = cat;
        }
        if (v["extra_categories"] !== undefined) {
          const extra = this.categoryRefs(shopId, v["extra_categories"]);
          if (extra === false) return json({ code: "P0001", message: "category_not_found" }, 400);
          p["extra_category_ids"] = extra.filter((id) => id !== p["category_id"]);
        }
        // 0144: 会員の条件（id か名前）。形の本物の検査は test/db/api-product-audience.test.ts
        if (v["audience"] !== undefined) {
          const ref = v["audience"];
          const a = ref === null ? null : this.tables.audiences.find((x) => x["shop_id"] === shopId && (x["id"] === ref || x["name"] === ref));
          if (a === undefined) return json({ code: "22023", message: "audience_not_found" }, 400);
          p["audience_id"] = a ? a["id"] : null;
        }
        if (v["audience_mode"] !== undefined) {
          if (v["audience_mode"] !== "hide" && v["audience_mode"] !== "buy") return json({ code: "22023", message: "invalid_audience_mode" }, 400);
          p["audience_mode"] = v["audience_mode"];
        }
        if (v["audience_hide"] !== undefined) {
          if (typeof v["audience_hide"] !== "boolean") return json({ code: "22023", message: "invalid_audience_hide" }, 400);
          p["audience_hide"] = v["audience_hide"];
        }
        this.enqueue(shopId, "product.updated", { product_id: p["id"] });
        return json(product(p));
      }
      // 0145: 項目の定義（形の本物の検査は test/db/api-field-definitions.test.ts。ここは配列かだけ見て丸ごと置き換える）
      case "api_field_defs_get":
      case "api_field_defs_set": {
        const kind = String(args["p_kind"]);
        const write = fn === "api_field_defs_set";
        // 読み取りは 0169 から書き込みのスコープ（会員は customers:links も）でも通る
        const ok = write
          ? need(kind === "product" ? "products:write" : "customers:write")
          : (kind === "product" ? ["products:read", "products:write"] : ["customers:read", "customers:write", "customers:links"]).some((s) => need(s));
        if (!ok) return unauthorized();
        const shop = this.tables.shops.find((x) => x["id"] === shopId)!;
        const settings = ((shop["settings"] as Row | undefined) ?? {}) as Row;
        if (write) {
          if (!Array.isArray(args["p_fields"])) return json({ code: "22023", message: "invalid_fields:not_array" }, 400);
          shop["settings"] = { ...settings, [`${kind}_fields`]: args["p_fields"] };
          return json({ fields: args["p_fields"] });
        }
        const defs = settings[`${kind}_fields`];
        return json({ fields: Array.isArray(defs) ? defs : [] });
      }
      case "api_audiences_list": {
        if (!need("products:read")) return unauthorized();
        const shop = this.tables.shops.find((x) => x["id"] === shopId);
        if ((((shop?.["settings"] as Row | undefined)?.["modules"] as Row | undefined)?.["audiences"]) !== true) return json({ code: "P0001", message: "module_disabled:audiences" }, 400);
        const items = this.tables.audiences
          .filter((a) => a["shop_id"] === shopId)
          .map((a) => ({ id: a["id"], name: a["name"], product_usable: !audienceDisplayOnly(a["condition"]) }))
          .sort((x, y) => String(x.name).localeCompare(String(y.name)));
        return json({ items });
      }
      case "api_sku_create": {
        if (!need("products:write")) return unauthorized();
        const p = mine(this.tables.products.find((x) => x["id"] === args["p_product_id"]));
        if (!p) return notFound();
        const v = args["p_values"] as Row;
        if (this.tables.skus.some((k) => k["shop_id"] === shopId && k["code"] === v["code"])) return json({ code: "23505", message: "duplicate key value violates unique constraint" }, 409);
        const badAxes = this.axesViolation({ id: null, product_id: p["id"], options: (v["options"] as Row) ?? {} });
        if (badAxes) return json({ code: "P0001", message: badAxes }, 400);
        this.addSku(shopId, p["id"] as string, { code: v["code"], name: v["name"] ?? null, price_jpy: v["price_jpy"], options: (v["options"] as Row) ?? {}, gtin: v["gtin"] ?? null, compare_at_price_jpy: v["compare_at_price_jpy"] ?? null, available: Number(v["available"] ?? 0) });
        return json(product(p));
      }
      case "api_sku_update": {
        if (!need("products:write")) return unauthorized();
        const k = mine(this.tables.skus.find((x) => x["id"] === args["p_sku_id"]));
        if (!k) return notFound();
        const v = args["p_values"] as Row;
        if (v["options"] !== undefined) {
          const badAxes = this.axesViolation({ ...k, options: v["options"] });
          if (badAxes) return json({ code: "P0001", message: badAxes }, 400);
        }
        for (const key of ["code", "name", "price_jpy", "options", "gtin", "compare_at_price_jpy"]) if (v[key] !== undefined) k[key] = v[key];
        if (v["available"] !== undefined) {
          if (Number(v["available"]) < 0) return json({ code: "P0001", message: "invalid_available" }, 400);
          this.tables.inventory.find((i) => i["sku_id"] === k["id"])!["available"] = v["available"];
        }
        return json(product(this.tables.products.find((x) => x["id"] === k["product_id"])!));
      }
      case "api_categories_list": {
        if (!need("products:read")) return unauthorized();
        return json(this.tables.categories.filter((c) => c["shop_id"] === shopId).map((c) => ({ id: c["id"], slug: c["slug"], name: c["name"], parent_id: c["parent_id"] ?? null, sort_order: c["sort_order"] ?? 0 })));
      }
      case "api_category_save": {
        if (!need("products:write")) return unauthorized();
        const v = args["p_values"] as Row;
        const parent = this.categoryRef(shopId, v["parent"]);
        if (parent === false) return json({ code: "P0001", message: "category_not_found" }, 400);
        let c = this.tables.categories.find((x) => x["shop_id"] === shopId && x["slug"] === v["slug"]);
        if (!c) c = this.addCategory(shopId, { slug: v["slug"], name: v["name"] });
        if (v["name"]) c["name"] = v["name"];
        if (v["parent"] !== undefined) c["parent_id"] = parent;
        if (v["sort_order"] !== undefined) c["sort_order"] = v["sort_order"];
        return json({ id: c["id"], slug: c["slug"], name: c["name"], parent_id: c["parent_id"] ?? null, sort_order: c["sort_order"] ?? 0 });
      }
      case "api_sku_delete": {
        if (!need("products:write")) return unauthorized();
        const k = mine(this.tables.skus.find((x) => x["id"] === args["p_sku_id"]));
        if (!k) return notFound();
        this.cascadeDelete("skus", k);
        return json(product(this.tables.products.find((x) => x["id"] === k["product_id"])!));
      }
      case "api_image_add": {
        if (!need("products:write")) return unauthorized();
        if (args["p_options"] !== undefined && badImageOptions(args["p_options"])) return json({ code: "P0001", message: "invalid_options" }, 400);
        const p = mine(this.tables.products.find((x) => x["id"] === args["p_product_id"]));
        if (!p) return notFound();
        if (!String(args["p_storage_key"]).startsWith(`shops/${shopId}/`)) return json({ code: "P0001", message: "invalid_storage_key" }, 400);
        this.tables.product_images.push({ id: `img-${++this.seq}`, shop_id: shopId, product_id: p["id"], storage_key: args["p_storage_key"], thumb_key: null, width: null, height: null, sort_order: this.tables.product_images.filter((i) => i["product_id"] === p["id"]).length, created_at: this.now(), options: args["p_options"] ?? {} });
        return json(product(p));
      }
      case "api_image_add_file": {
        // 0037: キーの形の検査は test/db/api-image-upload.test.ts（本物の SQL）
        if (!need("products:write")) return unauthorized();
        if (args["p_options"] !== undefined && badImageOptions(args["p_options"])) return json({ code: "P0001", message: "invalid_options" }, 400);
        const p = mine(this.tables.products.find((x) => x["id"] === args["p_product_id"]));
        if (!p) return notFound();
        if (!String(args["p_storage_key"]).startsWith(`shops/${shopId}/products/${p["id"]}/`)) return json({ code: "P0001", message: "invalid_storage_key" }, 400);
        const id = crypto.randomUUID();
        this.tables.product_images.push({ id, shop_id: shopId, product_id: p["id"], storage_key: args["p_storage_key"], thumb_key: args["p_thumb_key"] ?? null, width: args["p_width"] ?? null, height: args["p_height"] ?? null, sort_order: this.tables.product_images.filter((i) => i["product_id"] === p["id"]).length, created_at: this.now(), options: args["p_options"] ?? {} });
        return json({ image_id: id, product: product(p) });
      }
      case "api_product_set_option_axes": {
        if (!need("products:write")) return unauthorized();
        const p = mine(this.tables.products.find((x) => x["id"] === args["p_product_id"]));
        if (!p) return notFound();
        const axes = args["p_axes"] ?? null;
        if (axes !== null && (!Array.isArray(axes) || axes.length > 3 || axes.some((a) => !a || typeof (a as Row)["key"] !== "string" || !(a as Row)["key"]))) return json({ code: "P0001", message: "invalid_option_axes" }, 400);
        if (Array.isArray(axes)) {
          const bad = this.productAxesViolation(String(p["id"]), axes as Row[]);
          if (bad) return json({ code: "P0001", message: bad }, 400);
        }
        Object.assign(p, { option_axes: axes, option_axes_custom: axes !== null });
        return json(product(p));
      }
      case "api_image_set_options": {
        // 0063: 形の検査（banto_image_options_ok）は test/db/sku-images.test.ts（本物の SQL）
        if (!need("products:write")) return unauthorized();
        const o = args["p_options"];
        if (badImageOptions(o)) return json({ code: "P0001", message: "invalid_options" }, 400);
        const i = mine(this.tables.product_images.find((x) => x["id"] === args["p_image_id"]));
        if (!i) return notFound();
        i["options"] = o;
        return json(product(this.tables.products.find((x) => x["id"] === i["product_id"])!));
      }
      // 0127: 洗濯表示（形の検査は本物の DB。test/db/care-labels.test.ts）
      case "api_care_set": {
        if (!need("products:write")) return unauthorized();
        const table = args["p_target"] === "category" ? this.tables.categories : args["p_target"] === "product" ? this.tables.products : null;
        if (!table) return json({ code: "P0001", message: "invalid_care_target" }, 400);
        const row = table.find((x) => x["shop_id"] === shopId && (x["id"] === args["p_ref"] || x["slug"] === args["p_ref"]));
        if (!row) return notFound();
        row["care"] = args["p_care"] ?? null;
        return json({ target: args["p_target"], id: row["id"], care: row["care"] });
      }
      case "api_size_chart_get":
      case "api_size_chart_set": {
        // 0095
        if (!need(fn === "api_size_chart_get" ? "products:read" : "products:write")) return unauthorized();
        const cat = (args["p_category_id"] as string | null) ?? null;
        const prod = (args["p_product_id"] as string | null) ?? null;
        if (prod && !this.tables.products.some((x) => x["id"] === prod && x["shop_id"] === shopId)) return notFound();
        if (cat && !this.tables.categories.some((x) => x["id"] === cat && x["shop_id"] === shopId)) return notFound();
        if (fn === "api_size_chart_get") return json(this.sizeChartGet(String(shopId), cat, prod, false));
        const own = this.sizeChartRow(String(shopId), cat, prod);
        const data = { ...(args["p_data"] as Row), image: own?.["image_key"] ? { key: own["image_key"], width: own["image_width"], height: own["image_height"] } : null };
        const r = this.sizeChartWrite(String(shopId), cat, prod, data);
        if ("error" in r) return json({ code: "P0001", message: r.error }, 400);
        const { old_image_key: _o, ...rest } = r;
        return json(rest);
      }
      case "api_image_settings": {
        // 0092
        if (!need("products:read")) return unauthorized();
        const st = (this.tables.shops.find((x) => x["id"] === shopId)?.["settings"] ?? {}) as Record<string, unknown>;
        const im = (st["images"] ?? {}) as Record<string, unknown>;
        const max = [1600, 2048, 2560, 3200].includes(Number(im["max_width"])) ? Number(im["max_width"]) : 1600;
        return json({ max_width: max, max_height: 4096, thumb_width: 400, variant_widths: [800, 1600, 2048, 2560], processing: im["processing"] === "plugin" ? "plugin" : "browser" });
      }
      case "api_image_target": {
        // 0077: 本物の SQL は test/db/api-image-replace.test.ts
        if (!need("products:write")) return unauthorized();
        const i = mine(this.tables.product_images.find((x) => x["id"] === args["p_image_id"]));
        if (!i) return notFound();
        return json({ shop_id: shopId, product_id: i["product_id"] });
      }
      case "api_image_replace_file": {
        if (!need("products:write")) return unauthorized();
        const i = mine(this.tables.product_images.find((x) => x["id"] === args["p_image_id"]));
        if (!i) return notFound();
        if (!String(args["p_storage_key"]).startsWith(`shops/${shopId}/products/${i["product_id"]}/`) || args["p_storage_key"] === i["storage_key"]) return json({ code: "P0001", message: "invalid_storage_key" }, 400);
        const previous = { storage_key: i["storage_key"], thumb_key: i["thumb_key"] ?? null, variants: i["variants"] ?? [] };
        // 0092: 中間の段とサムネイルの横幅も差し替える（本物の SQL は test/db/image-processing.test.ts）
        const variants = (args["p_variants"] as number[] | undefined) ?? [];
        if (variants.some((v) => args["p_width"] == null || v >= Number(args["p_width"]))) return json({ code: "P0001", message: "invalid_variants" }, 400);
        Object.assign(i, { storage_key: args["p_storage_key"], thumb_key: args["p_thumb_key"] ?? null, width: args["p_width"] ?? null, height: args["p_height"] ?? null }, "p_variants" in args ? { variants, thumb_width: args["p_thumb_width"] ?? null } : {});
        return json({ image_id: i["id"], previous, product: product(this.tables.products.find((x) => x["id"] === i["product_id"])!) });
      }
      case "api_images_reorder": {
        // 0078: 本物の SQL は test/db/api-image-order.test.ts
        if (!need("products:write")) return unauthorized();
        const p = mine(this.tables.products.find((x) => x["id"] === args["p_product_id"]));
        if (!p) return notFound();
        const want = args["p_image_ids"] as string[];
        const imgs = this.tables.product_images.filter((i) => i["product_id"] === p["id"]);
        if (want.length !== imgs.length || new Set(want).size !== want.length || !want.every((id) => imgs.some((i) => i["id"] === id))) return json({ code: "P0001", message: "image_ids_mismatch" }, 400);
        want.forEach((id, n) => (imgs.find((i) => i["id"] === id)!["sort_order"] = n));
        return json(product(p));
      }
      case "api_image_delete": {
        if (!need("products:write")) return unauthorized();
        const i = mine(this.tables.product_images.find((x) => x["id"] === args["p_image_id"]));
        if (!i) return notFound();
        this.tables.product_images = this.tables.product_images.filter((x) => x !== i);
        return json({ storage_key: i["storage_key"], thumb_key: i["thumb_key"] ?? null });
      }
      case "api_order_payment_info": {
        if (!need("orders:write")) return unauthorized();
        const o = mine(this.tables.orders.find((x) => x["id"] === args["p_order_id"]));
        return o ? json({ order_id: o["id"], status: o["status"], payment_provider: o["payment_provider"] ?? null, payment_ref: o["payment_ref"] ?? null, total_jpy: o["total_jpy"], payment_status: o["payment_status"] ?? "paid" }) : notFound();
      }
      case "api_order_cancel": {
        if (!need("orders:write")) return unauthorized();
        if (!mine(this.tables.orders.find((x) => x["id"] === args["p_order_id"]))) return notFound();
        const r = this.cancelOrder(args["p_order_id"], shopId, args["p_refunded"] === true, args["p_reason"] ?? null);
        if (r.status !== 200) return r;
        return json(order(this.tables.orders.find((x) => x["id"] === args["p_order_id"])!));
      }
      case "api_orders_list": {
        if (!need("orders:read")) return unauthorized();
        // 0105 の引数（古い DB は知らない引数で関数を見つけられない）
        if (("p_customer_id" in args || "p_updated_since" in args || "p_after" in args) && !this.appliedMigrations.includes("0105_ma_ports")) return json({ code: "PGRST202", message: "Could not find the function public.api_orders_list" }, 404);
        const q = args["p_query"] as string | null;
        const all = this.tables.orders.filter((o) => o["shop_id"] === shopId && (args["p_status"] == null || o["status"] === args["p_status"]) && (args["p_customer_id"] == null || o["customer_id"] === args["p_customer_id"]) && (args["p_tag"] == null || (Array.isArray(o["tags"]) && (o["tags"] as string[]).includes(String(args["p_tag"])))) && (!q || String(o["number"]) === q || ((piiPart("contact") && String(o["customer_email"] ?? "").includes(q)) || ((piiPart("contact") || piiPart("address")) && String(o["customer_name"] ?? "").includes(q)))));
        return json({ items: all.map((o) => order(o)), total: all.length, limit: 50, offset: 0, pii: piiPart("contact") && piiPart("address"), ...(this.appliedMigrations.includes("0173_orders_pii_split") ? { pii_parts: { contact: piiPart("contact"), address: piiPart("address"), note: need("orders:pii") } } : {}) });
      }
      // 0155: 会員へのお知らせ（本物の形の確かめ・連携の分け方は test/db/member-news.test.ts）
      case "api_member_news_list":
      case "api_member_news_create":
      case "api_member_news_delete": {
        if (!need("member_news:write")) return unauthorized();
        const shopRow = this.tables.shops.find((x) => x["id"] === shopId);
        if (((shopRow?.["settings"] as Row | undefined)?.["modules"] as Row | undefined)?.["member_news"] !== true) return json({ code: "P0001", message: "module_disabled" }, 400);
        const epId = (tok["endpoint_id"] as string | null | undefined) ?? null;
        const own = (d: Row) => d["shop_id"] === shopId && ((d["endpoint_id"] as string | null | undefined) ?? null) === epId;
        if (fn === "api_member_news_list") return json({ items: this.tables.member_news.filter((n) => own(n) && (args["p_customer_id"] == null || n["customer_id"] === args["p_customer_id"])) });
        if (fn === "api_member_news_delete") {
          const at = this.tables.member_news.findIndex((n) => n["id"] === args["p_id"] && own(n));
          if (at < 0) return json({ code: "P0001", message: "not_found" }, 400);
          this.tables.member_news.splice(at, 1);
          return json({ deleted: true });
        }
        const v = (args["p_values"] ?? {}) as Row;
        if (typeof v["title"] !== "string" || !v["title"].trim()) return json({ code: "22023", message: "invalid_member_news:title" }, 400);
        if (v["customer_id"] != null && !this.tables.customers.some((c) => c["id"] === v["customer_id"] && c["shop_id"] === shopId)) return json({ code: "22023", message: "invalid_member_news:customer" }, 400);
        const row: Row = { id: crypto.randomUUID(), shop_id: shopId, customer_id: v["customer_id"] ?? null, title: v["title"].trim(), body: v["body"] ?? "", url: v["url"] ?? null, starts_at: v["starts_at"] ?? this.now(), ends_at: v["ends_at"] ?? null, audience_id: v["audience_id"] ?? null, endpoint_id: epId, created_at: this.now() };
        this.tables.member_news.push(row);
        return json(row);
      }
      // 0111: お店の画面のダイアログ（本物の形の確かめ・連携の分け方は test/db/dialogs-api.test.ts）
      case "api_dialogs_list":
      case "api_dialog_create":
      case "api_dialog_update":
      case "api_dialog_delete": {
        if (!need("dialogs:write")) return unauthorized();
        const shopRow = this.tables.shops.find((x) => x["id"] === shopId);
        if (((shopRow?.["settings"] as Row | undefined)?.["modules"] as Row | undefined)?.["dialogs"] !== true) return json({ code: "P0001", message: "module_disabled" }, 400);
        const epId = (tok["endpoint_id"] as string | null | undefined) ?? null;
        const own = (d: Row) => d["shop_id"] === shopId && ((d["endpoint_id"] as string | null | undefined) ?? null) === epId;
        if (fn === "api_dialogs_list") return json(this.tables.dialogs.filter(own));
        const v = (args["p_values"] ?? {}) as Row;
        if (fn === "api_dialog_create") {
          if (!v["name"] || !v["title"]) return json({ code: "23502", message: 'null value in column "title" of relation "dialogs" violates not-null constraint' }, 400);
          const row: Row = { id: crypto.randomUUID(), shop_id: shopId, endpoint_id: epId, enabled: true, priority: 0, layout: "bar", body: "", buttons: [], audience: "all", pages: { kinds: ["all"] }, trigger: {}, snooze_days: 7, ...v };
          this.tables.dialogs.push(row);
          return json(row);
        }
        const d = this.tables.dialogs.find((x) => x["id"] === args["p_id"] && own(x));
        if (!d) return notFound();
        if (fn === "api_dialog_delete") {
          this.tables.dialogs = this.tables.dialogs.filter((x) => x !== d);
          return json(true);
        }
        Object.assign(d, v);
        return json(d);
      }
      case "api_order_annotate": {
        // 0106: 本物（形・権限・マスキング）は test/db/order-tags.test.ts
        if (!need("orders:write")) return unauthorized();
        if (args["p_note_set"] && !need("orders:pii")) return json({ code: "P0001", message: "pii_scope_required" }, 400);
        const o = mine(this.tables.orders.find((x) => x["id"] === args["p_order_id"]));
        if (!o) return notFound();
        const cur = Array.isArray(o["tags"]) ? (o["tags"] as string[]) : [];
        const next = Array.isArray(args["p_tags"]) ? (args["p_tags"] as string[]) : [...cur.filter((x) => !((args["p_remove"] as string[] | null) ?? []).includes(x)), ...((args["p_add"] as string[] | null) ?? [])];
        const norm = [...new Set(next.map((x) => x.trim()).filter(Boolean))];
        if (norm.length > 20 || norm.some((x) => x.length > 40 || x.includes(","))) return json({ code: "P0001", message: "invalid_tags" }, 400);
        o["tags"] = norm;
        if (args["p_note_set"]) o["note"] = typeof args["p_note"] === "string" && args["p_note"].trim() ? args["p_note"] : null;
        return json({ ...order(o), tags: norm, ...(need("orders:pii") ? { note: o["note"] ?? null } : {}) });
      }
      case "api_line_message_begin": {
        if (!need("line:send")) return unauthorized();
        const cust = this.tables.customers.find((c) => c["id"] === args["p_customer_id"] && c["shop_id"] === shopId);
        if (!cust) return notFound();
        let row = this.lineMessages.find((m) => m["shop_id"] === shopId && m["idem_key"] === args["p_key"]);
        if (row && row["customer_id"] !== cust["id"]) return json({ code: "P0001", message: "idempotency_key_reused" }, 400);
        if (row && ["sent", "no_line", "not_friend", "declined"].includes(String(row["status"]))) return json({ id: row["id"], status: row["status"], done: true });
        const line = this.memberIdentities.find((m) => m["shop_id"] === shopId && m["customer_id"] === cust["id"] && m["provider"] === "line");
        if (!line) {
          if (!row) this.lineMessages.push((row = { id: crypto.randomUUID(), shop_id: shopId, customer_id: cust["id"], idem_key: args["p_key"], status: "no_line" }));
          row["status"] = "no_line";
          return json({ id: row["id"], status: "no_line", done: true });
        }
        // 0194: 本人が LINE の案内を断っていたら送らない（月の数に入れない）
        if (cust["line_marketing_consent"] === false) {
          if (!row) this.lineMessages.push((row = { id: crypto.randomUUID(), shop_id: shopId, customer_id: cust["id"], idem_key: args["p_key"], status: "declined" }));
          row["status"] = "declined";
          return json({ id: row["id"], status: "declined", done: true });
        }
        const shop = this.tables.shops.find((x) => x["id"] === shopId)!;
        const lim = (shop["settings"] as Row | undefined)?.["line_marketing_limit"];
        const limit = typeof lim === "number" ? lim : 150;
        const count = this.lineMessages.filter((m) => m["shop_id"] === shopId && ["pending", "sent"].includes(String(m["status"]))).length;
        if ((!row || row["status"] === "failed") && count >= limit) return json({ status: "quota", done: true, limit, count });
        if (!row) this.lineMessages.push((row = { id: crypto.randomUUID(), shop_id: shopId, customer_id: cust["id"], idem_key: args["p_key"], status: "pending" }));
        row["status"] = "pending";
        return json({ id: row["id"], status: "pending", done: false, shop_id: shopId, line_user_id: line["subject"], retry_key: row["id"] });
      }
      case "api_line_message_finish": {
        if (!need("line:send")) return unauthorized();
        const row = this.lineMessages.find((m) => m["id"] === args["p_id"] && m["shop_id"] === shopId && m["status"] === "pending");
        if (!row) return notFound();
        row["status"] = args["p_status"];
        return json({ id: row["id"], status: row["status"] });
      }
      case "api_line_usage": {
        if (!need("line:send")) return unauthorized();
        return json({ month: "2026-11", count: this.lineMessages.filter((m) => m["shop_id"] === shopId && ["pending", "sent"].includes(String(m["status"]))).length, limit: 150 });
      }
      case "api_reservation_payment_reminder": {
        // 0182（本物は test/db/payment-reminder-api.test.ts）
        if (!need("orders:read")) return unauthorized();
        const r = this.tables.reservations.find((x) => x["id"] === args["p_reservation_id"] && x["shop_id"] === shopId);
        if (!r || r["status"] !== "pending" || !r["payment_session"] || Date.parse(String(r["expires_at"])) <= Date.now() || this.tables.orders.some((o) => o["reservation_id"] === r["id"])) return notFound();
        const shop = this.tables.shops.find((x) => x["id"] === shopId)!;
        const cust = (r["customer"] ?? {}) as Record<string, unknown>;
        const contact = scopes.includes("orders:contact") || scopes.includes("orders:pii");
        return json({
          reservation_id: r["id"],
          shop_id: shopId,
          customer_id: r["customer_id"] ?? null,
          created_at: r["created_at"],
          expires_at: r["expires_at"],
          total_jpy: this.reservationTotal(r),
          payment_method: r["payment_method"] ?? null,
          items: (r["items"] as { qty: number; unit_price_jpy: number }[]).map((i) => ({ product_name: "Tシャツ", sku_name: "M", sku_code: "TEE-M", qty: i.qty, unit_price_jpy: i.unit_price_jpy })),
          shop: { slug: shop["slug"], domain: shop["domain"] ?? null },
          ...(contact ? { email: cust["customer_email"] ?? null, name: cust["customer_name"] ?? null } : {}),
        });
      }
      case "api_order_get": {
        if (!need("orders:read")) return unauthorized();
        const o = mine(this.tables.orders.find((x) => x["id"] === args["p_order_id"]));
        return o ? json(order(o)) : notFound();
      }
      case "api_order_payment_record": {
        // 0156（本物は test/db/order-payment-status.test.ts）
        if (!need("orders:write")) return unauthorized();
        const o = mine(this.tables.orders.find((x) => x["id"] === args["p_order_id"]));
        if (!o) return notFound();
        const r = this.recordPayment(o);
        if (r) return r;
        return json(order(o));
      }
      case "api_order_update_status": {
        if (!need("orders:write")) return unauthorized();
        if (args["p_status"] !== "shipped") return json({ code: "P0001", message: "invalid_status" }, 400);
        const o = mine(this.tables.orders.find((x) => x["id"] === args["p_order_id"] && (x["status"] === "paid" || x["status"] === "pending")));
        if (!o) return notFound();
        o["status"] = args["p_status"];
        if (args["p_status"] === "shipped") o["shipped_at"] = this.now();
        this.enqueue(shopId, `order.${String(args["p_status"])}`, { order_id: o["id"] });
        return json(order(o));
      }
      case "api_sales_summary": {
        if (!need("stats:read")) return unauthorized();
        if (!["day", "month", "product"].includes(String(args["p_group_by"]))) return json({ code: "P0001", message: "invalid_group_by" }, 400);
        // p_time_zone は 0076 から。古い DB に知らない引数を送ると PostgREST は関数を見つけられない
        if ("p_time_zone" in args && !this.appliedMigrations.includes("0076_sales_timezone")) return json({ code: "PGRST202", message: "Could not find the function public.api_sales_summary" }, 404);
        return json(this.salesSummary(shopId, String(args["p_from"]), String(args["p_to"]), String(args["p_group_by"]), (args["p_time_zone"] as string | null | undefined) ?? null));
      }
      case "api_inventory_low": {
        if (!need("stats:read")) return unauthorized();
        const th = Number(args["p_threshold"] ?? 3);
        return json(this.tables.inventory.filter((i) => i["shop_id"] === shopId && Number(i["available"]) <= th).map((i) => { const k = this.tables.skus.find((x) => x["id"] === i["sku_id"])!; return { sku_id: k["id"], sku_code: k["code"], available: i["available"] }; }));
      }
      default:
        return json({ code: "PGRST202", message: `Could not find the function public.${fn}` }, 404);
    }
  }

  orderItemsJson(orderId: unknown): Row[] {
    return this.tables.order_items.filter((i) => i["order_id"] === orderId).map((i) => {
      const k = this.tables.skus.find((x) => x["id"] === i["sku_id"]);
      const p = this.tables.products.find((x) => x["id"] === k?.["product_id"]);
      const rate = i["tax_rate"] ?? null;
      return { name: p?.["name"] ?? null, sku: k?.["name"] ?? k?.["code"] ?? null, qty: i["qty"], unit_price_jpy: i["unit_price_jpy"], tax_rate: rate, discount_jpy: i["discount_jpy"] ?? 0 };
    });
  }

  /** 0017 のトリガーの再現: SKU の商品の区分とショップの設定から税率 */
  taxRateOf(item: Row): number {
    const k = this.tables.skus.find((x) => x["id"] === item["sku_id"]);
    const p = this.tables.products.find((x) => x["id"] === k?.["product_id"]);
    const settings = (this.tables.shops.find((s) => s["id"] === item["shop_id"])?.["settings"] ?? {}) as Row;
    const cls = String(p?.["tax_class"] ?? "standard");
    return cls === "exempt" ? 0 : cls === "reduced" ? Number(settings["tax_rate_reduced"] ?? 8) : Number(settings["tax_rate"] ?? 10);
  }

  /** 0045 の banto_member_session_live: 取り消されていない・期限内・世代が今と同じ */
  /** ログインを確かめた時刻（0090 の authenticated_at。無ければ作った時刻）のエポックミリ秒 */
  private sessionAuthAt(ms: Row): number {
    return Date.parse(String(ms["authenticated_at"] ?? ms["created_at"]));
  }

  /** 0090: p_session_id を渡された操作は、ログインを確かめてから 15 分以内の生きたセッションだけ。満たさなければ reauth_required */
  private reauthGuard(shopId: unknown, customerId: unknown, epoch: unknown, sessionId: unknown, now: number): Response | null {
    if (!sessionId) return null;
    const ms = this.liveMemberSession(shopId, customerId, epoch, sessionId, now);
    if (!ms || now - this.sessionAuthAt(ms) > 15 * 60_000) return json({ code: "P0001", message: "reauth_required" }, 400);
    return null;
  }

  private liveMemberSession(shopId: unknown, customerId: unknown, epoch: unknown, sessionId: unknown, now: number): Row | null {
    const c = this.tables.customers.find((x) => x["id"] === customerId && x["shop_id"] === shopId);
    const ms = this.memberSessions.find((x) => x["id"] === sessionId && x["shop_id"] === shopId && x["customer_id"] === customerId);
    if (!c || !ms || Number(c["session_epoch"] ?? 0) !== epoch || ms["session_epoch"] !== epoch || ms["revoked_at"] || Number(ms["expires_at"]) <= now) return null;
    return ms;
  }

  /** lookup_order・member_order（0017）の形 */
  orderJson(o: Row): Row {
    const settings = (this.tables.shops.find((s) => s["id"] === o["shop_id"])?.["settings"] ?? {}) as Row;
    return {
      number: o["number"], status: o["status"], created_at: o["created_at"], shipped_at: o["shipped_at"] ?? null, total_jpy: o["total_jpy"], shipping_jpy: o["shipping_jpy"] ?? 0,
      discount_jpy: o["discount_jpy"] ?? 0, discounts: o["discounts"] ?? [], shipping_tax_rate: o["shipping_tax_rate"] ?? Number(settings["tax_rate"] ?? 10),
      tax_rounding: o["tax_rounding"] ?? settings["tax_rounding"] ?? "floor", payment_provider: o["payment_provider"] ?? null, items: this.orderItemsJson(o["id"]),
      ...(o["payment_status"] ? { payment_status: o["payment_status"], paid_at: o["paid_at"] ?? null } : {}),
      ...(o["fee_jpy"] ? { fee_jpy: o["fee_jpy"] } : {}),
      tracking: o["tracking_number"] ? { carrier: o["tracking_carrier"], number: o["tracking_number"] } : null,
    };
  }

  /** 0156 の banto_order_payment_record の再現。入金済みなら何もしない。断るときは応答を返す */
  recordPayment(o: Row): Response | null {
    if (o["payment_status"] !== "unpaid") return null;
    if (!["pending", "shipped"].includes(String(o["status"]))) return json({ code: "P0001", message: "not_payable" }, 400);
    Object.assign(o, { payment_status: "paid", paid_at: this.now(), ...(o["status"] === "pending" ? { status: "paid" } : {}) });
    this.enqueue(String(o["shop_id"]), "order.paid", { order_id: o["id"], order_number: o["number"], shop_id: o["shop_id"], total_jpy: o["total_jpy"], status: o["status"], payment_status: "paid", recorded_payment: true });
    return null;
  }

  cancelOrder(orderId: unknown, shopId: unknown, refunded: boolean, reason: unknown = null): Response {
    const o = this.tables.orders.find((x) => x["id"] === orderId && x["shop_id"] === shopId);
    if (!o) return json({ code: "P0001", message: "not_found" }, 400);
    if (o["status"] === "cancelled" || o["status"] === "refunded") return json({ order_id: o["id"], status: o["status"], already: true });
    // 0156: 未入金の注文は受付（pending）と発送の後（受け取り拒否）も取り消せる。返金は無い
    const unpaid = o["payment_status"] === "unpaid";
    if (!(o["status"] === "paid" || o["status"] === "pending" || (o["status"] === "shipped" && unpaid))) return json({ code: "P0001", message: "not_cancellable" }, 400);
    if (reason != null && (reason !== "refused" || !unpaid || o["status"] !== "shipped")) return json({ code: "P0001", message: "invalid_cancel_reason" }, 400);
    if (unpaid) refunded = false;
    o["cancel_reason"] = reason ?? null;
    for (const it of this.tables.order_items.filter((i) => i["order_id"] === o["id"])) {
      const inv = this.tables.inventory.find((i) => i["sku_id"] === it["sku_id"]);
      if (inv) inv["available"] = Number(inv["available"]) + Number(it["qty"]);
    }
    this.releaseCoupons(o["reservation_id"]);
    o["status"] = refunded ? "refunded" : "cancelled";
    this.enqueue(String(shopId), "order.cancelled", { order_id: o["id"], order_number: o["number"], refunded });
    return json({ order_id: o["id"], status: o["status"], already: false, payment_provider: o["payment_provider"] ?? null, payment_ref: o["payment_ref"] ?? null });
  }

  /** クーポンの枠と使用の記録を戻す（banto_release_coupons と 0019 のトリガーの再現） */
  releaseCoupons(reservationId: unknown): void {
    for (const r of this.tables.coupon_redemptions) if (r["reservation_id"] === reservationId) r["status"] = "released";
    for (const g of this.tables.coupon_grants) if (g["reservation_id"] === reservationId && (g["status"] === "held" || g["status"] === "used")) Object.assign(g, { status: "available", reservation_id: null, used_at: null });
  }

  /** 発行済みのクーポンを作る（テスト用。本物は coupon_grants_issue） */
  addGrant(shopId: string, campaignId: string, fields: Partial<Row> = {}): Row & { id: string; code: string } {
    const row = { id: `grant-${++this.seq}`, shop_id: shopId, campaign_id: campaignId, code: `G${String(this.seq).padStart(4, "0")}-TEST-CODE`, customer_id: null, status: "available", expires_at: null, reservation_id: null, created_at: this.now(), used_at: null, ...fields };
    this.tables.coupon_grants.push(row);
    return row as Row & { id: string; code: string };
  }

  /** クーポンの使用回数（戻していないもの） */
  private couponUses(campaignId: unknown, subject?: unknown): number {
    return this.tables.coupon_redemptions.filter((r) => r["campaign_id"] === campaignId && r["status"] !== "released" && (subject === undefined || r["subject"] === subject)).length;
  }

  /** service_role 専用 RPC の模倣。本物のロジックは test/db/ で検証している */
  /** 0012_member_auth の RPC（照合・回数の制限・世代）。本物の振る舞いは test/db/member-auth.test.ts で確かめる */
  private memberRpc(fn: string, args: Record<string, unknown>): Response {
    const shopId = String(args["p_shop_id"] ?? "");
    const shop = this.tables.shops.find((x) => x["id"] === shopId);
    const enabled = (shop?.["settings"] as Row | undefined)?.["members_enabled"] === true;
    const findCustomer = (id: unknown, epoch: unknown) => this.tables.customers.find((c) => c["shop_id"] === shopId && c["id"] === id && Number(c["session_epoch"] ?? 0) === Number(epoch));
    const now = Date.now();
    switch (fn) {
      case "member_login_start": {
        const email = String(args["p_email"] ?? "").trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ code: "P0001", message: "invalid_email" }, 400);
        if (!enabled) return json({ code: "P0001", message: "members_disabled" }, 400);
        const ep = this.tables.hook_endpoints.find((e) => e["shop_id"] === shopId && e["enabled"] !== false && e["url"] === "https://banto.invalid/plugins/email_resend");
        const from = String(((ep?.["settings"] ?? {}) as Row)["from"] ?? "").trim();
        if (!from) return json({ code: "P0001", message: "mail_not_configured" }, 400);
        {
          const limitHit = this.planLimitHit("mail_per_day"); // 0053
          if (limitHit) return limitHit;
        }
        // 0029: 同じ IP から同じ人へ 15 分 3 回・1 日 10 回、同じ IP から 1 時間 30 回、アドレス全体 1 日 30 通、ショップ全体 1 時間 100・1 日 500
        const mine = this.memberChallenges.filter((c) => c["shop_id"] === shopId && c["email"] === email);
        const ip = args["p_ip_hash"] ?? null;
        const within = (rows: Row[], ms: number) => rows.filter((c) => now - Number(c["created_at"]) < ms).length;
        const all = this.memberChallenges.filter((c) => c["shop_id"] === shopId);
        const sameIp = ip ? mine.filter((c) => c["ip_hash"] === ip) : [];
        const shopLimit = (key: string, dflt: number) => {
          const v = String(((this.tables.shops.find((x) => x["id"] === shopId)?.["settings"] as Row | undefined)?.["members_login_limits"] as Row | undefined)?.[key] ?? "");
          return /^[0-9]{1,4}$/.test(v) ? Number(v) : dflt;
        };
        const limited = ip
          ? within(sameIp, 15 * 60_000) >= 3 || within(sameIp, 86400_000) >= 10 || within(all.filter((c) => c["ip_hash"] === ip), 3600_000) >= shopLimit("per_ip_per_hour", 30)
          : within(mine, 15 * 60_000) >= 5;
        if (limited || within(mine, 86400_000) >= 30 || within(all, 3600_000) >= shopLimit("per_hour", 100) || within(all, 86400_000) >= shopLimit("per_day", 500)) {
          return json({ send: false, challenge_id: crypto.randomUUID(), mail_from: from });
        }
        // 直近 3 つまで有効
        const open = mine.filter((c) => !c["consumed_at"]).sort((a, b) => Number(b["created_at"]) - Number(a["created_at"]));
        for (const c of open.slice(2)) c["consumed_at"] = now;
        const id = crypto.randomUUID();
        this.memberChallenges.push({ id, shop_id: shopId, email, code_hash: args["p_code_hash"], link_hash: args["p_link_hash"], ip_hash: ip, return_to: args["p_return_to"] ?? null, attempts: 0, created_at: now, expires_at: now + 900_000, consumed_at: null });
        return json({ send: true, challenge_id: id, mail_from: from });
      }
      case "member_login_peek": {
        const ch = this.memberChallenges.find((c) => c["id"] === args["p_challenge_id"] && c["shop_id"] === shopId && c["link_hash"] === args["p_link_hash"]);
        return json(ch && !ch["consumed_at"] && Number(ch["expires_at"]) > now && Number(ch["attempts"]) < 5 ? ch["email"] : null);
      }
      case "member_login_verify": {
        const ch = this.memberChallenges.find((c) => c["id"] === args["p_challenge_id"] && c["shop_id"] === shopId);
        if (!ch) return json({ ok: false, reason: "invalid" });
        if (ch["consumed_at"] || Number(ch["expires_at"]) < now || Number(ch["attempts"]) >= 5) return json({ ok: false, reason: "expired" });
        if (this.memberChallenges.filter((c) => c["shop_id"] === shopId && c["email"] === ch["email"] && now - Number(c["created_at"]) < 86400_000).reduce((n, c) => n + Number(c["attempts"] ?? 0), 0) >= 50) return json({ ok: false, reason: "expired" });
        const match = (args["p_code_hash"] != null && ch["code_hash"] === args["p_code_hash"]) || (args["p_link_hash"] != null && ch["link_hash"] === args["p_link_hash"]);
        if (!match) {
          ch["attempts"] = Number(ch["attempts"]) + 1;
          if (Number(ch["attempts"]) >= 5) ch["consumed_at"] = now;
          return json({ ok: false, reason: Number(ch["attempts"]) >= 5 ? "expired" : "invalid" });
        }
        ch["consumed_at"] = now;
        if (!enabled) return json({ ok: false, reason: "expired" });
        let cust = this.tables.customers.find((c) => c["shop_id"] === shopId && String(c["email"] ?? "").toLowerCase() === ch["email"]);
        let created = false;
        if (!cust) {
          const limitHit = this.planLimitHit("customers");
          if (limitHit) return limitHit;
          cust = { id: crypto.randomUUID(), shop_id: shopId, email: ch["email"], name: null, default_address: null, session_epoch: 0, created_at: new Date().toISOString() };
          this.tables.customers.push(cust);
          created = true;
        }
        cust["last_login_at"] = new Date().toISOString();
        return json({ ok: true, customer_id: cust["id"], session_epoch: Number(cust["session_epoch"] ?? 0), email: cust["email"], created, return_to: ch["return_to"] ?? null });
      }
      case "member_claim_coupon": {
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json({ ok: false, reason: "session" });
        const k = this.tables.coupon_campaigns.find((x) => x["id"] === args["p_campaign_id"] && x["shop_id"] === shopId && x["claimable"] === true && x["active"] !== false);
        if (!k) return json({ ok: false, reason: "unavailable" });
        if (this.tables.coupon_grants.some((g) => g["campaign_id"] === k["id"] && g["customer_id"] === c["id"] && g["status"] !== "revoked")) return json({ ok: false, reason: "already" });
        const claimed = this.tables.coupon_grants.filter((g) => g["campaign_id"] === k["id"]).length;
        if (k["usage_limit"] != null && claimed >= Number(k["usage_limit"])) return json({ ok: false, reason: "exhausted" });
        const g = this.addGrant(String(shopId), String(k["id"]), { customer_id: c["id"] });
        return json({ ok: true, code: g.code });
      }
      case "member_coupons": {
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json(null);
        return json(this.tables.coupon_grants
          .filter((g) => g["shop_id"] === shopId && g["customer_id"] === c["id"] && g["status"] === "available" && (!g["expires_at"] || Date.parse(String(g["expires_at"])) > now))
          .flatMap((g) => {
            const k = this.tables.coupon_campaigns.find((x) => x["id"] === g["campaign_id"] && x["active"] !== false);
            return k ? [{ code: g["code"], name: k["name"], kind: k["kind"], value: k["value"] ?? 0, expires_at: g["expires_at"] ?? k["ends_at"] ?? null }] : [];
          }));
      }
      case "member_order": {
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json(null);
        const o = this.tables.orders.find((x) => x["shop_id"] === shopId && x["customer_id"] === c["id"] && x["number"] === Number(args["p_number"]));
        return json(o ? this.orderJson(o) : null);
      }
      case "member_get": {
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json(null);
        const orders = args["p_with_orders"]
          ? this.tables.orders
              .filter((o) => o["shop_id"] === shopId && o["customer_id"] === c["id"])
              .sort((x, y) => String(y["created_at"]).localeCompare(String(x["created_at"])))
              .map((o) => ({ id: o["id"], number: o["number"], status: o["status"], total_jpy: o["total_jpy"], shipping_jpy: o["shipping_jpy"] ?? 0, discount_jpy: o["discount_jpy"] ?? 0, created_at: o["created_at"], shipped_at: o["shipped_at"] ?? null }))
          : [];
        const providers = this.memberIdentities.filter((i) => i["shop_id"] === shopId && i["customer_id"] === c["id"]).map((i) => String(i["provider"]));
        // 0180: お支払いが済んでいないお申し込み（本物は test/db/payment-resume.test.ts）
        const pending_payments = args["p_with_orders"]
          ? this.tables.reservations
              .filter((r) => r["shop_id"] === shopId && r["customer_id"] === c["id"] && r["status"] === "pending" && r["payment_session"] && Date.parse(String(r["expires_at"])) > Date.now())
              .map((r) => ({ reservation_id: r["id"], created_at: r["created_at"], expires_at: r["expires_at"], total_jpy: this.reservationTotal(r), payment_method: r["payment_method"] ?? null, items: (r["items"] as { qty: number }[]).map((i) => ({ name: "商品", qty: i.qty })) }))
          : [];
        // 0176・0194: お知らせの受け取り方と LINE の友だち・案内の同意（LINE と結びついた会員だけ値。本物は test/db/line-member-prefs.test.ts）
        const lineLinked = providers.includes("line");
        const line = { notice_channel: c["notice_channel"] ?? "all", notice_line_available: lineLinked, notice_mail_available: lineLinked && Boolean(c["email"]), line_friend: lineLinked ? (c["line_friend"] ?? null) : null, line_marketing_consent: lineLinked ? (c["line_marketing_consent"] ?? null) : null };
        return json({ customer: { id: c["id"], shop_id: shopId, email: c["email"] ?? null, name: c["name"] ?? null, default_address: c["default_address"] ?? null, marketing_consent: c["marketing_consent"] ?? null, has_password: Boolean(c["password_hash"] || c["legacy_password_hash"]), providers, ...line }, orders, pending_payments });
      }
      // 0155: 会員へのお知らせ（本物は test/db/member-news.test.ts。会員の条件は見ない）
      case "member_news_list":
      case "member_news_read": {
        if (!this.liveMemberSession(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], Date.now())) return json(null);
        const cid = args["p_customer_id"];
        const now = Date.now();
        const vis = this.tables.member_news
          .filter((n) => n["shop_id"] === shopId && Date.parse(String(n["starts_at"])) <= now && (!n["ends_at"] || Date.parse(String(n["ends_at"])) > now) && (n["customer_id"] === cid || n["customer_id"] == null))
          .sort((a, b) => String(b["starts_at"]).localeCompare(String(a["starts_at"])))
          .slice(0, 50);
        const isRead = (id: unknown) => this.tables.member_news_reads.some((r) => r["customer_id"] === cid && r["news_id"] === id);
        if (fn === "member_news_read") {
          const ids = args["p_ids"] as string[] | null;
          let n = 0;
          for (const x of vis) {
            if ((ids && !ids.includes(String(x["id"]))) || isRead(x["id"])) continue;
            this.tables.member_news_reads.push({ shop_id: shopId, customer_id: cid, news_id: x["id"], read_at: this.now() });
            n++;
          }
          return json(n);
        }
        const items = vis.map((x) => ({ id: x["id"], title: x["title"], body: x["body"] ?? "", url: x["url"] ?? null, starts_at: x["starts_at"], read: isRead(x["id"]) }));
        return json({ items, unread: items.filter((x) => !x.read).length });
      }
      // 0123: お気に入り（本物は test/db/favorites.test.ts。会員の条件は見ない・上限は 200）
      case "member_favorites":
      case "member_favorite_set":
      case "member_favorites_merge": {
        if (!this.liveMemberSession(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], Date.now())) return json(null);
        const mine = () => this.tables.customer_favorites.filter((x) => x["customer_id"] === args["p_customer_id"]);
        const visible = (id: unknown) => this.tables.products.find((p) => p["id"] === id && p["shop_id"] === shopId && p["published"] === true);
        if (fn === "member_favorites") {
          const rows = mine().map((x) => ({ f: x, p: visible(x["product_id"]) })).filter((x) => x.p);
          rows.sort((a, b) => String(b.f["created_at"]).localeCompare(String(a.f["created_at"])));
          return json(rows.map((x) => ({ product_id: x.p!["id"], slug: x.p!["slug"], created_at: x.f["created_at"] })));
        }
        const add = (id: unknown): boolean => {
          if (!visible(id) || mine().some((x) => x["product_id"] === id)) return false;
          if (mine().length >= 200) return false;
          this.tables.customer_favorites.push({ shop_id: shopId, customer_id: args["p_customer_id"], product_id: id, created_at: new Date(Date.now() + this.tables.customer_favorites.length).toISOString() });
          return true;
        };
        if (fn === "member_favorites_merge") return json(((args["p_product_ids"] as string[] | undefined) ?? []).filter((id) => add(id)).length);
        if (args["p_on"] !== true) {
          this.tables.customer_favorites = this.tables.customer_favorites.filter((x) => !(x["customer_id"] === args["p_customer_id"] && x["product_id"] === args["p_product_id"]));
          return json(true);
        }
        if (!visible(args["p_product_id"])) return json({ code: "P0001", message: "product_not_found" }, 400);
        if (mine().length >= 200 && !mine().some((x) => x["product_id"] === args["p_product_id"])) return json({ code: "P0001", message: "favorites_full" }, 400);
        add(args["p_product_id"]);
        return json(true);
      }
      case "member_set_line_marketing_consent": {
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json(false);
        if (!this.memberIdentities.some((i) => i["shop_id"] === shopId && i["customer_id"] === c["id"] && i["provider"] === "line")) return json({ code: "P0001", message: "line_unavailable" }, 400);
        c["line_marketing_consent"] = Boolean(args["p_consent"]);
        c["line_marketing_consent_at"] = this.now();
        c["line_marketing_consent_source"] = "account";
        return json(true);
      }
      case "member_set_notice_channel": {
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json("invalid");
        const ch = args["p_channel"];
        if (!["all", "line", "mail"].includes(String(ch))) return json("invalid");
        const linked = this.memberIdentities.some((i) => i["shop_id"] === shopId && i["customer_id"] === c["id"] && i["provider"] === "line");
        if (ch !== "all" && !linked) return json("line_unavailable");
        if (ch === "mail" && !c["email"]) return json("mail_unavailable");
        c["notice_channel"] = ch;
        return json("ok");
      }
      case "member_line_friend_record": {
        const c = this.tables.customers.find((x) => x["id"] === args["p_customer_id"] && x["shop_id"] === shopId);
        if (!c || !this.memberIdentities.some((i) => i["shop_id"] === shopId && i["customer_id"] === c["id"] && i["provider"] === "line")) return json(false);
        c["line_friend"] = Boolean(args["p_friend"]);
        c["line_friend_checked_at"] = this.now();
        return json(true);
      }
      case "member_set_marketing_consent": {
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json(false);
        c["marketing_consent"] = Boolean(args["p_consent"]);
        c["marketing_consent_at"] = this.now();
        c["marketing_consent_source"] = "account";
        return json(true);
      }
      case "member_save_address": {
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json(false);
        c["name"] = args["p_name"] ?? null;
        c["default_address"] = args["p_address"] ?? null;
        return json(true);
      }
      case "member_withdraw": {
        // 0090: 15 分以内の再認証、戻り値は { ok, email, mail_from }（本人に知らせる）
        const guard = this.reauthGuard(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], now);
        if (guard) return guard;
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json({ ok: false });
        this.tables.customers.splice(this.tables.customers.indexOf(c), 1);
        return json({ ok: true, email: c["email"] ?? null, mail_from: this.mailFrom(shopId) });
      }
      case "member_logout_all": {
        const guard = this.reauthGuard(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], now);
        if (guard) return guard;
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json(false);
        c["session_epoch"] = Number(c["session_epoch"] ?? 0) + 1;
        return json(true);
      }
      case "member_password_login": {
        const settings = (shop?.["settings"] ?? {}) as Row;
        if (!enabled || settings["members_password"] !== true) return json({ ok: false, reason: "disabled" });
        const email = String(args["p_email"] ?? "").trim().toLowerCase();
        const ip = args["p_ip_hash"] ?? null;
        const fails = this.memberFailures.filter((x) => x["shop_id"] === shopId && x["email"] === email && now - Number(x["at"]) < 15 * 60_000).length;
        const ipFails = ip ? this.memberFailures.filter((x) => x["shop_id"] === shopId && x["ip"] === ip && now - Number(x["at"]) < 3600_000).length : 0;
        if (fails >= 5 || ipFails >= 30) return json({ ok: false, reason: "locked" });
        const c = this.tables.customers.find((x) => x["shop_id"] === shopId && String(x["email"] ?? "").toLowerCase() === email);
        const pw = String(args["p_password"] ?? "");
        let ok = false;
        if (c?.["password_hash"]) ok = c["password_hash"] === `fake$${pw}`;
        else if (c?.["legacy_password_hash"]) {
          ok = this.legacyPasswords.get(String(c["legacy_password_hash"])) === pw.trim();
          if (ok) {
            c["password_hash"] = `fake$${pw}`;
            c["legacy_password_hash"] = null;
          }
        }
        if (!ok || !c) {
          this.memberFailures.push({ shop_id: shopId, email, ip, at: now });
          return json({ ok: false, reason: "invalid" });
        }
        // 0016: 知らせの送信元（メール通知プラグインの「送信元」）
        const mail = this.tables.hook_endpoints.find((e) => e["shop_id"] === shopId && e["enabled"] && e["url"] === "https://banto.invalid/plugins/email_resend");
        const from = ((mail?.["settings"] ?? {}) as Row)["from"];
        return json({ ok: true, customer_id: c["id"], session_epoch: Number(c["session_epoch"] ?? 0), email: c["email"] ?? null, mail_from: typeof from === "string" && from.trim() ? from.trim() : null });
      }
      case "member_set_password": {
        if (((shop?.["settings"] ?? {}) as Row)["members_password"] !== true) return json({ code: "P0001", message: "password_disabled" }, 400);
        const pw = String(args["p_password"] ?? "");
        if (pw.length < 8) return json({ code: "P0001", message: "weak_password" }, 400);
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json({ ok: false, reason: "session" });
        // 0057: ログインしてから 15 分以内のセッションだけ。今のセッションの行を新しい世代に付け替える
        const ms = this.liveMemberSession(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], Date.now());
        if (!ms) return json({ ok: false, reason: "session" });
        if (Date.now() - this.sessionAuthAt(ms) > 15 * 60 * 1000) return json({ ok: false, reason: "reauth" });
        c["password_hash"] = `fake$${pw}`;
        c["legacy_password_hash"] = null;
        c["session_epoch"] = Number(c["session_epoch"] ?? 0) + 1;
        ms["session_epoch"] = c["session_epoch"];
        // 0090: ログインを確かめた時刻は変えない（Worker がセッションを作り直すときに引き継ぐ）
        return json({ ok: true, epoch: c["session_epoch"], email: c["email"] ?? null, mail_from: this.mailFrom(shopId), authenticated_at: new Date(this.sessionAuthAt(ms)).toISOString() });
      }
      // 0166: メールアドレスの変更。判定の正は DB（test/db/member-email-change.test.ts）。ここは Worker の流れを試すための写し
      case "member_email_change_start": {
        if (!enabled) return json({ code: "P0001", message: "members_disabled" }, 400);
        const from = this.mailFrom(shopId);
        if (!from) return json({ code: "P0001", message: "mail_not_configured" }, 400);
        const ms = this.liveMemberSession(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], now);
        if (!ms) return json({ ok: false, reason: "session" });
        if (now - this.sessionAuthAt(ms) > 15 * 60_000) return json({ ok: false, reason: "reauth" });
        const email = String(args["p_new_email"] ?? "").trim().toLowerCase();
        if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ code: "P0001", message: "invalid_email" }, 400);
        const c = findCustomer(args["p_customer_id"], args["p_epoch"])!;
        if (String(c["email"] ?? "").toLowerCase() === email) return json({ ok: false, reason: "same" });
        const mine = this.memberEmailChanges.filter((r) => r["shop_id"] === shopId && r["customer_id"] === c["id"]);
        const within = (rows: Row[], msec: number) => rows.filter((r) => now - Number(r["created_at"]) < msec).length;
        const ip = args["p_ip_hash"] ?? null;
        const limited = within(mine, 15 * 60_000) >= 3 || within(mine, 86400_000) >= 10
          || (ip !== null && within(this.memberEmailChanges.filter((r) => r["shop_id"] === shopId && r["ip_hash"] === ip), 3600_000) >= 30);
        const taken = this.tables.customers.some((x) => x["shop_id"] === shopId && x["id"] !== c["id"] && String(x["email"] ?? "").toLowerCase() === email);
        if (limited) return json({ ok: true, send: false, mail_from: from });
        {
          const limitHit = this.planLimitHit("mail_per_day"); // 0053 と同じ 1 日のメールの上限
          if (limitHit) return limitHit;
        }
        // 使われているアドレスでも同じ後始末（前のコードを無効にし、誰にも合わないコードの行を作って数える）
        for (const r of mine) if (!r["consumed_at"]) r["consumed_at"] = now;
        const codeHash = taken ? `unmatchable:${crypto.randomUUID()}` : args["p_code_hash"];
        this.memberEmailChanges.push({ id: crypto.randomUUID(), shop_id: shopId, customer_id: c["id"], new_email: email, code_hash: codeHash, ip_hash: ip, session_id: args["p_session_id"], epoch: args["p_epoch"], attempts: 0, created_at: now, expires_at: now + 900_000, consumed_at: null });
        return json({ ok: true, send: !taken, mail_from: from });
      }
      case "member_email_change_verify": {
        if (!enabled) return json({ ok: false, reason: "session" });
        const ms = this.liveMemberSession(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], now);
        if (!ms) return json({ ok: false, reason: "session" });
        if (now - this.sessionAuthAt(ms) > 15 * 60_000) return json({ ok: false, reason: "reauth" });
        const row = this.memberEmailChanges
          .filter((r) => r["shop_id"] === shopId && r["customer_id"] === args["p_customer_id"] && !r["consumed_at"] && r["session_id"] === args["p_session_id"] && r["epoch"] === args["p_epoch"])
          .sort((a, b) => Number(b["created_at"]) - Number(a["created_at"]))[0];
        if (!row || Number(row["expires_at"]) <= now || Number(row["attempts"]) >= 5) return json({ ok: false, reason: "expired" });
        if (args["p_code_hash"] !== row["code_hash"]) {
          row["attempts"] = Number(row["attempts"]) + 1;
          if (Number(row["attempts"]) >= 5) row["consumed_at"] = now;
          return json({ ok: false, reason: Number(row["attempts"]) >= 5 ? "expired" : "invalid" });
        }
        row["consumed_at"] = now;
        const email = String(row["new_email"]);
        if (this.tables.customers.some((x) => x["shop_id"] === shopId && x["id"] !== args["p_customer_id"] && String(x["email"] ?? "").toLowerCase() === email)) return json({ ok: false, reason: "unavailable" });
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json({ ok: false, reason: "session" });
        const old = (c["email"] as string | null) ?? null;
        c["email"] = email;
        c["session_epoch"] = Number(c["session_epoch"] ?? 0) + 1;
        ms["session_epoch"] = c["session_epoch"];
        for (const ch of this.memberChallenges) if (ch["shop_id"] === shopId && (ch["email"] === email || ch["email"] === (old ?? "").toLowerCase()) && !ch["consumed_at"]) ch["consumed_at"] = now;
        return json({ ok: true, old_email: old, new_email: email, epoch: c["session_epoch"], mail_from: this.mailFrom(shopId), authenticated_at: new Date(this.sessionAuthAt(ms)).toISOString() });
      }
      case "import_member_passwords": {
        const out = { imported: 0, created: 0, skipped_format: 0, skipped_has_password: 0, skipped_invalid_email: 0 };
        for (const r of (args["p_rows"] as Row[]) ?? []) {
          const email = String(r["email"] ?? "").trim().toLowerCase();
          const hash = String(r["hash"] ?? "");
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { out.skipped_invalid_email++; continue; }
          if (!/^(\$wp)?\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$/.test(hash)) { out.skipped_format++; continue; }
          let c = this.tables.customers.find((x) => x["shop_id"] === shopId && String(x["email"] ?? "").toLowerCase() === email);
          if (!c) {
            c = { id: crypto.randomUUID(), shop_id: shopId, email, name: null, default_address: null, session_epoch: 0, created_at: new Date().toISOString() };
            this.tables.customers.push(c);
            out.created++;
          }
          if (c["password_hash"]) { out.skipped_has_password++; continue; }
          c["legacy_password_hash"] = hash;
          out.imported++;
        }
        return json(out);
      }
      case "member_oauth_login": {
        const settings = (shop?.["settings"] ?? {}) as Row;
        const provider = String(args["p_provider"]);
        if (!enabled || ((settings["modules"] ?? {}) as Row)[`${provider}_login`] !== true) return json({ ok: false, reason: "disabled" });
        const sub = String(args["p_subject"]);
        const email = args["p_email"] ? String(args["p_email"]).toLowerCase() : null;
        const verified = args["p_email_verified"] === true;
        let ident = this.memberIdentities.find((i) => i["shop_id"] === shopId && i["provider"] === provider && i["subject"] === sub);
        let created = false;
        let linked = false;
        let cid: unknown;
        if (args["p_link_customer_id"]) {
          if (!findCustomer(args["p_link_customer_id"], args["p_link_epoch"])) return json({ ok: false, reason: "session" });
          // 0057: 連携はログインしてから 15 分以内のセッションだけ
          const ms = this.liveMemberSession(shopId, args["p_link_customer_id"], args["p_link_epoch"], args["p_link_session_id"], Date.now());
          if (!ms) return json({ ok: false, reason: "session" });
          if (Date.now() - this.sessionAuthAt(ms) > 15 * 60 * 1000) return json({ ok: false, reason: "reauth" });
          if (ident && ident["customer_id"] !== args["p_link_customer_id"]) return json({ ok: false, reason: "already_linked" });
          if (!ident) {
            if (this.memberIdentities.some((i) => i["shop_id"] === shopId && i["customer_id"] === args["p_link_customer_id"] && i["provider"] === provider)) return json({ ok: false, reason: "other_linked" });
            this.memberIdentities.push({ shop_id: shopId, provider, subject: sub, customer_id: args["p_link_customer_id"] });
            linked = true;
          }
          cid = args["p_link_customer_id"];
        } else if (ident) {
          cid = ident["customer_id"];
        } else {
          const byEmail = email && verified ? this.tables.customers.find((x) => x["shop_id"] === shopId && String(x["email"] ?? "").toLowerCase() === email) : undefined;
          if (byEmail) cid = byEmail["id"];
          else {
            const row = { id: crypto.randomUUID(), shop_id: shopId, email: email && verified ? email : null, name: null, default_address: null, session_epoch: 0, created_at: new Date().toISOString() };
            this.tables.customers.push(row);
            cid = row.id;
            created = true;
          }
          ident = { shop_id: shopId, provider, subject: sub, customer_id: cid };
          this.memberIdentities.push(ident);
          linked = true;
        }
        const c = this.tables.customers.find((x) => x["shop_id"] === shopId && x["id"] === cid)!;
        return json({ ok: true, customer_id: c["id"], session_epoch: Number(c["session_epoch"] ?? 0), email: c["email"] ?? null, created, linked, mail_from: args["p_link_customer_id"] && linked ? this.mailFrom(shopId) : null });
      }
      case "member_unlink_identity": {
        const guard = this.reauthGuard(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], now);
        if (guard) return guard;
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c) return json(false);
        if (!c["email"]) return json({ code: "P0001", message: "last_login_method" }, 400);
        const i = this.memberIdentities.findIndex((x) => x["shop_id"] === shopId && x["customer_id"] === c["id"] && x["provider"] === args["p_provider"]);
        if (i < 0) return json(false);
        this.memberIdentities.splice(i, 1);
        return json(true);
      }
      case "shop_oauth_client": {
        const row = this.oauthClients.find((x) => x["shop_id"] === shopId && x["provider"] === args["p_provider"]);
        return json(row ? { client_id: row["client_id"], secret_box: row["secret_box"] } : null);
      }
      case "member_handoff_create": {
        if (!findCustomer(args["p_customer_id"], args["p_epoch"])) return json({ code: "P0001", message: "member_session_invalid" }, 400);
        const id = crypto.randomUUID();
        this.memberHandoffs.push({ id, shop_id: shopId, customer_id: args["p_customer_id"], epoch: args["p_epoch"], token_hash: args["p_token_hash"], expires_at: now + 120_000, consumed_at: null });
        return json(id);
      }
      case "member_handoff_redeem": {
        const hd = this.memberHandoffs.find((x) => x["id"] === args["p_id"] && x["shop_id"] === shopId);
        if (!hd || hd["token_hash"] !== args["p_token_hash"] || hd["consumed_at"] || Number(hd["expires_at"]) < now) return json({ ok: false, reason: "expired" });
        hd["consumed_at"] = now;
        const c = findCustomer(hd["customer_id"], hd["epoch"]);
        if (!c) return json({ ok: false, reason: "expired" });
        return json({ ok: true, customer_id: c["id"], session_epoch: Number(c["session_epoch"] ?? 0), email: c["email"] ?? null });
      }
      case "member_login_cleanup":
        return json(0);
      case "shop_audiences_render": {
        const shop = this.tables.shops.find((x) => x["id"] === shopId);
        const mods = ((shop?.["settings"] as Record<string, unknown> | undefined)?.["modules"] ?? {}) as Record<string, unknown>;
        if (mods["audiences"] !== true) return json([]);
        // 0171: 条件ごとの送料無料の金額を添える（決まりが無い・表示用の条件なら付けない）
        const rules = audienceFreeRules((((shop?.["settings"] as Row | undefined) ?? {})["shipping"] as Row | undefined)?.["free_over_by_audience"]);
        return json(
          this.tables.audiences
            .filter((a) => a["shop_id"] === shopId)
            .map((a) => {
              const overs = rules.filter((r) => r.audience_id === String(a["id"]).toLowerCase()).map((r) => r.free_over_jpy);
              const over = overs.length > 0 && !audienceDisplayOnly(a["condition"]) ? Math.min(...overs) : null;
              return { id: a["id"], name: a["name"], condition: a["condition"], ...(over !== null ? { free_over_jpy: over } : {}) };
            }),
        );
      }
      case "member_session_start": {
        if (!findCustomer(args["p_customer_id"], args["p_epoch"])) return json(null);
        const id = crypto.randomUUID();
        // 0090: ログインを確かめた時刻を引き継げる（今より未来にはしない）。渡されなければ created_at と同じ扱い（sessionAuthAt）
        const authAt = typeof args["p_authenticated_at"] === "string" ? Math.min(Date.parse(args["p_authenticated_at"]), now) : null;
        this.memberSessions.push({ id, shop_id: shopId, customer_id: args["p_customer_id"], session_epoch: args["p_epoch"], kind: args["p_kind"], label: args["p_label"] ?? null, refresh_gen: 0, rotated_at: null, created_at: new Date(now).toISOString(), last_seen_at: new Date(now).toISOString(), expires_at: now + Number(args["p_ttl_seconds"]) * 1000, revoked_at: null, ...(authAt !== null && Number.isFinite(authAt) ? { authenticated_at: new Date(authAt).toISOString() } : {}) });
        return json(id);
      }
      case "member_session_check":
      case "member_session_check_attrs":
      case "member_session_refresh": {
        const ms = this.liveMemberSession(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], now);
        if (fn === "member_session_check") {
          if (ms) ms["last_seen_at"] = new Date(now).toISOString();
          return json(Boolean(ms));
        }
        // 0097: 会員の条件で使っている独自項目の値（本物は banto_member_audience_attrs）
        const attrsNow = () => this.memberAudienceAttrs(String(shopId), String(args["p_customer_id"]));
        if (fn === "member_session_check_attrs") {
          if (!ms) return json({ ok: false });
          ms["last_seen_at"] = new Date(now).toISOString();
          return json({ ok: true, attrs: attrsNow() });
        }
        if (!ms || ms["kind"] !== "api") return json({ ok: false, reason: "invalid" });
        const gen = Number(args["p_gen"]);
        const cur = Number(ms["refresh_gen"]);
        if (gen === cur) {
          ms["refresh_gen"] = cur + 1;
          ms["rotated_at"] = now;
          return json({ ok: true, gen: cur + 1, expires_at: new Date(Number(ms["expires_at"])).toISOString(), attrs: attrsNow() });
        }
        if (gen === cur - 1 && now - Number(ms["rotated_at"]) < 30_000) return json({ ok: true, gen: cur, expires_at: new Date(Number(ms["expires_at"])).toISOString(), attrs: attrsNow() });
        ms["revoked_at"] = now;
        ms["revoked_reason"] = "reuse";
        return json({ ok: false, reason: "reuse" });
      }
      case "member_session_revoke": {
        if (!findCustomer(args["p_customer_id"], args["p_epoch"])) return json(false);
        const ms = this.memberSessions.find((x) => x["id"] === args["p_session_id"] && x["shop_id"] === shopId && x["customer_id"] === args["p_customer_id"] && !x["revoked_at"]);
        if (!ms) return json(false);
        ms["revoked_at"] = now;
        ms["revoked_reason"] = args["p_reason"];
        return json(true);
      }
      case "member_sessions_list": {
        if (!findCustomer(args["p_customer_id"], args["p_epoch"])) return json(null);
        return json(this.memberSessions
          .filter((x) => x["shop_id"] === shopId && x["customer_id"] === args["p_customer_id"] && x["session_epoch"] === args["p_epoch"] && !x["revoked_at"] && Number(x["expires_at"]) > now)
          .map((x) => ({ id: x["id"], kind: x["kind"], label: x["label"], created_at: x["created_at"], last_seen_at: x["last_seen_at"] })));
      }
      case "member_session_cleanup":
      case "member_passkey_cleanup":
        return json(0);
      // 0070: ヘッドレスのパスキーの追加の券（15 分以内の api のセッションだけ・2 分・1 回限り）
      case "member_passkey_ticket_create": {
        const settings = (shop?.["settings"] ?? {}) as Row;
        if (!shop?.["domain"] || !enabled || ((settings["modules"] ?? {}) as Row)["passkey"] !== true) return json({ ok: false, reason: "disabled" });
        if (!args["p_session_id"] || !this.liveMemberSession(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], now)) return json({ ok: false, reason: "session" });
        const ms = this.memberSessions.find((x) => x["id"] === args["p_session_id"])!;
        if (ms["kind"] !== "api") return json({ ok: false, reason: "session" });
        if (now - this.sessionAuthAt(ms) > 15 * 60_000) return json({ ok: false, reason: "reauth" });
        const id = crypto.randomUUID();
        this.passkeyTickets.push({ id, shop_id: shopId, customer_id: args["p_customer_id"], epoch: args["p_epoch"], session_id: args["p_session_id"], token_hash: args["p_token_hash"], expires_at: now + 120_000, used_at: null });
        return json({ ok: true, id });
      }
      case "member_passkey_ticket_take": {
        const tk = this.passkeyTickets.find((x) => x["id"] === args["p_ticket_id"] && x["shop_id"] === shopId);
        if (!tk || tk["token_hash"] !== args["p_token_hash"] || tk["used_at"] || Number(tk["expires_at"]) < now) return json({ ok: false });
        tk["used_at"] = now;
        if (!this.liveMemberSession(shopId, tk["customer_id"], tk["epoch"], tk["session_id"], now)) return json({ ok: false });
        const c = this.tables.customers.find((x) => x["id"] === tk["customer_id"]);
        return json({ ok: true, customer_id: tk["customer_id"], session_epoch: tk["epoch"], email: c?.["email"] ?? null });
      }
      case "member_passkey_begin": {
        const settings = (shop?.["settings"] ?? {}) as Row;
        const domain = shop?.["domain"] ? String(shop["domain"]) : null;
        if (!domain || !enabled || ((settings["modules"] ?? {}) as Row)["passkey"] !== true) return json({ ok: false, reason: "disabled" });
        const id = crypto.randomUUID();
        const row: Row = { id, shop_id: shopId, purpose: args["p_purpose"], challenge_hash: args["p_challenge_hash"], customer_id: args["p_customer_id"] ?? null, session_id: args["p_session_id"] ?? null, expires_at: now + 300_000, consumed_at: null };
        if (args["p_purpose"] === "login") {
          this.passkeyChallenges.push(row);
          return json({ ok: true, challenge_id: id, rp_id: domain });
        }
        const c = findCustomer(args["p_customer_id"], args["p_epoch"]);
        if (!c || !this.liveMemberSession(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], now)) return json({ ok: false, reason: "session" });
        const ms = this.memberSessions.find((x) => x["id"] === args["p_session_id"])!;
        if (ms["kind"] !== "web" || now - this.sessionAuthAt(ms) > 15 * 60_000) return json({ ok: false, reason: "reauth" });
        const mine = this.memberPasskeys.filter((k) => k["shop_id"] === shopId && k["customer_id"] === c["id"]);
        if (mine.length >= 10) return json({ ok: false, reason: "too_many" });
        this.passkeyChallenges.push(row);
        return json({ ok: true, challenge_id: id, rp_id: domain, user: { email: c["email"] ?? null, name: c["name"] ?? null }, exclude: mine.filter((k) => k["rp_id"] === domain).map((k) => k["credential_id"]) });
      }
      case "member_passkey_register":
      case "member_passkey_login": {
        const domain = shop?.["domain"] ? String(shop["domain"]) : null;
        if (!domain || !enabled || ((((shop?.["settings"] ?? {}) as Row)["modules"] ?? {}) as Row)["passkey"] !== true) return json({ ok: false, reason: "disabled" });
        const purpose = fn === "member_passkey_login" ? "login" : "register";
        const ch = this.passkeyChallenges.find((x) => x["id"] === args["p_challenge_id"] && x["shop_id"] === shopId && x["purpose"] === purpose);
        const okCh = ch && !ch["consumed_at"] && Number(ch["expires_at"]) > now && ch["challenge_hash"] === args["p_challenge_hash"];
        if (ch && okCh) ch["consumed_at"] = now;
        if (fn === "member_passkey_login") {
          if (!okCh) return json({ ok: false, reason: "expired" });
          const pk = this.memberPasskeys.find((k) => k["id"] === args["p_passkey_id"] && k["shop_id"] === shopId && k["rp_id"] === domain);
          if (!pk) return json({ ok: false, reason: "invalid" });
          const n = Number(args["p_sign_count"] ?? 0);
          if ((n > 0 || Number(pk["sign_count"]) > 0) && n <= Number(pk["sign_count"])) return json({ ok: false, reason: "counter" });
          Object.assign(pk, { sign_count: n, last_used_at: new Date(now).toISOString() });
          const c = this.tables.customers.find((x) => x["id"] === pk["customer_id"] && x["shop_id"] === shopId)!;
          return json({ ok: true, customer_id: c["id"], session_epoch: Number(c["session_epoch"] ?? 0), email: c["email"] ?? null });
        }
        if (args["p_rp_id"] !== domain) return json({ ok: false, reason: "disabled" });
        if (!okCh || ch["customer_id"] !== args["p_customer_id"] || ch["session_id"] !== args["p_session_id"]) return json({ ok: false, reason: "expired" });
        if (!this.liveMemberSession(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], now)) return json({ ok: false, reason: "session" });
        if (this.memberPasskeys.filter((k) => k["shop_id"] === shopId && k["customer_id"] === args["p_customer_id"]).length >= 10) return json({ ok: false, reason: "too_many" });
        if (this.memberPasskeys.some((k) => k["shop_id"] === shopId && k["credential_id"] === args["p_credential_id"])) return json({ ok: false, reason: "duplicate" });
        const id = crypto.randomUUID();
        this.memberPasskeys.push({ id, shop_id: shopId, customer_id: args["p_customer_id"], credential_id: args["p_credential_id"], public_key: args["p_public_key"], alg: args["p_alg"], rp_id: args["p_rp_id"], sign_count: args["p_sign_count"], backed_up: args["p_backed_up"], label: args["p_label"] ?? null, created_at: new Date(now).toISOString(), last_used_at: null });
        const c = this.tables.customers.find((x) => x["id"] === args["p_customer_id"] && x["shop_id"] === shopId)!;
        const ep = this.tables.hook_endpoints.find((e) => e["shop_id"] === shopId && e["enabled"] !== false && e["url"] === "https://banto.invalid/plugins/email_resend");
        return json({ ok: true, id, email: c["email"] ?? null, mail_from: String(((ep?.["settings"] ?? {}) as Row)["from"] ?? "") || null });
      }
      case "member_passkey_lookup": {
        const domain = shop?.["domain"] ? String(shop["domain"]) : null;
        const pk = this.memberPasskeys.find((k) => k["shop_id"] === shopId && k["credential_id"] === args["p_credential_id"] && k["rp_id"] === domain);
        return json(pk ? { id: pk["id"], customer_id: pk["customer_id"], public_key: pk["public_key"], alg: pk["alg"] } : null);
      }
      case "member_passkeys_list": {
        if (!findCustomer(args["p_customer_id"], args["p_epoch"])) return json(null);
        return json(this.memberPasskeys
          .filter((k) => k["shop_id"] === shopId && k["customer_id"] === args["p_customer_id"])
          .map((k) => ({ id: k["id"], label: k["label"], created_at: k["created_at"], last_used_at: k["last_used_at"], backed_up: k["backed_up"], usable: k["rp_id"] === shop?.["domain"] })));
      }
      case "member_passkey_delete": {
        const guard = this.reauthGuard(shopId, args["p_customer_id"], args["p_epoch"], args["p_session_id"], now);
        if (guard) return guard;
        if (!findCustomer(args["p_customer_id"], args["p_epoch"])) return json(false);
        const i = this.memberPasskeys.findIndex((k) => k["id"] === args["p_id"] && k["shop_id"] === shopId && k["customer_id"] === args["p_customer_id"]);
        if (i < 0) return json(false);
        this.memberPasskeys.splice(i, 1);
        return json(true);
      }
      case "import_members": {
        let created = 0;
        let updated = 0;
        let skipped = 0;
        for (const r of (args["p_rows"] as Row[]) ?? []) {
          const email = String(r["email"] ?? "").trim().toLowerCase();
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
            skipped++;
            continue;
          }
          const cur = this.tables.customers.find((x) => x["shop_id"] === shopId && String(x["email"] ?? "").toLowerCase() === email);
          if (cur) {
            cur["name"] ??= r["name"] ?? null;
            cur["default_address"] ??= r["default_address"] ?? null;
            updated++;
          } else {
            this.tables.customers.push({ id: crypto.randomUUID(), shop_id: shopId, email, name: r["name"] ?? null, default_address: r["default_address"] ?? null, session_epoch: 0, created_at: new Date().toISOString() });
            created++;
          }
        }
        return json({ created, updated, skipped });
      }
    }
    return json({ code: "PGRST202", message: `Could not find the function ${fn}` }, 404);
  }

  private serviceRpc(fn: string, args: Record<string, unknown>): Response {
    // Cron が新しい関数を呼ぶ前に確かめる（src/jobs/index.ts）
    if (fn === "banto_setup_state") return this.rpc(fn, args, null);
    // 0148: 公開日を過ぎた非公開の商品を公開する
    if (fn === "publish_scheduled_products") {
      let n = 0;
      for (const p of this.tables.products) {
        if (p["published"] !== true && typeof p["publish_at"] === "string" && Date.parse(p["publish_at"]) <= Date.parse(this.now())) {
          p["published"] = true;
          p["publish_at"] = null;
          n++;
        }
      }
      return json(n);
    }
    // 0098: 会員の読み取りの経路（中身は rpc() の product_member_*）
    if (fn.startsWith("product_member_") || fn === "page_member_get" || fn === "article_member_get" || fn === "articles_member_page" || fn === "articles_member_multi") return this.rpc(fn, args, null);
    if (fn === "theme_preview_settings") {
      const v = this.tables.theme_versions.find((x) => x["id"] === args["p_version_id"] && x["shop_id"] === args["p_shop_id"]);
      return json(v ? (v["settings"] ?? {}) : null);
    }
    if (fn === "site_settings_set" && args["p_key"] === "plan_limits") {
      // 0052: service_role は plan_limits を書ける（値の検査の本物は test/db/plan-limits.test.ts）
      this.siteSettings = { ...this.siteSettings, plan_limits: args["p_value"] };
      return json(this.siteSettings);
    }
    if (fn === "image_import_claim") {
      const plan = this.siteSettings["workers_plan"] === "paid" ? 150 : 12;
      // 0160: その回に進められる数（p_limit）
      const batch = typeof args["p_limit"] === "number" ? Math.min(plan, Math.max(0, args["p_limit"])) : plan;
      const on = (shopId: string) => ((this.tables.shops.find((x) => x["id"] === shopId)?.["settings"] as Row | undefined)?.["modules"] as Row | undefined)?.["woo_import"] === true;
      const picked = this.imageJobs.filter((j) => j.status === "pending" && on(j.shop_id)).slice(0, batch);
      for (const j of picked) Object.assign(j, { status: "running", attempts: j.attempts + 1 });
      return json(picked.map((j) => ({ id: j.id, shop_id: j.shop_id, product_id: j.product_id, url: j.url })));
    }
    if (fn === "image_import_finish") {
      const r = { done: 0, retry: 0, failed: 0 };
      for (const x of (args["p_results"] as Row[]) ?? []) {
        const j = this.imageJobs.find((y) => y.id === x["id"] && y.status === "running");
        if (!j) continue;
        if (typeof x["storage_key"] === "string") {
          if (!this.tables.product_images.some((i) => i["storage_key"] === x["storage_key"]))
            this.tables.product_images.push({ id: `img-${++this.seq}`, shop_id: j.shop_id, product_id: j.product_id, storage_key: x["storage_key"], thumb_key: null, width: null, height: null, sort_order: this.tables.product_images.filter((i) => i["product_id"] === j.product_id).length, created_at: this.now(), options: this.imageHints.find((h) => h.product_id === j.product_id && String(x["storage_key"]).includes(h.tag))?.options ?? {} });
          Object.assign(j, { status: "done", last_error: null });
          r.done++;
        } else {
          const err = String(x["error"]);
          const retry = j.attempts < 3 && (err === "fetch_failed" || err === "storage" || /^http_(5|429)/.test(err));
          Object.assign(j, { status: retry ? "pending" : "failed", last_error: err });
          if (retry) r.retry++;
          else r.failed++;
        }
      }
      return json(r);
    }
    if (fn === "admin_login_check") {
      const since = Date.now() - 15 * 60_000;
      const fails = this.adminLoginAttempts.filter((a) => !a.success && a.at > since);
      const byEmail = fails.filter((a) => a.email_hash === args["p_email_hash"]).length;
      const byIp = args["p_ip_hash"] ? fails.filter((a) => a.ip_hash === args["p_ip_hash"]).length : 0;
      return json({ allowed: byEmail < 5 && byIp < 20, retry_after_seconds: 900 });
    }
    if (fn === "admin_login_record") {
      if (args["p_success"] === true) for (let i = this.adminLoginAttempts.length - 1; i >= 0; i--) if (this.adminLoginAttempts[i]!.email_hash === args["p_email_hash"] && !this.adminLoginAttempts[i]!.success) this.adminLoginAttempts.splice(i, 1);
      this.adminLoginAttempts.push({ email_hash: String(args["p_email_hash"]), ip_hash: (args["p_ip_hash"] as string | null) ?? null, success: args["p_success"] === true, at: Date.now() });
      return new Response(null, { status: 204 });
    }
    if (fn === "org_invitation_peek") {
      const i = this.orgInvitations.find((x) => x["token_hash"] === args["p_token_hash"]);
      if (!i) return json(null);
      const o = this.organizations.find((x) => x["id"] === i["org_id"]);
      return json({ email: i["email"], org_name: o?.["name"], role: i["role"], valid: i["accepted_at"] == null && String(i["expires_at"]) > this.now(), user_exists: [...this.users.values()].some((u) => u.email === i["email"]) });
    }
    if (fn.startsWith("api_")) return this.apiRpc(fn, args);
    // 0088: つなぐの引き換え（service_role）
    if (fn === "app_connect_ticket" || fn === "app_connect_exchange") {
      const c = this.tables.app_connections.find((x) => x["ticket_hash"] === args["p_ticket_hash"] && String(x["ticket_expires_at"]) > this.now());
      if (fn === "app_connect_ticket") return json(c ? { shop_id: c["shop_id"], endpoint_id: c["endpoint_id"] } : null);
      if (!c) return json({ code: "P0001", message: "invalid_ticket" }, 400);
      const ep = this.tables.hook_endpoints.find((e) => e["id"] === c["endpoint_id"])!;
      const shop = this.tables.shops.find((x) => x["id"] === c["shop_id"])!;
      const old = this.tables.api_tokens.find((x) => x["id"] === c["token_id"]);
      if (old && old["revoked_at"] == null) old["revoked_at"] = this.now();
      const tokenId = `tok-${this.tables.api_tokens.length + 1}`;
      this.tables.api_tokens.push({ id: tokenId, shop_id: c["shop_id"], owner_id: c["created_by"], name: `連携: ${String(ep["name"])}`, token_hash: args["p_token_hash"], prefix: args["p_token_prefix"], scopes: c["scopes"], endpoint_id: c["endpoint_id"], expires_at: null, revoked_at: null, last_used_at: null, created_at: this.now() });
      Object.assign(c, { ticket_hash: null, ticket_expires_at: null, secret_box: args["p_secret_box"], token_id: tokenId, connected_at: this.now() });
      return json({ shop_id: c["shop_id"], shop_slug: shop["slug"], shop_name: shop["name"], endpoint_id: c["endpoint_id"], app: ep["app_handle"] ?? null, scopes: c["scopes"], token_id: tokenId });
    }
    if (fn === "event_relay_targets") {
      // 0107: 本物（重なり・許しの守り・監査ログ）は test/db/event-relay.test.ts
      const out = this.tables.hook_endpoints
        .filter((e) => e["shop_id"] === args["p_shop_id"] && e["enabled"] !== false && !String(e["url"]).startsWith("https://banto.invalid/"))
        .map((e) => ({ e, grant: FakeSupabase.relayEffective((e["manifest"] as Row | null)?.["storefront_events"] as Row | undefined, e["storefront_events"] as Row | undefined) }))
        .filter((x) => x.grant)
        .map((x) => ({ endpoint_id: x.e["id"], url: x.e["url"], secret_box: this.tables.app_connections.find((c) => c["endpoint_id"] === x.e["id"])?.["secret_box"] ?? null, grant: x.grant }));
      return json(out);
    }
    if (fn === "app_connection_secret_box") return json(this.tables.app_connections.find((x) => x["endpoint_id"] === args["p_endpoint_id"])?.["secret_box"] ?? null);
    if (fn === "legal_links_record") return this.legalLinksRecord(args["p_shop_id"], (args["p_results"] ?? {}) as Record<string, { url?: string; ok?: boolean }>, null, true);
    if (fn === "legal_links_due") return json(this.legalLinksDue(Number(args["p_limit"] ?? 1)));
    // 0096: マニフェストの取り直し（本物の SQL は test/db/hook-manifest-refresh.test.ts）
    if (fn === "hook_manifests_due") {
      const day = Date.now() - 86400_000;
      const due = this.tables.hook_endpoints
        .filter((e) => e["enabled"] !== false && !String(e["url"]).startsWith("https://banto.invalid/plugins/") && (!e["manifest_checked_at"] || Date.parse(String(e["manifest_checked_at"])) < day))
        .sort((a, b) => (a["manifest_checked_at"] ? 1 : 0) - (b["manifest_checked_at"] ? 1 : 0))
        .slice(0, Math.max(1, Math.min(Number(args["p_limit"] ?? 2), 10)));
      return json(due.map((e) => ({ id: e["id"], url: e["url"] })));
    }
    if (fn === "hook_manifest_record") {
      const e = this.tables.hook_endpoints.find((x) => x["id"] === args["p_endpoint_id"] && x["url"] === args["p_url"]);
      if (!e) return json(false);
      if (args["p_manifest"]) e["manifest"] = args["p_manifest"];
      e["manifest_checked_at"] = this.now();
      return json(true);
    }
    if (fn === "shop_payment_options") return json(this.paymentOptions(args["p_shop_id"]));
    if (fn === "shop_public_get") return json(this.shopPublicGet(args));
    if (fn === "shop_public_list") return json(this.tables.shops.filter((s) => s["published"] === true).map((s) => this.shopPublicJson(s)));
    if ((fn.startsWith("member_") && !fn.startsWith("member_tryon_") && fn !== "member_free_shipping_over" && fn !== "member_free_shipping") || fn === "import_members" || fn === "import_member_passwords" || fn === "shop_oauth_client" || fn === "shop_audiences_render") {
      return this.memberRpc(fn, args);
    }
    if (fn === "attach_reservation_customer") {
      const res = this.tables.reservations.find((r) => r["id"] === args["p_reservation_id"] && r["shop_id"] === args["p_shop_id"] && r["status"] === "pending");
      if (!res) return json({ code: "P0001", message: "reservation_not_found" }, 400);
      const { shipping_jpy, fee_jpy, payment_method, customer_id, customer_epoch, analytics, ...customer } = (args["p_customer"] ?? {}) as Row;
      // 0193: トリガーが GA4 の client_id を ga_client へ移す（形の違う値は捨てる）
      const ga = analytics as Record<string, unknown> | undefined;
      if (ga && /^[0-9]{1,20}\.[0-9]{1,20}$/.test(String(ga["client_id"] ?? ""))) res["ga_client"] = { client_id: ga["client_id"], ...(/^[0-9]{1,20}$/.test(String(ga["session_id"] ?? "")) ? { session_id: ga["session_id"] } : {}) };
      if (customer_id && !this.tables.customers.some((c) => c["shop_id"] === args["p_shop_id"] && c["id"] === customer_id && Number(c["session_epoch"] ?? 0) === Number(customer_epoch ?? -1))) {
        return json({ code: "P0001", message: "member_session_invalid" }, 400);
      }
      res["customer"] = customer;
      res["shipping_jpy"] = Number(shipping_jpy ?? 0);
      // 0157: 代引き手数料。0170: 選んだ支払い方法（KOMOJU の種類）、手数料はまだ確かめていない
      res["fee_jpy"] = Number(fee_jpy ?? 0);
      if (payment_method !== undefined && !/^[a-z_]{1,40}(:[a-z_]{1,40})?$/.test(String(payment_method))) return json({ code: "P0001", message: "invalid_payment_method" }, 400);
      res["payment_method"] = payment_method ?? null;
      res["fee_checked"] = false;
      res["customer_id"] = customer_id ?? null;
      return new Response(null, { status: 204 });
    }
    if (fn === "coupon_lookup") {
      const codes = ((args["p_codes"] as string[]) ?? []).map((c) => String(c).trim().toUpperCase()).slice(0, 5);
      const subject = args["p_subject"] ?? null;
      // 0049: ログイン中の会員の独自項目を各行に載せる（p_customer_id が無ければ null）
      const attrs = args["p_customer_id"] ? ((this.tables.customers.find((x) => x["shop_id"] === args["p_shop_id"] && x["id"] === args["p_customer_id"])?.["attributes"] as Row | undefined) ?? {}) : null;
      const campaignCodes = new Set(this.tables.coupon_campaigns.filter((c) => c["shop_id"] === args["p_shop_id"]).map((c) => String(c["code"])));
      const grants = this.tables.coupon_grants
        .filter((g) => g["shop_id"] === args["p_shop_id"] && codes.includes(String(g["code"])) && !campaignCodes.has(String(g["code"])))
        .flatMap((g) => {
          const c = this.tables.coupon_campaigns.find((x) => x["id"] === g["campaign_id"]);
          return c ? [{ id: c["id"], name: c["name"], code: g["code"], kind: c["kind"], value: c["value"] ?? 0, starts_at: c["starts_at"] ?? null, ends_at: c["ends_at"] ?? null, usage_limit: null, per_customer_limit: null,
            combinable: c["combinable"] === true, audience: c["audience"] ?? "public", conditions: c["conditions"] ?? {}, active: c["active"] !== false, used_by_subject: 0, available: true, customer_attributes: attrs,
            grant: { id: g["id"], status: g["status"], expires_at: g["expires_at"] ?? null, customer_id: g["customer_id"] ?? null } }] : [];
        });
      return json([...this.tables.coupon_campaigns
        .filter((c) => c["shop_id"] === args["p_shop_id"] && codes.includes(String(c["code"])))
        .map((c) => ({ id: c["id"], name: c["name"], code: c["code"], kind: c["kind"], value: c["value"] ?? 0, starts_at: c["starts_at"] ?? null, ends_at: c["ends_at"] ?? null,
          usage_limit: c["usage_limit"] ?? null, per_customer_limit: c["per_customer_limit"] ?? null, combinable: c["combinable"] === true, audience: c["audience"] ?? "public",
          conditions: c["conditions"] ?? {}, active: c["active"] !== false,
          used_by_subject: subject && c["per_customer_limit"] ? this.couponUses(c["id"], subject) : 0,
          available: c["usage_limit"] == null || this.couponUses(c["id"]) < Number(c["usage_limit"]), customer_attributes: attrs })), ...grants]);
    }
    if (fn === "apply_reservation_discounts") {
      const res = this.tables.reservations.find((r) => r["id"] === args["p_reservation_id"] && r["shop_id"] === args["p_shop_id"] && r["status"] === "pending");
      if (!res) return json({ code: "P0001", message: "reservation_not_found" }, 400);
      const subject = String(args["p_subject"] ?? "");
      if (!/^(c|e):[0-9a-f-]{32,64}$/.test(subject)) return json({ code: "P0001", message: "invalid_subject" }, 400);
      const d = (args["p_discounts"] ?? {}) as { total_jpy?: number; lines?: { sku_id: string; discount_jpy: number }[]; applied?: Row[] };
      const items = res["items"] as Row[];
      const subtotal = items.reduce((n, it) => n + Number(it["qty"]) * Number(it["unit_price_jpy"]), 0);
      if (Number(d.total_jpy ?? 0) < 0 || Number(d.total_jpy ?? 0) > subtotal + Number(res["shipping_jpy"] ?? 0)) return json({ code: "P0001", message: "invalid_discount" }, 400);
      const now = Date.now();
      for (const a of d.applied ?? []) {
        const c = this.tables.coupon_campaigns.find((x) => x["id"] === a["campaign_id"] && x["shop_id"] === args["p_shop_id"]);
        if (!c || c["active"] === false || (c["starts_at"] && Date.parse(String(c["starts_at"])) > now) || (c["ends_at"] && Date.parse(String(c["ends_at"])) < now)) return json({ code: "P0001", message: "coupon_unavailable" }, 400);
        if (c["audience"] === "members" && !subject.startsWith("c:")) return json({ code: "P0001", message: "coupon_unavailable" }, 400);
        if (a["grant_id"]) {
          const g = this.tables.coupon_grants.find((x) => x["id"] === a["grant_id"] && x["shop_id"] === args["p_shop_id"] && x["campaign_id"] === c["id"]);
          if (!g || g["status"] !== "available" || (g["expires_at"] && Date.parse(String(g["expires_at"])) < now) || (g["customer_id"] && subject !== `c:${g["customer_id"]}`)) return json({ code: "P0001", message: "coupon_unavailable" }, 400);
          continue;
        }
        if (c["per_customer_limit"] && this.couponUses(c["id"], subject) >= Number(c["per_customer_limit"])) return json({ code: "P0001", message: "coupon_limit_reached" }, 400);
        if (c["usage_limit"] != null && this.couponUses(c["id"]) >= Number(c["usage_limit"])) return json({ code: "P0001", message: "coupon_exhausted" }, 400);
      }
      for (const a of d.applied ?? []) {
        this.tables.coupon_redemptions.push({ id: `red-${++this.seq}`, shop_id: args["p_shop_id"], campaign_id: a["campaign_id"], reservation_id: res["id"], order_id: null, subject, amount_jpy: a["amount_jpy"] ?? 0, status: "held", grant_id: a["grant_id"] ?? null, created_at: this.now() });
        if (a["grant_id"]) Object.assign(this.tables.coupon_grants.find((x) => x["id"] === a["grant_id"])!, { status: "held", reservation_id: res["id"] });
      }
      res["discount_jpy"] = Number(d.total_jpy ?? 0);
      res["discounts"] = d.applied ?? [];
      res["items"] = items.map((it) => ({ ...it, discount_jpy: Math.min(Number(it["qty"]) * Number(it["unit_price_jpy"]), Number(d.lines?.find((l) => l.sku_id === it["sku_id"])?.discount_jpy ?? 0)) }));
      return json({ discount_jpy: res["discount_jpy"] });
    }
    if (fn === "order_lookup") {
      // 0067: 外れた照会を IP・注文ごとに数える（合った照会は数えない）
      const shopId = args["p_shop_id"];
      const since = Date.now() - 3600_000;
      const recent = this.orderLookupFailures.filter((f) => f.shop_id === shopId && f.at > since);
      const v = String(((this.tables.shops.find((x) => x["id"] === shopId)?.["settings"] as Row | undefined)?.["order_lookup"] as Row | undefined)?.["per_ip_per_hour"] ?? "");
      const ip = typeof args["p_ip_hash"] === "string" ? args["p_ip_hash"] : null;
      // 0089: アドレスの HMAC ごと・ショップ全体でも数える（Worker は当たっている DB にだけ p_email_hash を渡す）
      const emailHash = typeof args["p_email_hash"] === "string" && /^[0-9a-f]{64}$/.test(args["p_email_hash"]) ? args["p_email_hash"] : null;
      if (emailHash && !this.appliedMigrations.includes("0089_security_hardening_3")) return json({ code: "PGRST202", message: "Could not find the function public.order_lookup(p_email, p_email_hash, p_ip_hash, p_number, p_shop_id)" }, 404);
      if (ip && recent.filter((f) => f.ip === ip).length >= (/^[0-9]{1,4}$/.test(v) ? Number(v) : 20)) return json({ code: "P0001", message: "too_many_requests" }, 400);
      if (emailHash && recent.filter((f) => f.email === emailHash).length >= 20) return json({ code: "P0001", message: "too_many_requests" }, 400);
      if (recent.length >= 200) return json({ code: "P0001", message: "too_many_requests" }, 400);
      if (recent.filter((f) => f.number === Number(args["p_number"])).length >= 50) return json({ code: "P0001", message: "too_many_requests" }, 400);
      const o = this.tables.orders.find((x) => x["shop_id"] === shopId && x["number"] === Number(args["p_number"]) && String(x["customer_email"] ?? "").toLowerCase() === String(args["p_email"]).trim().toLowerCase() && this.shopPublished(x["shop_id"]));
      if (!o) {
        this.orderLookupFailures.push({ shop_id: shopId, number: Number(args["p_number"]), ip, email: emailHash, at: Date.now() });
        return json(null);
      }
      return json(this.orderJson(o));
    }
    if (fn === "order_payment_info") {
      const o = this.tables.orders.find((x) => x["id"] === args["p_order_id"] && x["shop_id"] === args["p_shop_id"]);
      return json(o ? { order_id: o["id"], status: o["status"], payment_provider: o["payment_provider"] ?? null, payment_ref: o["payment_ref"] ?? null, total_jpy: o["total_jpy"], payment_status: o["payment_status"] ?? "paid" } : null);
    }
    if (fn === "cancel_order") return this.cancelOrder(args["p_order_id"], args["p_shop_id"], args["p_refunded"] === true, args["p_reason"] ?? null);
    if (fn === "order_contact") {
      const o = this.tables.orders.find((x) => x["id"] === args["p_order_id"] && x["shop_id"] === args["p_shop_id"]);
      if (!o) return json({ code: "P0001", message: "not_found" }, 400);
      const sh = this.tables.shops.find((x) => x["id"] === o["shop_id"])!;
      return json({ order_id: o["id"], number: o["number"], status: o["status"], created_at: o["created_at"], total_jpy: o["total_jpy"], shipping_jpy: o["shipping_jpy"] ?? 0, fee_jpy: o["fee_jpy"] ?? 0, payment_status: o["payment_status"] ?? "paid", discount_jpy: o["discount_jpy"] ?? 0, discounts: o["discounts"] ?? [], payment_provider: o["payment_provider"] ?? null,
        customer_email: o["customer_email"] ?? null, customer_name: o["customer_name"] ?? null, shipping_address: o["shipping_address"] ?? null,
        tracking: o["tracking_number"] ? { carrier: o["tracking_carrier"], number: o["tracking_number"] } : null,
        member: o["customer_id"] != null,
        shop: { name: sh["name"], slug: sh["slug"], contact_email: (sh["settings"] as Row | undefined)?.["contact_email"] ?? null, return_policy: sh["return_policy"] ?? null, tax: {},
          order_page_url: ((sh["settings"] as Row | undefined)?.["headless"] as Row | undefined)?.["order_page_url"] ?? null, return_origins: ((sh["settings"] as Row | undefined)?.["headless"] as Row | undefined)?.["return_origins"] ?? null },
        items: this.orderItemsJson(o["id"]) });
    }
    const inv = (skuId: unknown) => this.tables.inventory.find((i) => i["sku_id"] === skuId);
    const fail = (message: string, status = 400) => json({ code: "P0001", message }, status);

    if (fn === "apply_reservation_member_prices") {
      const r = this.tables.reservations.find((x) => x["id"] === args["p_reservation_id"] && x["shop_id"] === args["p_shop_id"] && x["status"] === "pending");
      if (!r) return fail("reservation_not_found");
      if (!r["customer_id"]) return json(r["items"]);
      const aud = this.memberAudienceIdsFor(String(r["shop_id"]), String(r["customer_id"]));
      r["items"] = (r["items"] as Row[]).map((it) => ({ ...it, unit_price_jpy: this.memberUnitPrice(it["sku_id"], aud).price }));
      return json(r["items"]);
    }
    if (fn === "reserve_stock") {
      const items = args["p_items"] as { sku_id: string; qty: number }[];
      if (!Array.isArray(items) || items.length === 0) return fail("empty_items");
      const shopId = args["p_shop_id"];
      // 全件検証してから減算（失敗時は何も変えない = ロールバック相当）
      const customerId = (args["p_customer_id"] as string | null | undefined) ?? null;
      // 0165: 注文は会員だけのショップは、会員でない予約を断る
      const shopRow = this.tables.shops.find((x) => x["id"] === shopId);
      const st = (shopRow?.["settings"] ?? {}) as Row;
      if (!customerId && st["members_enabled"] === true && st["checkout_members_only"] === true && this.appliedMigrations.includes("0165_checkout_members_only")) return json({ code: "42501", message: "member_required" }, 403);
      const aud = customerId ? this.memberAudienceIdsFor(String(shopId), customerId) : [];
      for (const it of items) {
        const sku = this.tables.skus.find((k) => k["id"] === it.sku_id && k["shop_id"] === shopId);
        if (!sku || !this.productPublished(sku["product_id"])) return fail("sku_not_available");
        // 0129: 会員限定の商品は条件に合う会員だけ
        const prod = this.tables.products.find((p) => p["id"] === sku["product_id"]);
        // 0129 から: 会員限定の商品は予約でも確かめる（それまでの DB は見ない。買えるかは Worker の priceCart だけ）
        if (prod?.["audience_id"] && !aud.includes(String(prod["audience_id"]))) return fail("sku_not_available");
        if (!Number.isInteger(it.qty) || it.qty <= 0) return fail("invalid_item");
        if ((inv(it.sku_id)!["available"] as number) < it.qty) return fail("insufficient_stock");
      }
      // 0029: quote は 1 回限り、同じ人・同じ IP の未確定の予約に上限
      const quoteId = (args["p_quote_id"] as string | null | undefined) ?? null;
      const subject = (args["p_subject_hash"] as string | null | undefined) ?? null;
      const ipHash = (args["p_ip_hash"] as string | null | undefined) ?? null;
      const live = this.tables.reservations.filter((r) => r["shop_id"] === shopId);
      if (quoteId && live.some((r) => r["quote_id"] === quoteId && ["pending", "confirmed"].includes(String(r["status"])))) return fail("quote_already_used");
      const limit = (section: string, key: string, dflt: number) => {
        const v = String(((this.tables.shops.find((x) => x["id"] === shopId)?.["settings"] as Row | undefined)?.[section] as Row | undefined)?.[key] ?? "");
        return /^[0-9]{1,4}$/.test(v) ? Number(v) : dflt;
      };
      if (subject && live.filter((r) => r["subject_hash"] === subject && r["status"] === "pending").length >= limit("checkout", "max_pending_per_customer", 3)) return fail("too_many_reservations");
      if (ipHash && live.filter((r) => r["ip_hash"] === ipHash && r["status"] === "pending").length >= limit("checkout", "max_pending_per_ip", 20)) return fail("too_many_reservations");
      const snapshot = items.map((it) => ({ sku_id: it.sku_id, qty: it.qty, unit_price_jpy: this.tables.skus.find((k) => k["id"] === it.sku_id)!["price_jpy"] }));
      for (const it of items) (inv(it.sku_id)!["available"] as number) && (inv(it.sku_id)!["available"] = (inv(it.sku_id)!["available"] as number) - it.qty);
      const id = `res-${++this.seq}`;
      this.tables.reservations.push({ id, shop_id: shopId, status: "pending", items: snapshot, expires_at: new Date(Date.now() + Number(args["p_ttl_seconds"] ?? 900) * 1000).toISOString(), created_at: this.now(), quote_id: quoteId, subject_hash: subject, ip_hash: ipHash });
      return json(id);
    }
    if (fn === "ga4_order_facts") {
      // 0193（本物は test/db/ga4-mp.test.ts）
      const o = this.tables.orders.find((x) => x["id"] === args["p_order_id"] && x["shop_id"] === args["p_shop_id"]);
      if (!o) return json(null);
      const shop = this.tables.shops.find((x) => x["id"] === args["p_shop_id"])!;
      const st = (shop["settings"] ?? {}) as Record<string, Record<string, unknown> | undefined>;
      const items = this.tables.order_items.filter((i) => i["order_id"] === o["id"]).map((i) => {
        const k = this.tables.skus.find((x) => x["id"] === i["sku_id"]);
        const pr = k ? this.tables.products.find((x) => x["id"] === k["product_id"]) : undefined;
        const cat = pr?.["category_id"] ? this.tables.categories.find((x) => x["id"] === pr["category_id"]) : undefined;
        return { sku: k?.["code"] ?? "", name: i["item_name"] ?? pr?.["name"] ?? "", variant: i["item_variant"] ?? k?.["name"] ?? null, brand: pr?.["brand"] ?? null, category: cat?.["name"] ?? null, price: i["unit_price_jpy"], qty: i["qty"], discount_jpy: i["discount_jpy"] ?? 0, tax_rate: i["tax_rate"] ?? null };
      });
      const discounts = Array.isArray(o["discounts"]) ? (o["discounts"] as Record<string, unknown>[]) : [];
      const res = this.tables.reservations.find((r) => r["id"] === o["reservation_id"]);
      return json({ number: o["number"], status: o["status"], created_at: o["created_at"], total_jpy: o["total_jpy"], shipping_jpy: o["shipping_jpy"] ?? 0, fee_jpy: o["fee_jpy"] ?? 0, discount_jpy: o["discount_jpy"] ?? 0,
        coupons: discounts.map((d) => d["code"]).filter((c) => typeof c === "string" && c), shipping_tax_rate: o["shipping_tax_rate"] ?? null, tax_rounding: o["tax_rounding"] ?? null,
        measurement_id: st["analytics"]?.["ga4_id"] ?? null, mp_since: st["analytics"]?.["mp_since"] ?? null, enabled: st["modules"]?.["ga4"] === true && st["analytics"]?.["mp"] === true, ga: res?.["ga_client"] ?? null, items });
    }
    if (fn === "checkout_status") {
      // 0035: quote の識別子で最新の予約を引き、注文があれば confirmed
      const rs = this.tables.reservations.filter((r) => r["shop_id"] === args["p_shop_id"] && r["quote_id"] === args["p_quote_id"]);
      const r = rs[rs.length - 1];
      if (!r) return json({ status: "not_found", order: null, expires_at: null });
      const o = this.tables.orders.find((x) => x["reservation_id"] === r["id"]);
      if (o) {
        // 0192: 明細と金額の内訳（GA4 の purchase）
        const items = this.tables.order_items.filter((i) => i["order_id"] === o["id"]).map((i) => {
          const k = this.tables.skus.find((x) => x["id"] === i["sku_id"]);
          const pr = k ? this.tables.products.find((x) => x["id"] === k["product_id"]) : undefined;
          const cat = pr?.["category_id"] ? this.tables.categories.find((x) => x["id"] === pr["category_id"]) : undefined;
          return { sku: k?.["code"] ?? "", name: i["item_name"] ?? pr?.["name"] ?? "", variant: i["item_variant"] ?? k?.["name"] ?? null, brand: pr?.["brand"] ?? null, category: cat?.["name"] ?? null, price: i["unit_price_jpy"], qty: i["qty"], discount_jpy: i["discount_jpy"] ?? 0, tax_rate: i["tax_rate"] ?? null };
        });
        const discounts = Array.isArray(o["discounts"]) ? (o["discounts"] as Record<string, unknown>[]) : [];
        return json({ status: "confirmed", expires_at: r["expires_at"] ?? null, order: { number: o["number"], status: o["status"], total_jpy: o["total_jpy"], payment_provider: o["payment_provider"] ?? null, created_at: o["created_at"],
          shipping_jpy: o["shipping_jpy"] ?? 0, fee_jpy: o["fee_jpy"] ?? 0, discount_jpy: o["discount_jpy"] ?? 0, coupons: discounts.map((d) => d["code"]).filter((c) => typeof c === "string" && c),
          shipping_tax_rate: o["shipping_tax_rate"] ?? null, tax_rounding: o["tax_rounding"] ?? null, items } });
      }
      return json({ status: r["status"], order: null, expires_at: r["expires_at"] ?? null, resumable: r["status"] === "pending" && Boolean(r["payment_session"]) && Date.parse(String(r["expires_at"])) > Date.now() });
    }
    // 0181: お支払いのお願い（本物は test/db/payment-reminder.test.ts）
    if (fn === "enqueue_payment_reminders") {
      let n = 0;
      for (const r of this.tables.reservations) {
        const shop = this.tables.shops.find((x) => x["id"] === r["shop_id"]);
        if (r["status"] !== "pending" || !r["payment_session"] || r["reminded_at"] || (shop?.["settings"] as Record<string, unknown> | undefined)?.["payment_reminder"] !== true) continue;
        if (Date.parse(String(r["created_at"])) > Date.now() - 24 * 3600_000 || Date.parse(String(r["expires_at"])) <= Date.now() + 3600_000) continue;
        if (this.tables.orders.some((o) => o["reservation_id"] === r["id"])) continue;
        r["reminded_at"] = this.now();
        this.enqueue(String(r["shop_id"]), "checkout.payment_pending", { reservation_id: r["id"], shop_id: r["shop_id"], expires_at: r["expires_at"], ...(r["customer_id"] ? { customer_id: r["customer_id"] } : {}) });
        n++;
      }
      return json(n);
    }
    if (fn === "reservation_reminder_contact" || fn === "reservation_line_recipient") {
      const r = this.tables.reservations.find((x) => x["id"] === args["p_reservation_id"] && x["shop_id"] === args["p_shop_id"]);
      const live = r && r["status"] === "pending" && r["payment_session"] && Date.parse(String(r["expires_at"])) > Date.now() && !this.tables.orders.some((o) => o["reservation_id"] === r["id"]);
      if (!r || !live) return json(null);
      const shop = this.tables.shops.find((x) => x["id"] === r["shop_id"])!;
      if (fn === "reservation_line_recipient") {
        const ident = this.memberIdentities.find((i) => i["shop_id"] === r["shop_id"] && i["customer_id"] === r["customer_id"] && i["provider"] === "line");
        if (!r["customer_id"] || !ident) return json(null);
        return json({ line_user_id: ident["subject"], reservation_id: r["id"], expires_at: r["expires_at"], total_jpy: this.reservationTotal(r), shop: { name: shop["name"], slug: shop["slug"], domain: shop["domain"] ?? null } });
      }
      const cust = (r["customer"] ?? {}) as Record<string, unknown>;
      if (!cust["customer_email"]) return json(null);
      return json({
        reservation_id: r["id"],
        expires_at: r["expires_at"],
        total_jpy: this.reservationTotal(r),
        customer_email: cust["customer_email"],
        customer_name: cust["customer_name"] ?? null,
        items: (r["items"] as { qty: number; unit_price_jpy: number }[]).map((i) => ({ name: "Tシャツ / M", qty: i.qty, unit_price_jpy: i.unit_price_jpy })),
        shop: { name: shop["name"], slug: shop["slug"], domain: shop["domain"] ?? null, contact_email: (shop["settings"] as Record<string, unknown> | undefined)?.["contact_email"] ?? null },
      });
    }
    // 0180: お支払いに戻る（本物は test/db/payment-resume.test.ts）
    // 0189: Stripe Connect の決済ページとそれを作ったアカウント
    if (fn === "reservation_set_stripe_session") {
      const r = this.tables.reservations.find((x) => x["id"] === args["p_reservation_id"] && x["shop_id"] === args["p_shop_id"] && x["status"] === "pending");
      if (!r || r["stripe_account"] || r["stripe_session"]) return json(false);
      r["stripe_account"] = args["p_account"];
      r["stripe_session"] = args["p_session"];
      return json(true);
    }
    if (fn === "reservation_stripe_session") {
      const r = this.tables.reservations.find((x) => x["id"] === args["p_reservation_id"] && x["shop_id"] === args["p_shop_id"]);
      return json(r?.["stripe_account"] && r?.["stripe_session"] ? { account: r["stripe_account"], session: r["stripe_session"] } : null);
    }
    if (fn === "reservation_set_payment_session") {
      const r = this.tables.reservations.find((x) => x["id"] === args["p_reservation_id"] && x["shop_id"] === args["p_shop_id"] && x["status"] === "pending");
      const cur = (r?.["payment_session"] as { id?: string } | undefined)?.id ?? null;
      if (!r || cur !== (args["p_expected"] ?? null)) return json(false);
      r["payment_session"] = args["p_session"];
      return json(true);
    }
    if (fn === "reservation_payment_get") {
      let r: Record<string, unknown> | undefined;
      if (args["p_quote_id"]) {
        const rs = this.tables.reservations.filter((x) => x["shop_id"] === args["p_shop_id"] && x["quote_id"] === args["p_quote_id"]);
        r = rs[rs.length - 1];
      } else if (args["p_reservation_id"] && args["p_customer_id"]) {
        const cust = this.tables.customers.find((x) => x["id"] === args["p_customer_id"] && x["shop_id"] === args["p_shop_id"] && Number(x["session_epoch"] ?? 0) === Number(args["p_epoch"]));
        r = cust ? this.tables.reservations.find((x) => x["id"] === args["p_reservation_id"] && x["shop_id"] === args["p_shop_id"] && x["customer_id"] === cust["id"]) : undefined;
      } else if (args["p_reservation_id"]) {
        // 0181: お支払いのお願いの券（Worker が署名を確かめた予約 id）
        r = this.tables.reservations.find((x) => x["id"] === args["p_reservation_id"] && x["shop_id"] === args["p_shop_id"]);
      }
      if (!r) return json(null);
      const confirmed = this.tables.orders.some((o) => o["reservation_id"] === r!["id"]);
      return json({ reservation_id: r["id"], status: confirmed ? "confirmed" : r["status"] === "refunded" ? "released" : r["status"], expires_at: r["expires_at"], quote_id: r["quote_id"] ?? null, payment_session: r["payment_session"] ?? null, payment_method: r["payment_method"] ?? null, total_jpy: this.reservationTotal(r) });
    }
    if (fn === "release_reservation" || fn === "release_reservation_abandoned") {
      const res = this.tables.reservations.find((r) => r["id"] === args["p_reservation_id"] && r["shop_id"] === args["p_shop_id"]);
      if (!res || res["status"] !== "pending") return json(false);
      for (const it of res["items"] as { sku_id: string; qty: number }[]) inv(it.sku_id)!["available"] = (inv(it.sku_id)!["available"] as number) + it.qty;
      this.releaseCoupons(res["id"]);
      res["status"] = "released";
      res["customer"] = null;
      // 0105: 決済ページの期限切れ。会員の予約ならカゴ落ちを積む（本物は test/db/ma-ports.test.ts）
      if (fn === "release_reservation_abandoned" && res["customer_id"]) this.enqueue(String(res["shop_id"]), "checkout.abandoned", { reservation_id: res["id"], shop_id: res["shop_id"], customer_id: res["customer_id"], reason: "expired" });
      return json(true);
    }
    if (fn === "release_expired_reservations") {
      let n = 0;
      for (const res of this.tables.reservations) {
        if (res["status"] === "pending" && new Date(res["expires_at"] as string).getTime() < Date.now()) {
          for (const it of res["items"] as { sku_id: string; qty: number }[]) inv(it.sku_id)!["available"] = (inv(it.sku_id)!["available"] as number) + it.qty;
          this.releaseCoupons(res["id"]);
          res["status"] = "released";
          n++;
        }
      }
      return json(n);
    }
    // 0171: 会員の条件ごとの送料無料（member_free_shipping_over と同じ: セッションが生きている・モジュールが ON・会員の最新の独自項目・表示用の条件は除く・低い金額）
    // 0183: member_free_shipping は当てはまる決まりの一覧（金額とセール商品を含まない印）
    if (fn === "member_free_shipping_over" || fn === "member_free_shipping") {
      const list = fn === "member_free_shipping";
      this.memberFreeShippingCalls = (this.memberFreeShippingCalls ?? 0) + 1;
      if (this.memberFreeShippingFail) return json({ code: "XX000", message: "boom" }, 500);
      if (!this.liveMemberSession(args["p_shop_id"], args["p_customer_id"], args["p_epoch"], args["p_session_id"], Date.now())) return json(list ? [] : null);
      const shop = this.tables.shops.find((x) => x["id"] === args["p_shop_id"]);
      const settings = (shop?.["settings"] as Row | undefined) ?? {};
      if (((settings["modules"] as Row | undefined)?.["audiences"]) !== true) return json(list ? [] : null);
      const rules = audienceFreeRules((settings["shipping"] as Row | undefined)?.["free_over_by_audience"]);
      const cust = this.tables.customers.find((x) => x["shop_id"] === args["p_shop_id"] && x["id"] === args["p_customer_id"]);
      if (!cust) return json(list ? [] : null);
      const attrs = (cust["attributes"] as Record<string, unknown> | undefined) ?? {};
      let min: number | null = null;
      const hits: { free_over_jpy: number; exclude_sale: boolean }[] = [];
      for (const r of rules) {
        const a = this.tables.audiences.find((x) => x["shop_id"] === args["p_shop_id"] && String(x["id"]).toLowerCase() === r.audience_id);
        if (!a || audienceDisplayOnly(a["condition"]) || !audienceOk(a["condition"], { member: true, attrs })) continue;
        min = min === null ? r.free_over_jpy : Math.min(min, r.free_over_jpy);
        hits.push({ free_over_jpy: r.free_over_jpy, exclude_sale: r.exclude_sale });
      }
      return json(list ? hits : min);
    }
    // 0170: 予約の手数料をショップの決まりで確かめる（値引きの後）
    if (fn === "reservation_payment_fee_check") {
      const res = this.tables.reservations.find((r) => r["id"] === args["p_reservation_id"] && r["shop_id"] === args["p_shop_id"] && r["status"] === "pending");
      if (!res) return json({ code: "P0001", message: "reservation_not_found" }, 400);
      const method = String(res["payment_method"] ?? "");
      if (!/^komoju:[a-z_]{1,40}$/.test(method)) return json({ code: "P0001", message: "amount_mismatch" }, 400);
      const items = res["items"] as { qty: number; unit_price_jpy: number }[];
      const base = Math.max(0, items.reduce((n, it) => n + it.qty * it.unit_price_jpy, 0) + Number(res["shipping_jpy"] ?? 0) - Number(res["discount_jpy"] ?? 0));
      const settings = (this.tables.shops.find((x) => x["id"] === res["shop_id"])?.["settings"] ?? {}) as Row;
      // 0195: 0 円の注文は手数料も 0
      const want = base === 0 ? 0 : komojuFee(settings, method.slice(7), base);
      if (want === null || want !== Number(res["fee_jpy"] ?? 0)) return json({ code: "P0001", message: "amount_mismatch" }, 400);
      res["fee_checked"] = true;
      return json(want);
    }
    if (fn === "confirm_reservation") {
      const res = this.tables.reservations.find((r) => r["id"] === args["p_reservation_id"] && r["shop_id"] === args["p_shop_id"]);
      if (!res) return fail("reservation_not_found");
      const existing = this.tables.orders.find((o) => o["reservation_id"] === res["id"]);
      if (existing) return json(existing["id"]);
      // 0128: 返金すると決めた予約は二度と確定しない（detail にどのイベントで決めたか）
      if (res["status"] === "refunded") return json({ code: "P0001", message: "reservation_refunded", details: String(res["refund_event"] ?? "") }, 400);
      const items = res["items"] as { sku_id: string; qty: number; unit_price_jpy: number }[];
      const order = (args["p_order"] ?? {}) as Record<string, unknown>;
      const cust = (res["customer"] ?? {}) as Record<string, unknown>;
      const shipping = Number(res["shipping_jpy"] ?? 0);
      const discount = Number(res["discount_jpy"] ?? 0);
      // 0029 / 0090: 支払額は整数で必須、通貨は jpy で必須。Banto の計算と違えば確定しない（在庫も動かさない）。free は 0 円だけ
      const base = Math.max(0, items.reduce((n, it) => n + it.qty * it.unit_price_jpy, 0) + shipping - discount);
      // 0157: 代金引換は手数料をショップの決まりで引き直し、受付（未入金）で確定する。受け取る額は 0
      const fee = Number(res["fee_jpy"] ?? 0);
      const cod = order["payment_provider"] === "cod";
      // 0170: 手数料つきは KOMOJU の種類を選んで確かめた予約だけ。KOMOJU が知らせた種類が違えば確定しない
      const method = String(res["payment_method"] ?? "");
      if (fee !== 0 && !cod && (order["payment_provider"] !== "komoju" || !/^komoju:[a-z_]{1,40}$/.test(method) || res["fee_checked"] !== true)) return fail("amount_mismatch");
      // 種類を選んだ予約は手数料が 0 でも確かめてから（0170）
      if (!cod && /^komoju:[a-z_]{1,40}$/.test(method) && res["fee_checked"] !== true) return fail("amount_mismatch");
      if (order["payment_provider"] === "komoju" && /^komoju:/.test(method) && typeof order["payment_type"] === "string" && order["payment_type"] !== "" && order["payment_type"] !== method.slice(7)) return fail("amount_mismatch");
      const expected = base + fee;
      if (cod) {
        const settings = (this.tables.shops.find((x) => x["id"] === res["shop_id"])?.["settings"] ?? {}) as Row;
        if ((settings["modules"] as Row | undefined)?.["cod"] !== true) return fail("cod_unavailable");
        const want = codFee(settings, base);
        if (want === null) return fail("cod_unavailable");
        if (want !== fee) return fail("amount_mismatch");
        if (expected <= 0 || expected > readCodSettings(settings).max_total_jpy) return fail("cod_unavailable");
        if (readCodSettings(settings).members_only && !res["customer_id"]) return fail("cod_unavailable");
        if (String(order["amount_paid_jpy"] ?? "") !== "0") return fail("amount_mismatch");
      } else if (!/^-?[0-9]{1,9}$/.test(String(order["amount_paid_jpy"] ?? "")) || Number(order["amount_paid_jpy"]) !== expected) return fail("amount_mismatch");
      if (!/^jpy$/i.test(String(order["currency"] ?? "").trim())) return fail("amount_mismatch");
      if (order["payment_provider"] === "free" && expected !== 0) return fail("amount_mismatch");
      if (res["status"] === "released") {
        // 0090: 解放の後に同じ quote で出し直した予約が生きていれば、こちらは古い（Worker が返金する）
        if (res["quote_id"] && this.tables.reservations.some((r) => r["shop_id"] === res["shop_id"] && r["quote_id"] === res["quote_id"] && r["id"] !== res["id"] && ["pending", "confirmed"].includes(String(r["status"])))) return fail("quote_superseded");
        for (const it of items) if ((inv(it.sku_id)!["available"] as number) < it.qty) return fail("insufficient_stock_after_release");
        // 0090: クーポンの先着枠が残っていなければ確定しない
        for (const r of this.tables.coupon_redemptions) {
          if (r["reservation_id"] !== res["id"] || r["status"] !== "released") continue;
          const camp = this.tables.coupon_campaigns.find((k) => k["id"] === r["campaign_id"]);
          if (camp?.["usage_limit"] != null && this.couponUses(camp["id"]) >= Number(camp["usage_limit"])) return fail("coupon_exhausted_after_release");
        }
        for (const it of items) inv(it.sku_id)!["available"] = (inv(it.sku_id)!["available"] as number) - it.qty;
      }
      const id = `order-${++this.seq}`;
      const shopRow = this.tables.shops.find((x) => x["id"] === res["shop_id"])!;
      shopRow["order_seq"] = Number(shopRow["order_seq"] ?? 1000) + 1;
      if (res["status"] === "released") for (const r of this.tables.coupon_redemptions) if (r["reservation_id"] === res["id"] && r["status"] === "released") r["status"] = "held";
      for (const r of this.tables.coupon_redemptions) if (r["reservation_id"] === res["id"] && r["status"] === "held") Object.assign(r, { status: "used", order_id: id });
      for (const g of this.tables.coupon_grants) if (g["reservation_id"] === res["id"] && g["status"] === "held") Object.assign(g, { status: "used", used_at: this.now() });
      // 0050: 予約の購入者情報の同意を注文に写し、会員なら customers にも写す（トリガーの再現）
      const consentAtCheckout = typeof cust["marketing_consent"] === "boolean" ? (cust["marketing_consent"] as boolean) : null;
      if (consentAtCheckout !== null && res["customer_id"]) {
        const member = this.tables.customers.find((x) => x["shop_id"] === res["shop_id"] && x["id"] === res["customer_id"]);
        if (member && member["marketing_consent"] !== consentAtCheckout) { member["marketing_consent"] = consentAtCheckout; member["marketing_consent_at"] = this.now(); member["marketing_consent_source"] = "checkout"; }
      }
      this.tables.orders.push({
        id, shop_id: res["shop_id"], reservation_id: res["id"], status: cod ? "pending" : "paid", payment_status: cod ? "unpaid" : "paid", paid_at: cod ? null : this.now(), fee_jpy: fee, number: shopRow["order_seq"], shipping_jpy: shipping, customer_id: res["customer_id"] ?? null, marketing_consent: consentAtCheckout,
        discount_jpy: discount, discounts: res["discounts"] ?? null, amount_paid_jpy: cod ? null : (order["amount_paid_jpy"] ?? null),
        total_jpy: expected,
        customer_email: cust["customer_email"] ?? order["customer_email"] ?? null, customer_name: cust["customer_name"] ?? order["customer_name"] ?? null,
        shipping_address: cust["shipping_address"] ?? order["shipping_address"] ?? null, payment_provider: order["payment_provider"] ?? null,
        // 0018 のトリガー: 予約の customer.delivery を写す
        delivery: cust["delivery"] && typeof cust["delivery"] === "object" ? cust["delivery"] : null,
        payment_ref: order["payment_ref"] ?? null, payment_account: typeof order["payment_account"] === "string" && order["payment_account"].trim() ? order["payment_account"].trim().slice(0, 200) : null,
        shipped_at: null, created_at: this.now(), updated_at: this.now(),
      });
      // 0159 のトリガー: 会員の注文のお届け先を既定の住所に写す（無ければいつも、あれば save_address のときだけ。予約したときの世代が今と同じ会員だけ）
      const shipTo = cust["shipping_address"];
      if (res["customer_id"] && shipTo && typeof shipTo === "object" && typeof cust["address_epoch"] === "number" && this.appliedMigrations.includes("0159_member_address_from_order")) {
        const member = this.tables.customers.find((x) => x["shop_id"] === res["shop_id"] && x["id"] === res["customer_id"] && Number(x["session_epoch"] ?? 0) === cust["address_epoch"]);
        const saved = member?.["default_address"];
        const addr = Object.fromEntries(Object.entries(shipTo as Row).filter(([k, v]) => ["name", "phone", "postal_code", "country", "state", "city", "line1", "line2"].includes(k) && (typeof v === "string" || v === null)));
        if (member && Object.keys(addr).length > 0 && (!saved || typeof saved !== "object" || Object.keys(saved as Row).length === 0 || cust["save_address"] === true)) {
          member["default_address"] = addr;
          if (!String(member["name"] ?? "").trim()) member["name"] = String(cust["customer_name"] ?? "").trim().slice(0, 200) || null;
        }
      }
      for (const it of items) {
        const row: Row = { id: `oi-${++this.seq}`, shop_id: res["shop_id"], order_id: id, sku_id: it.sku_id, qty: it.qty, unit_price_jpy: it.unit_price_jpy, discount_jpy: Number((it as Row)["discount_jpy"] ?? 0) };
        // 0017 のトリガー: 確定した時点の税率を残す
        row["tax_rate"] = this.taxRateOf(row);
        this.tables.order_items.push(row);
      }
      res["status"] = "confirmed";
      res["customer"] = null;
      const payload = { order_id: id, order_number: shopRow["order_seq"], shop_id: res["shop_id"], subtotal_jpy: items.reduce((n, it) => n + it.qty * it.unit_price_jpy, 0), shipping_jpy: shipping, fee_jpy: fee, total_jpy: expected, status: cod ? "pending" : "paid", payment_status: cod ? "unpaid" : "paid", payment_provider: order["payment_provider"] ?? null, customer_id: res["customer_id"] ?? null, items };
      this.enqueue(res["shop_id"] as string, "order.created", payload);
      if (!cod) this.enqueue(res["shop_id"] as string, "order.paid", payload);
      for (const it of items) {
        const available = inv(it.sku_id)!["available"] as number;
        if (available <= 3) this.enqueue(res["shop_id"] as string, "inventory.low", { shop_id: res["shop_id"], sku_id: it.sku_id, available, threshold: 3 });
      }
      return json(id);
    }
    if (fn === "enqueue_hook") return json(this.enqueue(args["p_shop_id"] as string, args["p_event"] as string, (args["p_payload"] ?? {}) as Row));
    if (fn === "release_hook_deliveries") {
      const ids = new Set((args["p_ids"] as string[]) ?? []);
      for (const d of this.tables.hook_deliveries) if (ids.has(d["id"] as string) && d["status"] === "pending") Object.assign(d, { attempts: Math.max(0, (d["attempts"] as number) - 1), next_attempt_at: this.now() });
      return new Response(null, { status: 204 });
    }
    if (fn === "cron_settings") {
      return json({ workers_plan: this.siteSettings["workers_plan"] === "paid" ? "paid" : "free" });
    }
    if (fn === "claim_hook_deliveries") {
      // 0160: 取り出したまま終わらなかった配信（回数が 5 に達した pending）は取り出さずに failed
      if (this.appliedMigrations.includes("0160_cron_resilience")) {
        for (const d of this.tables.hook_deliveries) {
          if (d["status"] === "pending" && (d["attempts"] as number) >= 5 && new Date(d["next_attempt_at"] as string).getTime() <= Date.now()) {
            Object.assign(d, { status: "failed", last_error: `interrupted: the cron run ended before this delivery finished (${d["attempts"]} attempts)` });
          }
        }
      }
      const out: Row[] = [];
      for (const d of this.tables.hook_deliveries) {
        if (d["status"] !== "pending" || new Date(d["next_attempt_at"] as string).getTime() > Date.now()) continue;
        const e = this.tables.hook_endpoints.find((x) => x["id"] === d["endpoint_id"]);
        if (!e || e["enabled"] !== true) continue;
        d["attempts"] = (d["attempts"] as number) + 1;
        d["next_attempt_at"] = new Date(Date.now() + 600_000).toISOString();
        out.push({ id: d["id"], shop_id: d["shop_id"], endpoint_id: d["endpoint_id"], event: d["event"], payload: d["payload"], attempts: d["attempts"], url: e["url"], settings: e["settings"] ?? {}, created_at: d["created_at"], secret_box: this.tables.app_connections.find((x) => x["endpoint_id"] === d["endpoint_id"])?.["secret_box"] ?? null });
        if (out.length >= Number(args["p_limit"] ?? 50)) break;
      }
      return json(out);
    }
    if (fn === "finish_hook_delivery") {
      const d = this.tables.hook_deliveries.find((x) => x["id"] === args["p_id"]);
      if (d) {
        if (args["p_success"] === true) Object.assign(d, { status: "delivered", delivered_at: this.now(), last_status: args["p_status"], last_error: null });
        else if ((d["attempts"] as number) >= 5) Object.assign(d, { status: "failed", last_status: args["p_status"], last_error: args["p_error"] });
        else Object.assign(d, { next_attempt_at: new Date(Date.now() + 2 ** (d["attempts"] as number) * 60_000).toISOString(), last_status: args["p_status"], last_error: args["p_error"] });
      }
      return new Response(null, { status: 204 });
    }
    if (fn === "record_heartbeat") {
      this.heartbeats.set(String(args["p_name"]), Date.now());
      return new Response(null, { status: 204 });
    }
    if (fn === "restore_option_axes") {
      const shopId = args["p_shop_id"] as string;
      const d = args["p_data"] as { shop?: unknown; categories?: Row[]; products?: Row[] };
      if ("shop" in d) this.tables.shops.find((x) => x["id"] === shopId)!["option_axes"] = d.shop ?? null;
      let c = 0, p = 0, skip = 0;
      for (const x of d.categories ?? []) { const row = this.tables.categories.find((r) => r["shop_id"] === shopId && r["slug"] === x["slug"]); if (row) { row["option_axes"] = x["option_axes"]; c++; } }
      for (const x of d.products ?? []) {
        const row = this.tables.products.find((r) => r["shop_id"] === shopId && r["slug"] === x["slug"]);
        if (!row) continue;
        if (this.productAxesViolation(String(row["id"]), x["option_axes"] as Row[])) { skip++; continue; }
        Object.assign(row, { option_axes: x["option_axes"], option_axes_custom: x["option_axes_custom"] === true });
        p++;
      }
      return json({ option_axes_categories: c, option_axes_products: p, option_axes_skipped: skip });
    }
    if (fn === "restore_product_image_options") {
      let n = 0;
      for (const x of args["p_items"] as Row[]) {
        for (const i of this.tables.product_images.filter((r) => r["shop_id"] === args["p_shop_id"] && r["storage_key"] === x["storage_key"])) { i["options"] = x["options"]; n++; }
      }
      return json({ product_image_options: n });
    }
    if (fn === "restore_shop_data") return this.restoreShopData(String(args["p_shop_id"]), args["p_data"] as Record<string, Row[]>);
    if (fn === "tryon_request") return this.tryonRequest(args);
    if (fn === "member_tryon_extend") {
      // 0151 の再現（本物の休みの日の繰り越しは test/db/tryon-extend.test.ts）。休みの日は見ない
      if (!this.appliedMigrations.includes("0151_tryon_extend")) return json({ code: "PGRST202", message: "Could not find the function public.member_tryon_extend" }, 404);
      const cust = this.tables.customers.find((c) => c["shop_id"] === args["p_shop_id"] && c["id"] === args["p_customer_id"] && Number(c["session_epoch"] ?? 0) === Number(args["p_epoch"]));
      if (!cust) return json({ ok: false, reason: "session" });
      const r = this.tables.tryon_requests.find((x) => x["shop_id"] === args["p_shop_id"] && x["customer_id"] === args["p_customer_id"] && x["number"] === Number(args["p_number"]));
      if (!r) return json({ ok: false, reason: "not_found" });
      if (r["status"] !== "ready" || !r["hold_until"] || String(r["hold_until"]) < String(args["p_today"])) return json({ ok: false, reason: "not_extendable" });
      if (args["p_expected"] && args["p_expected"] !== r["hold_until"]) return json({ ok: false, reason: "changed", hold_until: r["hold_until"], extend_count: r["extend_count"] ?? 0 });
      const st = ((this.tables.shops.find((x) => x["id"] === args["p_shop_id"])?.["settings"] ?? {}) as Row)["store_tryon"] as Row | undefined;
      const max = Math.min(Number(st?.["extend_max"] ?? 0), 5);
      const days = Math.min(Math.max(Number(st?.["extend_days"] ?? 3), 1), 30);
      const count = Number(r["extend_count"] ?? 0);
      if (count >= max) return json({ ok: false, reason: "limit" });
      const prev = String(r["hold_until"]);
      r["hold_until"] = new Date(Date.parse(`${prev}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
      r["extend_count"] = count + 1;
      this.enqueue(String(r["shop_id"]), "tryon.updated", { request_id: r["id"], number: r["number"], shop_id: r["shop_id"], store_id: r["store_id"], status: "ready", hold_until: r["hold_until"], customer_id: r["customer_id"] ?? null, extended: true, previous_hold_until: prev, extend_count: count + 1 });
      return json({ ok: true, hold_until: r["hold_until"], extend_count: count + 1 });
    }
    if (fn === "member_tryon_requests" || fn === "member_tryon_cancel") {
      // 0026 の再現（世代の確認・取り消せる状態）
      const cust = this.tables.customers.find((c) => c["shop_id"] === args["p_shop_id"] && c["id"] === args["p_customer_id"] && Number(c["session_epoch"] ?? 0) === Number(args["p_epoch"]));
      if (fn === "member_tryon_requests") {
        if (!cust) return json(null);
        return json(
          this.tables.tryon_requests
            .filter((r) => r["shop_id"] === args["p_shop_id"] && r["customer_id"] === args["p_customer_id"])
            .reverse()
            .map((r) => ({
              number: r["number"], status: r["status"], store_id: r["store_id"], store_name: this.tables.stores.find((x) => x["id"] === r["store_id"])?.["name"] ?? "", visit_date: r["visit_date"] ?? null, hold_until: r["hold_until"] ?? null, created_at: r["created_at"],
              ...(this.appliedMigrations.includes("0151_tryon_extend") ? { extend_count: Number(r["extend_count"] ?? 0) } : {}),
              items: this.tables.tryon_items.filter((i) => i["request_id"] === r["id"]).map((i) => { const k = this.tables.skus.find((x) => x["id"] === i["sku_id"]); return { name: this.tables.products.find((p) => p["id"] === k?.["product_id"])?.["name"] ?? null, sku: k?.["name"] ?? k?.["code"] ?? null, qty: i["qty"] }; }),
            })),
        );
      }
      if (!cust) return json({ ok: false, reason: "session" });
      const r = this.tables.tryon_requests.find((x) => x["shop_id"] === args["p_shop_id"] && x["customer_id"] === args["p_customer_id"] && x["number"] === Number(args["p_number"]));
      if (!r) return json({ ok: false, reason: "not_found" });
      if (!["requested", "sent", "ready"].includes(String(r["status"]))) return json({ ok: false, reason: "not_cancellable" });
      r["status"] = "cancelled";
      this.enqueue(String(r["shop_id"]), "tryon.updated", { request_id: r["id"], number: r["number"], shop_id: r["shop_id"], store_id: r["store_id"], status: "cancelled", hold_until: r["hold_until"] ?? null, customer_id: r["customer_id"] ?? null });
      return json({ ok: true });
    }
    if (fn === "tryon_contact" || fn === "tryon_line_recipient") {
      const r = this.tables.tryon_requests.find((x) => x["id"] === args["p_request_id"] && x["shop_id"] === args["p_shop_id"]);
      if (!r) return json({ code: "P0001", message: "not_found" }, 400);
      const st = this.tables.stores.find((x) => x["id"] === r["store_id"])!;
      const sh = this.tables.shops.find((x) => x["id"] === r["shop_id"])!;
      if (fn === "tryon_line_recipient") {
        const ident = this.memberIdentities.find((i) => i["shop_id"] === r["shop_id"] && i["customer_id"] === r["customer_id"] && i["provider"] === "line");
        return json(ident ? { line_user_id: ident["subject"], number: r["number"], status: r["status"], hold_until: r["hold_until"] ?? null, store_name: st["name"], shop_name: sh["name"] } : null);
      }
      const items = this.tables.tryon_items.filter((x) => x["request_id"] === r["id"]).map((it) => {
        const sku = this.tables.skus.find((k) => k["id"] === it["sku_id"]);
        const product = this.tables.products.find((p) => p["id"] === sku?.["product_id"]);
        return { name: product?.["name"] ?? null, sku: sku?.["name"] ?? sku?.["code"] ?? null, qty: it["qty"], unit_price_jpy: it["unit_price_jpy"] };
      });
      const sf = ((sh["settings"] as Row | undefined)?.["storefront"] ?? {}) as Row;
      return json({ ...r, store: st, shop: { name: sh["name"], slug: sh["slug"], domain: sh["domain"] ?? null, contact_email: (sh["settings"] as Row | undefined)?.["contact_email"] ?? null, storefront: { mode: sf["mode"] ?? null, site_url: sf["site_url"] ?? null } }, items });
    }
    if (fn === "restore_tax" || fn === "restore_history") return json({});
    // 0047: 会員の外部の ID と独自項目を id で突き合わせて戻す
    if (fn === "restore_customer_master") {
      const rows = (((args["p_data"] ?? {}) as Row)["customers"] ?? []) as Row[];
      let n = 0;
      for (const r of rows) {
        const c = this.tables.customers.find((x) => x["shop_id"] === args["p_shop_id"] && x["id"] === r["id"]);
        if (!c || (!r["external_ref"] && !r["attributes"])) continue;
        c["external_ref"] = r["external_ref"] ?? null;
        c["attributes"] = r["attributes"] ?? {};
        n++;
      }
      return json({ customer_master: n });
    }
    if (fn === "line_test_recipient_member") {
      // 0178 の再現（本物は test/db/line-test-member.test.ts）: 会員の id で。LINE と結びついた会員だけ。監査ログに会員の id
      const shopId = String(args["p_shop_id"]);
      const ident = this.memberIdentities.find((i) => i["shop_id"] === shopId && i["customer_id"] === args["p_customer_id"] && i["provider"] === "line");
      if (!ident) return json(null);
      this.tables.audit_log.push({ id: ++this.seq, org_id: this.tables.shops.find((x) => x["id"] === shopId)?.["org_id"], shop_id: shopId, actor_kind: "user", actor_id: null, action: "line.test_recipient", target_type: "customer", target_id: String(args["p_customer_id"]), detail: {}, created_at: new Date().toISOString() });
      return json({ line_user_id: ident["subject"], customer_id: args["p_customer_id"] });
    }
    if (fn === "line_test_recipient") {
      // 0177 の再現（本物は test/db/line-test-member.test.ts）: LINE と結びついた会員だけ。監査ログに会員の id
      const shopId = String(args["p_shop_id"]);
      const email = String(args["p_email"] ?? "").trim().toLowerCase();
      const c = this.tables.customers.find((x) => x["shop_id"] === shopId && String(x["email"] ?? "").toLowerCase() === email);
      const ident = c ? this.memberIdentities.find((i) => i["shop_id"] === shopId && i["customer_id"] === c["id"] && i["provider"] === "line") : undefined;
      if (!c || !ident) return json(null);
      this.tables.audit_log.push({ id: ++this.seq, org_id: this.tables.shops.find((x) => x["id"] === shopId)?.["org_id"], shop_id: shopId, actor_kind: "user", actor_id: null, action: "line.test_recipient", target_type: "customer", target_id: String(c["id"]), detail: {}, created_at: new Date().toISOString() });
      return json({ line_user_id: ident["subject"], customer_id: c["id"] });
    }
    if (fn === "shop_secret") return json(this.tables.shop_secret_boxes.find((r) => r["shop_id"] === args["p_shop_id"] && r["purpose"] === args["p_purpose"])?.["secret_box"] ?? null); // 受け口だけ（中身は test/db/tax.test.ts・woo-history.test.ts）
    if (fn === "tryon_remind") {
      // 0152 の再現（本物は test/db/tryon-reminder.test.ts）: 時刻を過ぎたショップの、期限が明日の取り置きに 1 回だけ
      const tomorrow = new Date(Date.parse(`${String(args["p_today"])}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      let n = 0;
      for (const r of this.tables.tryon_requests) {
        const settings = (this.tables.shops.find((x) => x["id"] === r["shop_id"])?.["settings"] ?? {}) as Row;
        const st = settings["store_tryon"] as Row | undefined;
        const hour = st?.["reminder_hour"];
        const on = (settings["modules"] as Row | undefined)?.["store_tryon"] === true;
        const old = !r["ready_at"] || Date.parse(String(r["ready_at"])) <= Date.now() - 86_400_000;
        const h = Number(args["p_hour"]);
        if (!on || typeof hour !== "number" || h < hour || h > hour + 2 || !old || r["status"] !== "ready" || r["hold_until"] !== tomorrow || r["reminded_at"]) continue;
        r["reminded_at"] = this.now();
        this.enqueue(String(r["shop_id"]), "tryon.updated", { request_id: r["id"], number: r["number"], shop_id: r["shop_id"], store_id: r["store_id"], status: "ready", hold_until: r["hold_until"], customer_id: r["customer_id"] ?? null, reminder: true });
        n++;
      }
      return json(n);
    }
    if (fn === "tryon_expire") {
      // 0025 の再現: 取り置きの期限を過ぎたら期限切れ
      let n = 0;
      for (const r of this.tables.tryon_requests) {
        if (r["status"] === "ready" && r["hold_until"] && String(r["hold_until"]) < String(args["p_today"])) {
          r["status"] = "expired";
          n++;
        }
      }
      return json(n);
    }
    if (fn === "mask_tryon_requests") return json(0);
    if (fn === "mask_inquiries") return json(0);
    if (fn === "inquiry_attachment_trash_claim") {
      const keys = this.inquiryTrash.slice(0, Math.max(0, Number(args["p_limit"] ?? 50)));
      return json(keys);
    }
    if (fn === "inquiry_attachment_trash_done") {
      const done = new Set((args["p_keys"] as string[]) ?? []);
      this.inquiryTrash = this.inquiryTrash.filter((k) => !done.has(k));
      return json(done.size);
    }
    if (fn === "restore_commerce") {
      // 0022 の受け口だけ再現（中身は DB テスト test/db/tracking.test.ts）
      this.lastRestoreCommerce = args["p_data"] as Record<string, Row[]>;
      return json({ coupon_campaigns: (this.lastRestoreCommerce["coupon_campaigns"] ?? []).length, coupon_grants: (this.lastRestoreCommerce["coupon_grants"] ?? []).length });
    }
    if (fn === "restore_catalog") {
      // restore_catalog（0008）の再現: カテゴリーを作り、商品・SKU の拡張列を slug / code で戻す
      const shopId = String(args["p_shop_id"]);
      const data = args["p_data"] as Record<string, Row[]>;
      const cmap = new Map<string, string>();
      for (const r of data["categories"] ?? []) cmap.set(String(r["id"]), String(this.addCategory(shopId, { slug: r["slug"], name: r["name"], sort_order: r["sort_order"] ?? 0 })["id"]));
      for (const r of data["categories"] ?? []) if (r["parent_id"] && cmap.has(String(r["parent_id"]))) this.tables.categories.find((c) => c["id"] === cmap.get(String(r["id"])))!["parent_id"] = cmap.get(String(r["parent_id"]));
      let np = 0, nk = 0;
      for (const r of data["products"] ?? []) {
        const p = this.tables.products.find((x) => x["shop_id"] === shopId && x["slug"] === r["slug"]);
        if (!p) continue;
        Object.assign(p, { tags: normalizeTags(r["tags"]), brand: r["brand"] ?? null, attributes: r["attributes"] ?? {}, category_id: cmap.get(String(r["category_id"])) ?? null });
        np++;
      }
      for (const r of data["skus"] ?? []) {
        const k = this.tables.skus.find((x) => x["shop_id"] === shopId && x["code"] === r["code"]);
        if (!k) continue;
        Object.assign(k, { options: r["options"] ?? {}, gtin: r["gtin"] ?? null, compare_at_price_jpy: r["compare_at_price_jpy"] ?? null });
        nk++;
      }
      return json({ categories: cmap.size, products_extended: np, skus_extended: nk });
    }
    if (fn === "restore_product_tags") {
      // restore_product_tags（0007）の再現: slug で突き合わせてタグを戻す
      let n = 0;
      for (const r of (args["p_products"] as Row[]) ?? []) {
        const p = this.tables.products.find((x) => x["shop_id"] === args["p_shop_id"] && x["slug"] === r["slug"]);
        if (p && Array.isArray(r["tags"]) && r["tags"].length > 0) {
          p["tags"] = normalizeTags(r["tags"]);
          n++;
        }
      }
      return json(n);
    }
    if (fn === "record_webhook_event") {
      const key = `${args["p_provider"]}:${args["p_event_id"]}`;
      const fresh = !this.webhookEvents.has(key);
      this.webhookEvents.add(key);
      return json(fresh);
    }
    // 0128: 記録済みのイベントか
    if (fn === "webhook_event_seen") return json(this.webhookEvents.has(`${args["p_provider"]}:${args["p_event_id"]}`));
    // 0128: 返金すると決めたことを DB に残す（pending なら在庫とクーポンの枠を戻す）
    if (fn === "reservation_mark_refunded") {
      const res = this.tables.reservations.find((r) => r["id"] === args["p_reservation_id"] && r["shop_id"] === args["p_shop_id"]);
      if (!res) return fail("reservation_not_found");
      const ev = `${args["p_provider"]}:${args["p_event_id"]}`;
      if (res["status"] === "refunded") return json(res["refund_event"] === ev ? "same_event" : "other_event");
      if (res["status"] === "confirmed") return fail("reservation_confirmed");
      if (res["status"] === "pending") {
        for (const it of res["items"] as { sku_id: string; qty: number }[]) inv(it.sku_id)!["available"] = (inv(it.sku_id)!["available"] as number) + it.qty;
        this.releaseCoupons(res["id"]);
      }
      Object.assign(res, { status: "refunded", refund_event: ev, customer: null });
      return json("marked");
    }
    // 監査ログの保持（0051。Cron の mask_shipped_orders と同じ回）。監査ログの行はここでは持たない
    if (fn === "prune_audit_log") return json(0);
    if (fn === "pages_purge_trash" || fn === "articles_purge_trash") return json(0);
    if (fn === "mask_shipped_orders") {
      const days = Number(args["p_days"] ?? 180);
      let n = 0;
      for (const o of this.tables.orders) {
        if (o["status"] === "shipped" && o["shipped_at"] && new Date(o["shipped_at"] as string).getTime() < Date.now() - days * 86400_000 && o["customer_email"] !== null) {
          Object.assign(o, { customer_email: null, customer_name: "[masked]", shipping_address: null });
          n++;
        }
      }
      return json(n);
    }
    return json({ code: "PGRST202", message: `Could not find the function public.${fn}` }, 404);
  }
}

/** PostgREST の論理式（and(…) / or(…) / 列.演算子.値）。DbClient の filterExpr が作る形だけを読む */
type Logic = { kind: "and" | "or"; items: Logic[] } | { kind: "leaf"; col: string; op: string; value: string; quoted: boolean };

function parseLogic(text: string): Logic {
  let i = 0;
  const node = (): Logic => {
    for (const kind of ["and", "or"] as const) {
      if (text.startsWith(`${kind}(`, i)) {
        i += kind.length + 1;
        const items: Logic[] = [];
        while (text[i] !== ")") {
          items.push(node());
          if (text[i] === ",") i++;
        }
        i++;
        return { kind, items };
      }
    }
    const colEnd = text.indexOf(".", i);
    const col = text.slice(i, colEnd);
    const opEnd = text.indexOf(".", colEnd + 1);
    const op = text.slice(colEnd + 1, opEnd);
    i = opEnd + 1;
    if (text[i] === '"') {
      let v = "";
      for (i++; text[i] !== '"'; i++) v += text[i] === "\\" ? text[++i] : text[i];
      i++;
      return { kind: "leaf", col, op, value: v, quoted: true };
    }
    let v = "";
    while (i < text.length && text[i] !== "," && text[i] !== ")") v += text[i++];
    return { kind: "leaf", col, op, value: v, quoted: false };
  };
  return node();
}

function evalLogic(l: Logic, row: Row): boolean {
  if (l.kind !== "leaf") return l.kind === "and" ? l.items.every((x) => evalLogic(x, row)) : l.items.some((x) => evalLogic(x, row));
  const [base, key] = l.col.split("->>") as [string, string | undefined];
  const raw = key === undefined ? row[base] : ((row[base] ?? {}) as Record<string, unknown>)[key];
  if (l.op === "is") return l.value === "null" ? raw === null || raw === undefined : raw === (l.value === "true");
  if (raw === null || raw === undefined) return false;
  if (l.op === "ilike") {
    // *…* の部分一致だけ（\ でそのままの文字）
    const needle = l.value.replace(/^\*|\*$/g, "").replace(/\\(.)/g, "$1").toLowerCase();
    return String(raw).toLowerCase().includes(needle);
  }
  const num = typeof raw === "number" && !l.quoted;
  const a: string | number = num ? raw : String(raw);
  const b: string | number = num ? Number(l.value) : l.value;
  if (typeof raw === "boolean") return l.op === "eq" ? String(raw) === l.value : String(raw) !== l.value;
  switch (l.op) {
    case "eq": return a === b || (typeof raw === "number" && Number(l.value) === raw);
    case "neq": return a !== b;
    case "lt": return typeof raw === "number" ? raw < Number(l.value) : a < b;
    case "lte": return typeof raw === "number" ? raw <= Number(l.value) : a <= b;
    case "gt": return typeof raw === "number" ? raw > Number(l.value) : a > b;
    case "gte": return typeof raw === "number" ? raw >= Number(l.value) : a >= b;
  }
  return false;
}

/** SKU の id（本物と同じ UUID の形。お店の画面は UUID でない SKU の id を DB に問い合わせない） */
function fakeUuid(n: number): string {
  return `00000000-0000-4000-a000-${String(n).padStart(12, "0")}`;
}

/** 列の値。PostgREST の JSON の道 `fields->>store`（文字で取り出す）も読む（記事の項目で絞る、::: stores articles=） */
function jsonPathValue(row: Row, k: string): unknown {
  const m = /^([a-z_]+)->>([a-z][a-z0-9_]*)$/.exec(k);
  if (!m) return row[k];
  const o = row[m[1]!];
  const v = o && typeof o === "object" ? (o as Row)[m[2]!] : undefined;
  return v === undefined || v === null ? "\u0000none" : typeof v === "string" ? v : JSON.stringify(v);
}

/** PostgREST の in.(…) の中身。"…" で囲んだ値（\\ と \\" のエスケープ）と、囲まない値の両方を読む */
function parseInList(body: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|([^,]+)/g;
  for (const m of body.matchAll(re)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2]!);
  return out;
}

function rlsError(table: string): Response {
  return json({ code: "42501", message: `new row violates row-level security policy for table "${table}"` }, 401);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
