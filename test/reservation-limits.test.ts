import { describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { FakeStripe } from "./fake-stripe";
import { BUNDLED_MIGRATIONS } from "../src/db/migrations";
import { ADDRESS, BASE, Browser, WEBHOOK_SECRET, appWith, checkout, externalHosts, memberMail, quoteFrom } from "./helpers";

/**
 * 0029_reservation_limits の Worker 側（2026-10-18 のコード監査のH2 / M7 / M10）。
 * DB の判定そのものは test/db/reservation-limits.test.ts。ここは Worker が材料を渡し、結果を正しく扱うことを確かめる。
 */
function setup(settings: Record<string, unknown> = {}, connected = true, vars: Record<string, string> = {}, applied?: string[]) {
  const sb = new FakeSupabase(applied ? { appliedMigrations: applied } : {});
  const stripe = new FakeStripe();
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "S", published: true, legal_notice: "a", privacy_policy: "b", return_policy: "c", stripe_account_id: connected ? "acct_connected" : null, settings });
  const tee = sb.addProduct(shop.id, { slug: "tee", name: "T", published: true });
  const sku = sb.addSku(shop.id, tee.id, { code: "TEE-M", price_jpy: 3000, available: 50 });
  const app = appWith(sb, vars, undefined, stripe);
  return { sb, stripe, shop, sku, app, b: new Browser(app) };
}
const stock = (sb: FakeSupabase, skuId: string) => sb.tables.inventory.find((i) => i["sku_id"] === skuId)!["available"];

describe("在庫予約の上限（0029）", () => {
  it("同じ quote で 2 回目は確定できない（期限切れとして出し直し）。予約には quote・申込者・IP の HMAC が付く", async () => {
    const { sb, sku, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await b.post("/my-shop/checkout", { provider: "stripe" });
    const review = await b.post("/my-shop/checkout/stripe", ADDRESS);
    const quote = quoteFrom(await review.text());
    const first = await b.post("/my-shop/checkout/stripe", { quote }, { headers: { "cf-connecting-ip": "203.0.113.5" } });
    expect(first.status).toBe(303);
    const res = sb.tables.reservations[0]!;
    expect(res["quote_id"]).toMatch(/^[A-Za-z0-9_-]{8,}$/);
    expect(res["subject_hash"]).toMatch(/^[0-9a-f]{64}$/);
    expect(res["ip_hash"]).toMatch(/^[0-9a-f]{64}$/);
    const again = await b.post("/my-shop/checkout/stripe", { quote });
    expect(again.headers.get("location")).toBe("/my-shop/cart?error=quote_used");
    expect(sb.tables.reservations).toHaveLength(1);
    expect(stock(sb, sku.id)).toBe(49);
  });

  it("同じ人の未確定の予約が 3 つになったら 4 つ目は断る（案内つき）。支払いが済めばまた予約できる", async () => {
    const { sb, sku, b } = setup();
    for (let i = 0; i < 3; i++) {
      await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
      expect((await checkout(b, "/my-shop")).status).toBe(303);
    }
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    const blocked = await checkout(b, "/my-shop");
    expect(blocked.headers.get("location")).toBe("/my-shop/cart?error=limit");
    expect(await (await b.get("/my-shop/cart?error=limit")).text()).toContain("お支払いが済んでいないご注文が多いため");
    expect(sb.tables.reservations).toHaveLength(3);
    sb.tables.reservations[0]!["status"] = "confirmed";
    expect((await checkout(b, "/my-shop")).status).toBe(303);
  });

  it("ヘッドレス: 同じ quote は 400 invalid_quote、上限は 429 too_many_reservations", async () => {
    const { sb, sku, app } = setup({ headless: { return_origins: ["https://wp.example.com"] } });
    const api = (path: string, body: unknown, ip = "198.51.100.1") =>
      app.request(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: "https://wp.example.com", "cf-connecting-ip": ip }, body: JSON.stringify(body) });
    const cart = (await (await api("/api/shops/my-shop/cart", { op: "add", sku_id: sku.id, qty: 1 })).json()) as { cart: string };
    const quote = async () => ((await (await api("/api/shops/my-shop/checkout/quote", { cart: cart.cart, provider: "stripe", address: ADDRESS })).json()) as { quote: string }).quote;
    const q1 = await quote();
    expect((await api("/api/shops/my-shop/checkout", { quote: q1 })).status).toBe(200);
    expect(await (await api("/api/shops/my-shop/checkout", { quote: q1 })).json()).toEqual({ error: "invalid_quote" });
    for (let i = 0; i < 2; i++) expect((await api("/api/shops/my-shop/checkout", { quote: await quote() })).status).toBe(200);
    const limited = await api("/api/shops/my-shop/checkout", { quote: await quote() }, "198.51.100.2");
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "too_many_reservations" });
    expect(sb.tables.reservations).toHaveLength(3);
  });
});

describe("Webhook の照合（0029）", () => {
  it("Stripe: 支払額が Banto の計算と違えば確定せず返金して在庫を戻す。通貨が jpy でなくても同じ", async () => {
    const { sb, stripe, sku, app, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "2" });
    await checkout(b, "/my-shop");
    const [sessionId] = [...stripe.sessions.keys()];
    let wh = await stripe.deliver(app, BASE, stripe.event(sessionId!, "checkout.session.completed", { amount_total: 50 }), WEBHOOK_SECRET);
    expect(wh.status).toBe(200);
    expect(await wh.json()).toMatchObject({ refunded: true, ignored: "amount_mismatch" });
    expect(stripe.refunds).toEqual([{ account: "acct_connected", payment_intent: "pi_1", idempotencyKey: expect.stringMatching(/^refund-evt_/) }]);
    expect(sb.tables.orders).toHaveLength(0);
    // 0128: 返金すると決めた予約は refunded（在庫は戻る。二度と確定しない）
    expect(sb.tables.reservations[0]!["status"]).toBe("refunded");
    expect(stock(sb, sku.id)).toBe(50);
    // 通貨
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    const [, second] = [...stripe.sessions.keys()];
    wh = await stripe.deliver(app, BASE, stripe.event(second!, "checkout.session.completed", { currency: "usd" }), WEBHOOK_SECRET);
    expect(await wh.json()).toMatchObject({ ignored: "amount_mismatch" });
    expect(sb.tables.orders).toHaveLength(0);
    // 正しい額なら確定する
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    const [, , third] = [...stripe.sessions.keys()];
    wh = await stripe.deliver(app, BASE, stripe.event(third!, "checkout.session.completed"), WEBHOOK_SECRET);
    expect(await wh.json()).toMatchObject({ order_id: expect.any(String) });
    expect(sb.tables.orders).toHaveLength(1);
  });

  it("返金できないときは記録せず 500 を返し、Stripe に再送させる（決済済み・注文なし・返金なしで終わらせない）", async () => {
    const { sb, stripe, sku, app, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    const [sessionId] = [...stripe.sessions.keys()];
    const wh = await stripe.deliver(app, BASE, stripe.event(sessionId!, "checkout.session.completed", { amount_total: 50, payment_intent: null }), WEBHOOK_SECRET);
    expect(wh.status).toBe(500);
    expect(sb.tables.orders).toHaveLength(0);
    // 0128: 返金すると決めたことは返金の前に DB に残る（在庫は戻る）。再送のときは同じイベントなので返金をやり直す
    expect(sb.tables.reservations[0]!["status"]).toBe("refunded");
    expect(stock(sb, sku.id)).toBe(50);
    expect(sb.calls.some((x) => x.includes("record_webhook_event"))).toBe(false);
  });

  it("Stripe Connect: 別の接続済みアカウントからのイベントは無視する（metadata を真似ても確定しない）", async () => {
    const { sb, stripe, sku, app, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    const [sessionId] = [...stripe.sessions.keys()];
    const ev = { ...stripe.event(sessionId!, "checkout.session.completed"), account: "acct_attacker" };
    const wh = await stripe.deliver(app, BASE, ev, WEBHOOK_SECRET);
    expect(wh.status).toBe(200);
    expect(await wh.json()).toMatchObject({ ignored: "wrong_account", refunded: true });
    expect(sb.tables.orders).toHaveLength(0);
    expect(sb.tables.reservations[0]!["status"]).toBe("pending");
    // 支払われたアカウント（接続先を変える前のアカウントなど）で返金する。支払い済み・注文なし・返金なしにしない
    expect(stripe.refunds).toEqual([{ account: "acct_attacker", payment_intent: expect.any(String), idempotencyKey: `refund-${ev.id}` }]);
    // 本物のアカウントからなら確定する
    await stripe.deliver(app, BASE, stripe.event(sessionId!, "checkout.session.completed"), WEBHOOK_SECRET);
    expect(sb.tables.orders).toHaveLength(1);
  });

  // recorded: 決済ページを作ったアカウントが予約に残っている（0189）/ 残っていない（0189 の前に作った予約）
  it.each([true, false])("Stripe Connect: 確定の後に記録できず、接続先を変えてから再送が届いても、その支払いで確定した注文は返金しない（予約にアカウント: %s）", async (recorded) => {
    const { sb, stripe, sku, app, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    expect(sb.tables.reservations[0]).toMatchObject({ stripe_account: "acct_connected", stripe_session: [...stripe.sessions.keys()][0] });
    if (!recorded) delete sb.tables.reservations[0]!["stripe_session"];
    const [sessionId] = [...stripe.sessions.keys()];
    const ev = stripe.event(sessionId!, "checkout.session.completed");
    // 確定はできたが record_webhook_event が落ちた（500 → Stripe が再送する）
    externalHosts.set(`${sb.url}/rest/v1/rpc/record_webhook_event`, () => new Response(JSON.stringify({ message: "unavailable" }), { status: 503 }));
    try {
      expect((await stripe.deliver(app, BASE, ev, WEBHOOK_SECRET)).status).toBe(500);
    } finally {
      externalHosts.delete(`${sb.url}/rest/v1/rpc/record_webhook_event`);
    }
    expect(sb.tables.orders).toHaveLength(1);
    // 運営者が接続先を変えた後に、前のアカウントからの再送が届く
    sb.tables.shops[0]!["stripe_account_id"] = "acct_new";
    const again = await stripe.deliver(app, BASE, { ...ev, account: "acct_connected" }, WEBHOOK_SECRET);
    // 予約に残ったアカウントからなら、ふつうの確定の道（同じ注文を返す）。残っていなければ返金の道で「この支払いで確定済み」と見て返金しない
    const body = (await again.json()) as Record<string, unknown>;
    if (recorded) expect(body).toEqual({ received: true, order_id: sb.tables.orders[0]!["id"] });
    else expect(body).toMatchObject({ ignored: "wrong_account", outcome: "confirmed" });
    expect(stripe.refunds).toHaveLength(0);
    expect(sb.tables.orders).toHaveLength(1);
  });

  it("Stripe Connect（0189）: 決済ページを作った後に接続先を変えても、そのアカウントの支払いは返金せずに確定する。ほかのアカウントは今までどおり確定しない", async () => {
    const { sb, stripe, sku, app, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    const [sessionId] = [...stripe.sessions.keys()];
    sb.tables.shops[0]!["stripe_account_id"] = "acct_new";
    // 別のアカウントが metadata を真似ても、予約に残ったアカウントではないので確定しない（返金の道）
    const other = await stripe.deliver(app, BASE, { ...stripe.event(sessionId!, "checkout.session.completed"), account: "acct_attacker" }, WEBHOOK_SECRET);
    expect(await other.json()).toMatchObject({ ignored: "wrong_account" });
    expect(sb.tables.orders).toHaveLength(0);
    // 決済ページを作ったアカウントからの通知は、ふつうに確定する（注文と返金の両方にならない）
    const ev = stripe.event(sessionId!, "checkout.session.completed");
    const ok = await stripe.deliver(app, BASE, { ...ev, account: "acct_connected" }, WEBHOOK_SECRET);
    expect(await ok.json()).toMatchObject({ received: true, order_id: expect.any(String) });
    expect(sb.tables.orders).toHaveLength(1);
    expect(sb.tables.orders[0]!["payment_account"]).toBe("acct_connected");
    expect(stripe.refunds.filter((r) => r.account === "acct_connected")).toHaveLength(0);
  });

  it("Stripe Connect（0189）: 前のアカウントの持ち主が自分で作った決済ページ（metadata を真似たもの）では、予約にそのアカウントが残っていても確定しない", async () => {
    const { sb, stripe, sku, app, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    const [sessionId] = [...stripe.sessions.keys()];
    sb.tables.shops[0]!["stripe_account_id"] = "acct_new";
    const base = stripe.event(sessionId!, "checkout.session.completed");
    const obj = base.data.object as unknown as Record<string, unknown>;
    const forged = { ...base, account: "acct_connected", data: { object: { ...obj, id: "cs_forged_1", payment_intent: "pi_forged_1" } } };
    const wh = await stripe.deliver(app, BASE, forged as typeof base, WEBHOOK_SECRET);
    expect(await wh.json()).toMatchObject({ ignored: "wrong_account", refunded: true });
    expect(sb.tables.orders).toHaveLength(0);
    expect(stripe.refunds).toEqual([{ account: "acct_connected", payment_intent: "pi_forged_1", idempotencyKey: `refund-${forged.id}` }]);
  });

  it("Stripe Connect（0189）: 0189 の前の DB では予約に残さず、Webhook も引かずに今までどおりの判定", async () => {
    const { sb, stripe, sku, app, b } = setup({}, true, {}, BUNDLED_MIGRATIONS.filter((v) => v !== "0189_stripe_reservation_account"));
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    expect(sb.tables.reservations[0]!["stripe_session"]).toBeUndefined();
    sb.tables.shops[0]!["stripe_account_id"] = "acct_new";
    const [sessionId] = [...stripe.sessions.keys()];
    const wh = await stripe.deliver(app, BASE, { ...stripe.event(sessionId!, "checkout.session.completed"), account: "acct_connected" }, WEBHOOK_SECRET);
    expect(await wh.json()).toMatchObject({ ignored: "wrong_account", refunded: true });
    expect(sb.calls.some((x) => x.includes("reservation_set_stripe_session") || x.includes("reservation_stripe_session"))).toBe(false);
  });

  it("Stripe Connect: このショップの予約ではない支払い（同じアカウントでほかのソフトが作った Checkout など）は返金しない", async () => {
    const { sb, stripe, sku, app, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    const [sessionId] = [...stripe.sessions.keys()];
    const base = stripe.event(sessionId!, "checkout.session.completed");
    const obj = base.data.object as unknown as Record<string, unknown>;
    for (const metadata of [
      { reservation_id: "00000000-0000-4000-8000-000000000000", shop_id: sb.tables.shops[0]!["id"] },
      { reservation_id: sb.tables.reservations[0]!["id"], shop_id: "00000000-0000-4000-8000-000000000001" },
    ]) {
      const ev = { ...base, id: `evt_other_${String(metadata.reservation_id)}`, account: "acct_other", data: { object: { ...obj, metadata, client_reference_id: null } } };
      const wh = await stripe.deliver(app, BASE, ev as typeof base, WEBHOOK_SECRET);
      expect(wh.status).toBe(200);
      expect(await wh.json()).toMatchObject({ ignored: "wrong_account", outcome: "no_reservation" });
    }
    // ID が uuid の形でない（PostgREST が 400 を返す）ときも Banto の予約ではない。再送させずに記録する
    const bad = `${sb.url}/rest/v1/reservations?`;
    let hit = 0;
    externalHosts.set(bad, () => (hit++, new Response(JSON.stringify({ code: "22P02", message: "invalid input syntax for type uuid" }), { status: 400 })));
    try {
      const ev = { ...base, id: "evt_other_bad", account: "acct_other", data: { object: { ...obj, metadata: { reservation_id: "order-123", shop_id: "shop-abc" }, client_reference_id: null } } };
      expect(await (await stripe.deliver(app, BASE, ev as typeof base, WEBHOOK_SECRET)).json()).toMatchObject({ ignored: "wrong_account", outcome: "no_reservation" });
    } finally {
      externalHosts.delete(bad);
    }
    expect(hit).toBe(1);
    expect(stripe.refunds).toHaveLength(0);
    expect(sb.tables.reservations[0]!["status"]).toBe("pending");
  });

  it.each([true, false])("Stripe Connect: 同じイベントで返金すると決めたが返金の前に落ち、接続先を変えてから再送が届いたら、同じキーで返金をやり直す（予約にアカウント: %s）", async (recorded) => {
    const { sb, stripe, sku, app, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    if (!recorded) delete sb.tables.reservations[0]!["stripe_session"];
    const [sessionId] = [...stripe.sessions.keys()];
    // 支払額が合わない → 返金すると決める（予約は refunded）→ 返金が一時的に失敗して 500
    const ev = stripe.event(sessionId!, "checkout.session.completed", { amount_total: 50 });
    stripe.failRefund = true;
    expect((await stripe.deliver(app, BASE, ev, WEBHOOK_SECRET)).status).toBe(500);
    stripe.failRefund = false;
    expect(sb.tables.reservations[0]!["status"]).toBe("refunded");
    // 接続先を変えた後に、前のアカウントから同じイベントの再送
    sb.tables.shops[0]!["stripe_account_id"] = "acct_new";
    const again = await stripe.deliver(app, BASE, { ...ev, account: "acct_connected" }, WEBHOOK_SECRET);
    expect(await again.json()).toMatchObject(recorded ? { received: true, refunded: true } : { ignored: "wrong_account", refunded: true });
    expect(stripe.refunds).toEqual([{ account: "acct_connected", payment_intent: expect.any(String), idempotencyKey: `refund-${ev.id}` }]);
    // 別のイベント（同じ支払いの別の通知）は二重に返さない
    const other = await stripe.deliver(app, BASE, { ...stripe.event(sessionId!, "checkout.session.async_payment_succeeded", { amount_total: 50 }), account: "acct_connected" }, WEBHOOK_SECRET);
    expect(await other.json()).toMatchObject(recorded ? { ignored: "reservation_refunded" } : { ignored: "wrong_account", outcome: "refunded_elsewhere" });
    expect(stripe.refunds).toHaveLength(1);
    expect(sb.tables.orders).toHaveLength(0);
  });

  it("Stripe Connect: shop_id が uuid の形でない（Banto のショップではない）通知は、再送させずに記録する", async () => {
    const { sb, stripe, sku, app, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    const [sessionId] = [...stripe.sessions.keys()];
    const base = stripe.event(sessionId!, "checkout.session.completed");
    const obj = base.data.object as unknown as Record<string, unknown>;
    const shops = `${sb.url}/rest/v1/shops?select=stripe_account_id&id=eq.shop-abc`;
    let hit = 0;
    externalHosts.set(shops, () => (hit++, new Response(JSON.stringify({ code: "22P02", message: "invalid input syntax for type uuid" }), { status: 400 })));
    try {
      const ev = { ...base, account: "acct_other", data: { object: { ...obj, metadata: { reservation_id: "order-123", shop_id: "shop-abc" }, client_reference_id: null } } };
      const wh = await stripe.deliver(app, BASE, ev as typeof base, WEBHOOK_SECRET);
      expect(wh.status).toBe(200);
      expect(await wh.json()).toMatchObject({ ignored: "wrong_account", outcome: "no_reservation" });
    } finally {
      externalHosts.delete(shops);
    }
    expect(hit).toBe(1);
    expect(stripe.refunds).toHaveLength(0);
    // 22P02 でない 400（設定の誤りなど）は黙って捨てずに 500 で再送させる
    externalHosts.set(shops, () => new Response(JSON.stringify({ code: "42703", message: "column does not exist" }), { status: 400 }));
    try {
      const ev = { ...base, id: "evt_cfg", account: "acct_other", data: { object: { ...obj, metadata: { reservation_id: "order-123", shop_id: "shop-abc" }, client_reference_id: null } } };
      expect((await stripe.deliver(app, BASE, ev as typeof base, WEBHOOK_SECRET)).status).toBe(500);
    } finally {
      externalHosts.delete(shops);
    }
  });

  it("Stripe Connect: 別のアカウントの支払いを返金できなければ記録せず 500（再送させる）。未払い・期限切れは返金しない", async () => {
    const { sb, stripe, sku, app, b } = setup();
    await b.post("/my-shop/cart/add", { sku_id: sku.id, qty: "1" });
    await checkout(b, "/my-shop");
    const [sessionId] = [...stripe.sessions.keys()];
    stripe.failRefund = true;
    const ev = { ...stripe.event(sessionId!, "checkout.session.completed"), account: "acct_old" };
    expect((await stripe.deliver(app, BASE, ev, WEBHOOK_SECRET)).status).toBe(500);
    expect(sb.calls.some((x) => x.includes("record_webhook_event"))).toBe(false);
    stripe.failRefund = false;
    const unpaid = await stripe.deliver(app, BASE, { ...stripe.event(sessionId!, "checkout.session.completed", { payment_status: "unpaid" }), account: "acct_old" }, WEBHOOK_SECRET);
    expect(await unpaid.json()).toEqual({ received: true, ignored: "wrong_account" });
    const expired = await stripe.deliver(app, BASE, { ...stripe.event(sessionId!, "checkout.session.expired"), account: "acct_old" }, WEBHOOK_SECRET);
    expect(await expired.json()).toEqual({ received: true, ignored: "wrong_account" });
    expect(stripe.refunds).toHaveLength(0);
    expect(sb.tables.orders).toHaveLength(0);
    expect(sb.tables.reservations[0]!["status"]).toBe("pending");
  });
});

describe("会員 API の CORS（0029）", () => {
  it("return_origins にある Origin だけに CORS を返す。login はメールを送るので他のサイトからは叩けない", async () => {
    const { sb, shop, app } = setup({ members_enabled: true, headless: { return_origins: ["https://wp.example.com"] } }, true, { RESEND_API_KEY: "re_test" });
    const mail = memberMail(sb, shop.id);
    try {
      const call = (origin: string, method = "POST") =>
        app.request(`${BASE}/api/shops/my-shop/members/login`, {
          method,
          headers: { origin, "content-type": "application/json", ...(method === "OPTIONS" ? { "access-control-request-method": "POST" } : {}) },
          ...(method === "POST" ? { body: JSON.stringify({ email: "m@example.com" }) } : {}),
        });
      let res = await call("https://wp.example.com", "OPTIONS");
      expect(res.status).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe("https://wp.example.com");
      res = await call("https://evil.example", "OPTIONS");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      res = await call("https://wp.example.com");
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("https://wp.example.com");
      res = await call("https://evil.example");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      // 公開の API はこれまでどおり *
      res = await app.request(`${BASE}/api/shops/my-shop/products`, { headers: { origin: "https://evil.example" } });
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    } finally {
      mail.dispose();
    }
  });
});
