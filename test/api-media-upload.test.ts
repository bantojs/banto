import { describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { BASE, MemoryStorage, appWith, tinyPng } from "./helpers";
import { generateApiToken, hashApiToken, tokenPrefix } from "../src/api/tokens";
import { MIGRATION_FILES } from "../src/db/migrations.generated";

/** ページ・記事の画像のファイルを AI 用 API からメディアライブラリに置く（POST /api/v1/media/upload）。確かめの関数は 0197 の api_page_video_allow（test/db/content-api.test.ts） */
function setup(opts: { modules?: Record<string, boolean>; applied?: string[] } = {}) {
  const sb = new FakeSupabase(opts.applied ? { appliedMigrations: opts.applied } : {});
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "S", settings: { modules: opts.modules ?? { pages: true } } });
  const storage = new MemoryStorage(`${BASE}/media`);
  const app = appWith(sb, {}, storage);
  const issue = async (scopes: string[]) => {
    const raw = generateApiToken();
    sb.tables.api_tokens.push({ id: `tok-${sb.tables.api_tokens.length + 1}`, shop_id: shop.id, owner_id: owner.id, name: "t", token_hash: await hashApiToken(raw), prefix: tokenPrefix(raw), scopes, expires_at: null, revoked_at: null, last_used_at: null, created_at: "" });
    return raw;
  };
  return { sb, shop, storage, app, issue };
}
const post = async (app: ReturnType<typeof appWith>, token: string, body: Uint8Array<ArrayBuffer>, headers: Record<string, string>, query = "") => {
  const res = await app.request(`${BASE}/api/v1/media/upload${query}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-length": String(body.byteLength), ...headers }, body });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> & { error?: { code: string; message: string } } };
};
const multipart = async (parts: Record<string, Uint8Array<ArrayBuffer>>) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(parts)) form.append(k, new Blob([v]), k);
  const req = new Request("http://x", { method: "POST", body: form });
  return { body: new Uint8Array(await req.arrayBuffer()), type: req.headers.get("content-type")! };
};

describe("POST /api/v1/media/upload", () => {
  it("本文が画像: 置き場の pages/<ショップ>/ に置き、メディアライブラリに足して id と URL を返す", async () => {
    const { app, issue, storage, sb, shop } = setup();
    const r = await post(app, await issue(["content:write"]), tinyPng(800, 600), { "content-type": "image/png" });
    expect(r.status).toBe(201);
    expect(String(r.json["url"])).toMatch(new RegExp(`/media/pages/${shop.id}/[0-9a-f]{24}\\.png$`));
    const [key, obj] = [...storage.objects.entries()][0]!;
    expect(key).toMatch(new RegExp(`^pages/${shop.id}/.*\\.png$`));
    expect(obj.contentType).toBe("image/png");
    expect(sb.tables.page_media.map((x) => [x["id"], x["url"]])).toEqual([[r.json["id"], r.json["url"]]]);
  });

  it("multipart の image・application/octet-stream も受ける。種類は中身で決める（ブログだけ ON でもよい）", async () => {
    const { app, issue, storage } = setup({ modules: { blog: true } });
    const tok = await issue(["content:write"]);
    const m = await multipart({ image: tinyPng(10, 10) });
    expect((await post(app, tok, m.body, { "content-type": m.type })).status).toBe(201);
    const oct = await post(app, tok, tinyPng(10, 10), { "content-type": "application/octet-stream" });
    expect(oct.status).toBe(201);
    expect(String(oct.json["url"])).toMatch(/\.png$/);
    // 空のサムネイルの欄（選ばずに送ったフォーム）は無いのと同じ
    const empty = await multipart({ image: tinyPng(10, 10), thumbnail: new Uint8Array(0) });
    expect((await post(app, tok, empty.body, { "content-type": empty.type })).status).toBe(201);
    expect(storage.objects.size).toBe(3);
  });

  it("断るもの: SVG・画像でない（400）・5MB 超（413）・サムネイルや options（400）・Content-Length なし（411）・JSON（415）。何も置かない", async () => {
    const { app, issue, storage, sb } = setup();
    const tok = await issue(["content:write"]);
    expect((await post(app, tok, new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>"), { "content-type": "image/svg+xml" })).status).toBe(400);
    expect((await post(app, tok, new TextEncoder().encode("not an image"), { "content-type": "image/png" })).status).toBe(400);
    expect((await post(app, tok, tinyPng(10, 10), { "content-type": "image/png", "content-length": String(6 * 1024 * 1024) })).status).toBe(413);
    const withThumb = await multipart({ image: tinyPng(10, 10), thumbnail: tinyPng(4, 4) });
    expect((await post(app, tok, withThumb.body, { "content-type": withThumb.type })).status).toBe(400);
    expect((await post(app, tok, tinyPng(10, 10), { "content-type": "image/png" }, "?options=%7B%7D")).status).toBe(400);
    const noLen = await app.request(`${BASE}/api/v1/media/upload`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "image/png" }, body: new ReadableStream({ start: (c) => { c.enqueue(tinyPng(10, 10)); c.close(); } }), duplex: "half" } as RequestInit);
    expect(noLen.status).toBe(411);
    expect((await post(app, tok, new TextEncoder().encode("{}"), { "content-type": "application/json" })).status).toBe(415);
    expect(storage.objects.size).toBe(0);
    expect(sb.tables.page_media).toHaveLength(0);
  });

  it("記録に失敗したら置いたファイルを消す（画像・動画の表紙とも）。multipart の 5MB 超（413）も置かない", async () => {
    const { app, issue, storage, sb, shop } = setup();
    const tok = await issue(["content:write"]);
    // 置き場に書いている途中でモジュールを OFF にすると、記録（api_page_media_add）が断る
    const put = storage.put.bind(storage);
    storage.put = async (key, body, type) => {
      (shop.settings as { modules: Record<string, boolean> }).modules = {};
      return put(key, body, type);
    };
    expect((await post(app, tok, tinyPng(10, 10), { "content-type": "image/png" })).status).toBe(409);
    expect(storage.objects.size).toBe(0);
    (shop.settings as { modules: Record<string, boolean> }).modules = { pages: true };
    const ascii = (t: string) => [...t].map((c) => c.charCodeAt(0));
    const mp4 = new Uint8Array([0, 0, 0, 0x18, ...ascii("ftypisom"), 0, 0, 2, 0, ...ascii("isomiso2"), ...new Array(32).fill(0)]);
    const m = await multipart({ video: mp4, poster: tinyPng(10, 10) });
    const res = await app.request(`${BASE}/api/v1/media/videos`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-length": String(m.body.byteLength), "content-type": m.type }, body: m.body });
    expect(res.status).toBe(409);
    expect(storage.objects.size).toBe(0);
    expect(sb.tables.page_media).toHaveLength(0);
    storage.put = put;
    (shop.settings as { modules: Record<string, boolean> }).modules = { pages: true };
    const big = new Uint8Array(5 * 1024 * 1024 + 10);
    big.set(tinyPng(10, 10));
    const bm = await multipart({ image: big });
    expect((await post(app, tok, bm.body, { "content-type": bm.type })).status).toBe(413);
    expect(storage.objects.size).toBe(0);
  });

  it("トークンを確かめる前に本文を読まない", async () => {
    const { app } = setup();
    let pulled = false;
    const png = tinyPng(10, 10);
    const stream = new ReadableStream<Uint8Array>({ pull: (c) => { pulled = true; c.enqueue(png); c.close(); } }, { highWaterMark: 0 });
    const res = await app.request(`${BASE}/api/v1/media/upload`, { method: "POST", headers: { authorization: `Bearer ${generateApiToken()}`, "content-type": "image/png", "content-length": String(png.byteLength) }, body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(401);
    expect(pulled).toBe(false);
  });

  it("content:write の無いトークン（401）・ページもブログも OFF（409）・0197 を当てる前（409 migration_required）は置かない", async () => {
    let s = setup();
    expect((await post(s.app, await s.issue(["content:read", "products:write"]), tinyPng(10, 10), { "content-type": "image/png" })).status).toBe(401);
    expect(s.storage.objects.size).toBe(0);
    s = setup({ modules: {} });
    const off = await post(s.app, await s.issue(["content:write"]), tinyPng(10, 10), { "content-type": "image/png" });
    expect(off.status).toBe(409);
    expect(off.json.error?.message).toMatch(/module_disabled/);
    expect(s.storage.objects.size).toBe(0);
    s = setup({ applied: MIGRATION_FILES.map((m) => m.version).filter((v) => v !== "0197_api_page_video") });
    const old = await post(s.app, await s.issue(["content:write"]), tinyPng(10, 10), { "content-type": "image/png" });
    expect(old.status).toBe(409);
    expect(old.json.error?.code).toBe("migration_required");
    expect(s.storage.objects.size).toBe(0);
  });
});
