import { describe, expect, it } from "vitest";
import { FakeSupabase } from "./fake-supabase";
import { BASE, MemoryStorage, appWith, tinyPng } from "./helpers";
import { generateApiToken, hashApiToken, tokenPrefix } from "../src/api/tokens";
import { MIGRATION_FILES } from "../src/db/migrations.generated";

/** ページ・記事の本文の動画を AI 用 API から置く（0197、POST /api/v1/media/videos）。確かめの関数は test/db/content-api.test.ts */
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const MP4 = new Uint8Array([0, 0, 0, 0x18, ...ascii("ftypisom"), 0, 0, 2, 0, ...ascii("isomiso2"), ...new Array(32).fill(0)]);
const MOV = new Uint8Array([0, 0, 0, 0x14, ...ascii("ftypqt  "), 0, 0, 2, 0, ...ascii("qt  "), ...new Array(32).fill(0)]);

function setup(opts: { modules?: Record<string, boolean>; applied?: string[] } = {}) {
  const sb = new FakeSupabase(opts.applied ? { appliedMigrations: opts.applied } : {});
  const owner = sb.addUser("owner@example.com", "password-123", { owner: true });
  const shop = sb.addShop(owner.id, { slug: "my-shop", name: "S", settings: { modules: opts.modules ?? { blog: true } } });
  const storage = new MemoryStorage(`${BASE}/media`);
  const app = appWith(sb, {}, storage);
  const issue = async (scopes: string[]) => {
    const raw = generateApiToken();
    sb.tables.api_tokens.push({ id: `tok-${sb.tables.api_tokens.length + 1}`, shop_id: shop.id, owner_id: owner.id, name: "t", token_hash: await hashApiToken(raw), prefix: tokenPrefix(raw), scopes, expires_at: null, revoked_at: null, last_used_at: null, created_at: "" });
    return raw;
  };
  return { sb, shop, storage, app, issue };
}
const post = async (app: ReturnType<typeof appWith>, token: string, body: Uint8Array<ArrayBuffer>, headers: Record<string, string>) => {
  const res = await app.request(`${BASE}/api/v1/media/videos`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-length": String(body.byteLength), ...headers }, body });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> & { error?: { code: string; message: string } } };
};
const multipart = async (parts: Record<string, Uint8Array<ArrayBuffer>>) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(parts)) form.append(k, new Blob([v]), k);
  const req = new Request("http://x", { method: "POST", body: form });
  return { body: new Uint8Array(await req.arrayBuffer()), type: req.headers.get("content-type")! };
};

describe("POST /api/v1/media/videos", () => {
  it("本文が mp4: 置き場の pages/<ショップ>/ に置き、URL を返す。メディアライブラリには載せない", async () => {
    const { app, issue, storage, sb, shop } = setup();
    const r = await post(app, await issue(["content:write"]), MP4, { "content-type": "video/mp4" });
    expect(r.status).toBe(201);
    expect(String(r.json["url"])).toMatch(new RegExp(`/media/pages/${shop.id}/[0-9a-f]{24}\\.mp4$`));
    expect(r.json["poster_url"]).toBeNull();
    const [key, obj] = [...storage.objects.entries()][0]!;
    expect(key).toMatch(new RegExp(`^pages/${shop.id}/.*\\.mp4$`));
    expect(obj.contentType).toBe("video/mp4");
    expect(sb.tables.page_media).toHaveLength(0);
  });

  it("multipart: video と表紙の画像（poster）。表紙はメディアライブラリにも足す", async () => {
    const { app, issue, storage, sb } = setup({ modules: { pages: true } });
    const m = await multipart({ video: MP4, poster: tinyPng(640, 360) });
    const r = await post(app, await issue(["content:write"]), m.body, { "content-type": m.type });
    expect(r.status).toBe(201);
    expect(String(r.json["poster_url"])).toMatch(/\.png$/);
    expect(storage.objects.size).toBe(2);
    expect(sb.tables.page_media.map((x) => x["url"])).toEqual([r.json["poster_url"]]);
  });

  it("断るもの: mov（400）・画像でない表紙（400）・20MB 超（413）・Content-Length なし（411）・JSON（415）。何も置かない", async () => {
    const { app, issue, storage } = setup();
    const tok = await issue(["content:write"]);
    expect((await post(app, tok, MOV, { "content-type": "video/mp4" })).status).toBe(400);
    const bad = await multipart({ video: MP4, poster: new TextEncoder().encode("<svg></svg>") });
    expect((await post(app, tok, bad.body, { "content-type": bad.type })).status).toBe(400);
    expect((await post(app, tok, MP4, { "content-type": "video/mp4", "content-length": String(21 * 1024 * 1024) })).status).toBe(413);
    const noLen = await app.request(`${BASE}/api/v1/media/videos`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "video/mp4" }, body: new ReadableStream({ start: (c) => { c.enqueue(MP4); c.close(); } }), duplex: "half" } as RequestInit);
    expect(noLen.status).toBe(411);
    expect((await post(app, tok, new TextEncoder().encode("{}"), { "content-type": "application/json" })).status).toBe(415);
    expect(storage.objects.size).toBe(0);
  });

  it("トークンを確かめる前に本文を読まない（形だけ合うトークンで 20MB を読ませない）。空の表紙の欄は表紙なし", async () => {
    const { app, issue, storage } = setup();
    let pulled = false;
    const stream = new ReadableStream<Uint8Array>({ pull: (c) => { pulled = true; c.enqueue(MP4); c.close(); } }, { highWaterMark: 0 });
    const res = await app.request(`${BASE}/api/v1/media/videos`, { method: "POST", headers: { authorization: `Bearer ${generateApiToken()}`, "content-type": "video/mp4", "content-length": String(MP4.byteLength) }, body: stream, duplex: "half" } as RequestInit);
    expect(res.status).toBe(401);
    expect(pulled).toBe(false);
    const m = await multipart({ video: MP4, poster: new Uint8Array(0) });
    const r = await post(app, await issue(["content:write"]), m.body, { "content-type": m.type });
    expect(r.status).toBe(201);
    expect(r.json["poster_url"]).toBeNull();
    expect(storage.objects.size).toBe(1);
  });

  it("content:write の無いトークン（401）・ページもブログも OFF（409）・0197 を当てる前（409 migration_required）は置かない", async () => {
    let s = setup();
    expect((await post(s.app, await s.issue(["content:read", "products:write"]), MP4, { "content-type": "video/mp4" })).status).toBe(401);
    expect(s.storage.objects.size).toBe(0);
    s = setup({ modules: {} });
    const off = await post(s.app, await s.issue(["content:write"]), MP4, { "content-type": "video/mp4" });
    expect(off.status).toBe(409);
    expect(off.json.error?.message).toMatch(/module_disabled/);
    expect(s.storage.objects.size).toBe(0);
    s = setup({ applied: MIGRATION_FILES.map((m) => m.version).filter((v) => v !== "0197_api_page_video") });
    const old = await post(s.app, await s.issue(["content:write"]), MP4, { "content-type": "video/mp4" });
    expect(old.status).toBe(409);
    expect(old.json.error?.code).toBe("migration_required");
    expect(s.storage.objects.size).toBe(0);
  });
});
