/**
 * ページの本文の「ブロック」（同梱モジュール pages、docs/pages.md「商品を並べる・ボタン」）。
 * 本文は決まった書式のまま、1 行で書く 2 つの形を足す:
 *
 *   ::: products category=tops tag="冬物" limit=8 layout=grid sort=new
 *   ::: products slugs=tee,coat,knit layout=grid        （選んだ商品を書いた順に。0112、絞り込み・並べ方・数は持たない）
 *   ::: products sale=1 category=tops limit=8           （セール中の商品だけ。0184、カテゴリー・タグ・並べ方と組み合わせる）
 *   ::: products audience=<条件の id> limit=12          （その会員の条件の商品だけ。0190、合うログイン中の会員にだけ並ぶ。カテゴリー・タグ・並べ方と組み合わせる）
 *   ::: products list=1 limit=24 sort=new               （ふつうの一覧として読む。「ふつうの一覧に混ぜない」会員の条件の商品を除いて数える。2026-12-18）
 *   ::: button [詳しく見る](/products/coat)
 *
 * - 商品を並べる: **選ぶのは Banto**（公開中の商品だけ、一覧と同じ product_public_list・キャッシュ）、**描くのはテーマ**
 *   （Liquid のテーマは snippets/page-products.liquid、無ければ下の既定のカード）。1 ページに PRODUCT_BLOCKS_MAX まで（速度の予算）
 * - 変換（markdown.ts）は商品の場所に印（productsMarker）を置いた入れ物だけを作り、描くときに中身を入れる（fillProductBlocks）。
 *   本文の文字はすべてエスケープされるので、印は変換しか作れない
 * - ボタン: リンクの規則（https / http / / / # / mailto / tel）は本文のリンクと同じ
 */
import { responsiveImage } from "../media/images";
import { cardAttributes, type ProductField } from "../products/fields";
import { shopImageSrc } from "./markdown";
import { productUrl } from "../storefront/urls";
import { PRODUCT_SORTS, type ProductSort, type ProductSummary } from "../storefront/data";

export type ProductsLayout = "grid" | "scroll";
export interface ProductBlock {
  /** 選んだ商品の slug（書いた順に並べる。0112）。あれば category・tag・sort は使わず、limit は数と同じ */
  slugs?: string[] | null;
  /** 似た商品（related=@product）: 描いている商品と同じ主カテゴリー・同じタグの商品（src/content/body-blocks.ts）。category・tag は使わない */
  related?: boolean;
  /** 記事の項目の商品（from=@field:<key>、0117）: 描いている記事のその項目の商品を書いた順に。category・tag・sort は使わない */
  from?: string | null;
  /** カテゴリーの slug（その子孫も含む）。null ならすべて */
  category: string | null;
  /** このタグを持つ商品だけ。null なら絞らない */
  tag: string | null;
  /** セール中（通常価格のある SKU を 1 つでも持つ）の商品だけ（sale=1、0184）。似た商品・選んだ商品では使わない */
  sale?: boolean;
  /** その会員の条件の商品だけ（audience=<条件の id>、0190）。合うログイン中の会員にだけ並ぶ。似た商品・選んだ商品では使わない */
  audience?: string | null;
  /**
   * ふつうの一覧として読む（list=1）。会員の読み取りで、ショップが「ふつうの一覧に混ぜない」に選んだ会員の条件の商品を足さない（0190 の p_list）。
   * 件数は除いた後で数える。似た商品・選んだ商品・記事の項目の商品・その会員の条件の商品だけ（audience=）では使わない
   */
  list?: boolean;
  limit: number;
  layout: ProductsLayout;
  sort: ProductSort;
  /** テーマのスタイル（config/banto_block_styles.json の名前。class banto-style-<名前>）。null なら既定 */
  style?: string | null;
}

/** テーマのスタイルの名前（英小文字・数字・ハイフン、30 字まで）。合わなければ null */
export const STYLE_NAME = /^[a-z0-9][a-z0-9-]{0,29}$/;
export const styleOf = (v: string | undefined | null): string | null => (v && STYLE_NAME.test(v) ? v : null);

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => ESC[ch]!);

/** 1 ページに置ける商品のブロック（これより後のものは描かない） */
export const PRODUCT_BLOCKS_MAX = 3;
export const PRODUCT_BLOCK_LIMIT_MAX = 24;
export const PRODUCT_BLOCK_LIMIT_DEFAULT = 8;
/** slugs= に書ける商品の数（1 つのブロック） */
export const PRODUCT_BLOCK_SLUGS_MAX = 24;
const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

const LINE = /^\s{0,3}:::\s*products(?:\s+(.*))?$/;
const BUTTON = /^\s{0,3}:::\s*button(?:\s+style=([a-z0-9][a-z0-9-]{0,29}))?\s+\[([^\]\n]{1,100})\]\(([^)\s]{1,2000})\)\s*$/;
/** ::: で始まる行（段落を区切る） */
export const BLOCK_LINE = /^\s{0,3}:::/;

/** key=value / key="値" の並び（値に " と改行は入らない） */
function attrs(s: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /([a-z]+)=(?:"([^"\n]{0,100})"|([^\s"]{1,1600}))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.set(m[1]!, m[2] ?? m[3] ?? "");
  return out;
}

/** 「::: products …」の 1 行を読む。形が違えば null（その行はただの文字として出る） */
export function parseProductsLine(line: string): ProductBlock | null {
  const m = LINE.exec(line);
  if (!m) return null;
  const a = attrs(m[1] ?? "");
  const layout0 = a.get("layout") ?? "grid";
  if (a.has("slugs") || /(^|\s)slugs=/.test(m[1] ?? "")) {
    const slugs = [...new Set((a.get("slugs") ?? "").split(",").map((x) => x.trim()).filter(Boolean))];
    if (slugs.length === 0 || slugs.length > PRODUCT_BLOCK_SLUGS_MAX || !slugs.every((x) => SLUG.test(x))) return null;
    if (layout0 !== "grid" && layout0 !== "scroll") return null;
    return { slugs, category: null, tag: null, limit: slugs.length, layout: layout0, sort: "new", style: styleOf(a.get("style")) };
  }
  const fromRaw = a.get("from");
  if (fromRaw !== undefined) {
    const m2 = /^@field:([a-z][a-z0-9_]{0,39})$/.exec(fromRaw);
    if (!m2 || (layout0 !== "grid" && layout0 !== "scroll")) return null;
    return { from: m2[1]!, category: null, tag: null, limit: PRODUCT_BLOCK_SLUGS_MAX, layout: layout0, sort: "new", style: styleOf(a.get("style")) };
  }
  const related = a.get("related");
  if (related !== undefined && related !== PRODUCT_TAG) return null;
  const category = related ? null : a.get("category") || null;
  if (category !== null && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(category)) return null;
  const tag = related ? null : a.get("tag")?.trim() || null;
  if (tag !== null && tag.length > 50) return null;
  const saleRaw = a.get("sale");
  if (saleRaw !== undefined && saleRaw !== "1") return null;
  const sale = !related && saleRaw === "1";
  const audienceRaw = a.get("audience");
  if (audienceRaw !== undefined && (related || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(audienceRaw))) return null;
  const audience = audienceRaw ?? null;
  const listRaw = a.get("list");
  if (listRaw !== undefined && listRaw !== "1") return null;
  const list = !related && !audience && listRaw === "1";
  const limitRaw = a.get("limit");
  const limit = limitRaw === undefined ? PRODUCT_BLOCK_LIMIT_DEFAULT : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > PRODUCT_BLOCK_LIMIT_MAX) return null;
  const layout = a.get("layout") ?? "grid";
  if (layout !== "grid" && layout !== "scroll") return null;
  const sort = (a.get("sort") ?? "new") as ProductSort;
  if (!PRODUCT_SORTS.includes(sort)) return null;
  return { ...(related ? { related: true } : {}), category, tag, ...(sale ? { sale: true } : {}), ...(audience ? { audience } : {}), ...(list ? { list: true } : {}), limit, layout, sort, style: styleOf(a.get("style")) };
}

/** ブロック → 1 行（見たままの編集が書き戻す形と同じ） */
export function productsLine(b: ProductBlock): string {
  const parts = ["::: products"];
  if (b.slugs?.length) {
    parts.push(`slugs=${b.slugs.join(",")}`, `layout=${b.layout}`);
    if (b.style) parts.push(`style=${b.style}`);
    return parts.join(" ");
  }
  if (b.from) {
    parts.push(`from=@field:${b.from}`, `layout=${b.layout}`);
    if (b.style) parts.push(`style=${b.style}`);
    return parts.join(" ");
  }
  if (b.related) parts.push(`related=${PRODUCT_TAG}`);
  if (b.category) parts.push(`category=${b.category}`);
  if (b.tag) parts.push(/^[^\s"]+$/.test(b.tag) ? `tag=${b.tag}` : `tag="${b.tag.replace(/"/g, "")}"`);
  if (b.sale && !b.related) parts.push("sale=1");
  if (b.audience && !b.related) parts.push(`audience=${b.audience}`);
  if (b.list && !b.related && !b.audience) parts.push("list=1");
  parts.push(`limit=${b.limit}`, `layout=${b.layout}`, `sort=${b.sort}`);
  if (b.style) parts.push(`style=${b.style}`);
  return parts.join(" ");
}

/** 本文の中の商品のブロック（先頭から PRODUCT_BLOCKS_MAX 個。変換が印を付けるのと同じ順） */
export function productBlocksOf(body: string): ProductBlock[] {
  const out: ProductBlock[] = [];
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    if (!BLOCK_LINE.test(line)) continue;
    const b = parseProductsLine(line);
    if (b) out.push(b);
    if (out.length >= PRODUCT_BLOCKS_MAX) break;
  }
  return out;
}

export function parseButtonLine(line: string): { text: string; url: string; style: string | null } | null {
  const m = BUTTON.exec(line);
  return m ? { text: m[2]!.trim(), url: m[3]!, style: m[1] ?? null } : null;
}

// ---------- 記事を並べる（同梱モジュール blog の記事。1 行のブロック） ----------
//   ::: articles blog=news tag=お知らせ limit=3 layout=grid style=card sort=manual
//   ::: articles blog=events sort=field:starts from=today until=field:ends   （日付の項目の早い順・今日以降だけ（0124）・終了日で決める（0125））
export type ArticlesLayout = "grid" | "list";
/** 記事の並び順（src/blog の ArticleOrder と同じ。0116） */
export type ArticlesSort = "new" | "title" | "manual";
/** ::: articles tag=@product: 描いている商品の URL の名前をタグとして絞る（商品詳細のひな形で「この商品を着た着こなし」など） */
export const PRODUCT_TAG = "@product";
export interface ArticlesBlock {
  /**
   * ブログの URL の名前。ブログをまたぐとき（0140）はカンマでつないだ名前（"news,staff"、重なりを除いて書いた順、20 個まで）か、
   * "*"（ショップのすべてのブログ）。分けるのは articleBlockBlogs
   */
  blog: string;
  /** このタグの記事だけ（PRODUCT_TAG なら描いている商品の URL の名前） */
  tag: string | null;
  /** 並び順（0116）。null ならブログの設定どおり */
  sort: ArticlesSort | null;
  /** 項目で絞る（field:<key>=<値 | @product | @article>、0117）。null なら絞らない */
  field?: { key: string; value: string } | null;
  limit: number;
  layout: ArticlesLayout;
  style: string | null;
  /** 日付の項目の順（sort=field:<key>、0124。早い順）。あれば sort より先 */
  fieldSort?: string | null;
  /** from=today: 日付の項目（fieldSort）が今日以降のものだけ（0124） */
  from?: "today" | null;
  /** until=field:<key>: 「今日以降」を決める項目（終了日、0125）。値の無い記事は fieldSort で決める */
  until?: string | null;
}
/** 1 ページに置ける記事のブロック（これより後のものは描かない） */
export const ARTICLE_BLOCKS_MAX = 2;
export const ARTICLE_BLOCK_LIMIT_MAX = 12;
export const ARTICLE_BLOCK_LIMIT_DEFAULT = 3;
const ARTICLES_LINE = /^\s{0,3}:::\s*articles(?:\s+(.*))?$/;
/** ブログをまたぐときに書けるブログの数（0140）。ショップのブログの上限（20）と同じ */
export const ARTICLE_BLOCK_BLOGS_MAX = 20;
/** すべてのブログ（0140） */
export const ALL_BLOGS = "*";
const BLOG_HANDLE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** blog= の値を整える（1 つ・カンマでつないだ名前・"*"）。形が違えば null */
function blogSpec(raw: string): string | null {
  if (raw === ALL_BLOGS) return ALL_BLOGS;
  const list = [...new Set(raw.split(","))];
  if (list.length === 0 || list.length > ARTICLE_BLOCK_BLOGS_MAX || !list.every((h) => BLOG_HANDLE.test(h))) return null;
  return list.join(",");
}

/** ブロックのブログ: URL の名前の並びか、すべてのブログ（"*"） */
export function articleBlockBlogs(b: Pick<ArticlesBlock, "blog">): string[] | typeof ALL_BLOGS {
  return b.blog === ALL_BLOGS ? ALL_BLOGS : b.blog.split(",");
}

/** ブログをまたぐブロックか（2 つ以上の名前か、すべてのブログ） */
export const articleBlockSpansBlogs = (b: Pick<ArticlesBlock, "blog">): boolean => b.blog === ALL_BLOGS || b.blog.includes(",");

export function parseArticlesLine(line: string): ArticlesBlock | null {
  const m = ARTICLES_LINE.exec(line);
  if (!m) return null;
  const a = attrs(m[1] ?? "");
  const blog = blogSpec(a.get("blog") ?? "");
  if (!blog) return null;
  const tag = a.get("tag")?.trim() || null;
  if (tag !== null && tag.length > 50) return null;
  const limitRaw = a.get("limit");
  const limit = limitRaw === undefined ? ARTICLE_BLOCK_LIMIT_DEFAULT : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > ARTICLE_BLOCK_LIMIT_MAX) return null;
  const layout = a.get("layout") ?? "grid";
  if (layout !== "grid" && layout !== "list") return null;
  const sortAttr = a.get("sort");
  // 日付の項目の順（0124）: sort=field:<key>。from=today はそのときだけ
  const fieldSort = sortAttr !== undefined && /^field:[a-z][a-z0-9_]{0,39}$/.test(sortAttr) ? sortAttr.slice(6) : null;
  const sortRaw = fieldSort ? undefined : sortAttr;
  if (sortRaw !== undefined && sortRaw !== "new" && sortRaw !== "title" && sortRaw !== "manual") return null;
  const fromRaw = a.get("from");
  if (fromRaw !== undefined && fromRaw !== "today") return null;
  const from = fieldSort && fromRaw === "today" ? ("today" as const) : null;
  const untilRaw = a.get("until");
  if (untilRaw !== undefined && !/^field:[a-z][a-z0-9_]{0,39}$/.test(untilRaw)) return null;
  const until = from && untilRaw ? untilRaw.slice(6) : null;
  // 項目の絞り込み（1 つ）: field:<key>=<値>。値は 100 字まで、空白を含むときは引用符
  const fm = /(?:^|\s)field:([a-z][a-z0-9_]{0,39})=(?:"([^"\n]{1,100})"|([^\s"]{1,100}))/.exec(m[1] ?? "");
  const field = fm ? { key: fm[1]!, value: (fm[2] ?? fm[3] ?? "").trim() } : null;
  if (field && !field.value) return null;
  return { blog, tag, sort: sortRaw ?? null, ...(field ? { field } : {}), ...(fieldSort ? { fieldSort } : {}), ...(from ? { from } : {}), ...(until ? { until } : {}), limit, layout, style: styleOf(a.get("style")) };
}

export function articlesLine(b: ArticlesBlock): string {
  const parts = ["::: articles", `blog=${b.blog}`];
  if (b.tag) parts.push(/^[^\s"]+$/.test(b.tag) ? `tag=${b.tag}` : `tag="${b.tag.replace(/"/g, "")}"`);
  if (b.field) parts.push(/^[^\s"]+$/.test(b.field.value) ? `field:${b.field.key}=${b.field.value}` : `field:${b.field.key}="${b.field.value.replace(/"/g, "")}"`);
  parts.push(`limit=${b.limit}`, `layout=${b.layout}`);
  if (b.fieldSort) parts.push(`sort=field:${b.fieldSort}`);
  else if (b.sort) parts.push(`sort=${b.sort}`);
  if (b.fieldSort && b.from) parts.push(`from=${b.from}`);
  if (b.fieldSort && b.from && b.until) parts.push(`until=field:${b.until}`);
  if (b.style) parts.push(`style=${b.style}`);
  return parts.join(" ");
}

/** 本文の中の記事のブロック（先頭から ARTICLE_BLOCKS_MAX 個。変換が印を付けるのと同じ順） */
export function articleBlocksOf(body: string): ArticlesBlock[] {
  const out: ArticlesBlock[] = [];
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    if (!BLOCK_LINE.test(line)) continue;
    const b = parseArticlesLine(line);
    if (b) out.push(b);
    if (out.length >= ARTICLE_BLOCKS_MAX) break;
  }
  return out;
}

export const articlesMarker = (i: number) => `<!--banto:articles:${i}-->`;

export function fillArticleBlocks(html: string, rendered: readonly string[]): string {
  return html.replace(/<!--banto:articles:(\d)-->/g, (_, i: string) => rendered[Number(i)] ?? "");
}

/** 既定の記事のカード（既定のテーマと、snippets/page-articles.liquid の無い Liquid のテーマ） */
export function defaultArticlesHtml(items: readonly { title: string; url: string; image: string | null; date: string; summary: string }[], b: ArticlesBlock): string {
  if (items.length === 0) return "";
  const listStyle = b.layout === "list" ? "display:grid;gap:1.25rem;padding:0;margin:0;list-style:none" : "display:grid;grid-template-columns:repeat(auto-fill,minmax(14rem,1fr));gap:1.25rem;padding:0;margin:0;list-style:none";
  const cards = items.map((a) => {
    const img = a.image ? `<div class="thumb" style="aspect-ratio:16/10;overflow:hidden;margin-bottom:.5rem"><img src="${escapeHtml(a.image)}" alt="" loading="lazy" decoding="async" style="width:100%;height:100%;object-fit:cover"></div>` : "";
    return `<li class="card banto-articles__item"><a href="${escapeHtml(a.url)}" style="display:block;color:inherit;text-decoration:none">${img}<div class="body"><div class="muted" style="font-size:.85em">${escapeHtml(a.date)}</div><div style="font-weight:600">${escapeHtml(a.title)}</div>${a.summary ? `<div class="muted" style="font-size:.9em">${escapeHtml(a.summary)}</div>` : ""}</div></a></li>`;
  });
  return `<ul class="banto-articles__list" style="${listStyle}">${cards.join("")}</ul>`;
}

/** カードの独自項目（0121。既定のテーマの一覧の CardFields と同じ形） */
export function cardFieldsHtml(fields: readonly ProductField[], values: Record<string, unknown> | undefined, mediaBase: string): string {
  const items = cardAttributes(fields.filter((f) => f.card), values);
  if (items.length === 0) return "";
  const li = items.map((a) => {
    const body = a.type === "image" ? `<img src="${escapeHtml(shopImageSrc(String(a.value), mediaBase) ?? "")}" alt="${escapeHtml(a.label)}" loading="lazy">` : `<span class="muted">${escapeHtml(a.label)}</span> ${escapeHtml(String(a.value))}`;
    return `<li class="card-field card-field--${escapeHtml(a.key)}">${body}</li>`;
  });
  return `<ul class="card-fields" style="list-style:none;margin:.25rem 0;padding:0;font-size:.85em">${li.join("")}</ul>`;
}

/** 商品を入れる場所の印（変換が置き、描くときに中身と入れ替える） */
export const productsMarker = (i: number) => `<!--banto:products:${i}-->`;

/** 印を描いた中身に入れ替える。中身の無い印（取れなかった・数を超えた）は空に */
export function fillProductBlocks(html: string, rendered: readonly string[]): string {
  return html.replace(/<!--banto:products:(\d)-->/g, (_, i: string) => rendered[Number(i)] ?? "");
}

/**
 * 既定のカード（既定のテーマと、snippets/page-products.liquid の無い Liquid のテーマ）。
 * 既定のテーマの一覧と同じクラス（grid / card）に、テーマの CSS が無くても崩れない最小の style を添える
 */
export function defaultProductsHtml(items: readonly ProductSummary[], b: ProductBlock, ctx: { shopPath: string; mediaBaseUrl: string; taxNote: string; yen: (n: number) => string; cardFields?: readonly ProductField[] }): string {
  if (items.length === 0) return "";
  const listStyle =
    b.layout === "scroll"
      ? "display:flex;gap:1rem;overflow-x:auto;scroll-snap-type:x mandatory;padding:0 0 .5rem;margin:0;list-style:none"
      : "display:grid;grid-template-columns:repeat(auto-fill,minmax(10rem,1fr));gap:1rem;padding:0;margin:0;list-style:none";
  const itemStyle = b.layout === "scroll" ? "flex:0 0 min(14rem,70%);scroll-snap-align:start" : "";
  const cards = items.map(({ product, image, minPrice, compareAt, attributes }) => {
    const img = image ? responsiveImage(ctx.mediaBaseUrl, image) : null;
    const imgHtml = img
      ? `<img src="${escapeHtml(img.src)}"${img.srcset ? ` srcset="${escapeHtml(img.srcset)}"` : ""}${img.sizes ? ` sizes="${escapeHtml(img.sizes)}"` : ""}${img.width ? ` width="${img.width}" height="${img.height}"` : ""} alt="${escapeHtml(product.name)}" loading="lazy" decoding="async" style="width:100%;height:100%;object-fit:cover">`
      : "";
    const price = minPrice !== null ? `<div class="price">${compareAt ? `<s class="muted">${escapeHtml(ctx.yen(compareAt))}</s> ` : ""}${escapeHtml(ctx.yen(minPrice))} <span class="muted">${escapeHtml(ctx.taxNote)}</span></div>` : "";
    return `<li class="card"${itemStyle ? ` style="${itemStyle}"` : ""}><a href="${escapeHtml(productUrl(ctx.shopPath, product.slug))}" style="display:block;color:inherit;text-decoration:none"><div class="thumb" style="aspect-ratio:1/1;overflow:hidden">${imgHtml}</div><div class="body"><div>${escapeHtml(product.name)}</div>${cardFieldsHtml(ctx.cardFields ?? [], attributes, ctx.mediaBaseUrl)}${price}</div></a></li>`;
  });
  return `<ul class="banto-products__list grid" style="${listStyle}">${cards.join("")}</ul>`;
}

// ---------- 外部プラグインのブロック（0086、docs/app-data.md §6。1 行のブロック） ----------
//   ::: app reviews reviews product=tee layout=list limit=10 style=card
// - 1 つ目は連携の名前（hook_endpoints.app_handle）、2 つ目はプラグインがマニフェストで提案したブロックの id
// - product は Banto が使う（どの商品のデータか）。そのほかの key=value はプラグインの設定の欄の値で、テーマの snippet に渡す
// - データは product の拡張データ（公開の分）だけ。描くのはテーマの snippet（app-<プラグイン>-<ブロック> → app-<ブロック>）か、
//   reviews.v1 の既定の見た目。プラグインの HTML・スクリプトは受けない
export interface AppBlock {
  app: string;
  block: string;
  /** 商品の slug */
  product: string;
  /** プラグインの設定の欄の値（値は決まった形の文字だけ） */
  settings: Record<string, string>;
  style: string | null;
}
/** 1 ページに置けるプラグインのブロック（これより後のものは描かない） */
export const APP_BLOCKS_MAX = 2;
const APP_LINE = /^\s{0,3}:::\s*app\s+([a-z](?:[a-z0-9-]{0,38}[a-z0-9])?)\s+([a-z](?:[a-z0-9-]{0,38}[a-z0-9])?)(?:\s+(.*))?$/;
const APP_KEY = /^[a-z][a-z0-9_]{0,30}$/;
const APP_VALUE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const PRODUCT_SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** 「::: app …」の 1 行を読む。形が違えば null（その行はただの文字として出る） */
export function parseAppLine(line: string): AppBlock | null {
  const m = APP_LINE.exec(line);
  if (!m) return null;
  const settings: Record<string, string> = {};
  let product = "";
  let style: string | null = null;
  const rest = (m[3] ?? "").trim();
  if (rest) {
    let n = 0;
    for (const part of rest.split(/\s+/)) {
      const kv = /^([a-z][a-z0-9_]*)=(.*)$/.exec(part);
      if (!kv || !APP_KEY.test(kv[1]!)) return null;
      const [, k, v] = kv as unknown as [string, string, string];
      if (k === "product") {
        if (!PRODUCT_SLUG.test(v)) return null;
        product = v;
      } else if (k === "style") {
        style = styleOf(v);
      } else {
        if (!APP_VALUE.test(v) && !/^-?[0-9]{1,7}$/.test(v)) return null;
        if (++n > 8) return null;
        settings[k] = v;
      }
    }
  }
  if (!product) return null;
  return { app: m[1]!, block: m[2]!, product, settings, style };
}

export function appLine(b: AppBlock): string {
  const parts = ["::: app", b.app, b.block, `product=${b.product}`];
  for (const [k, v] of Object.entries(b.settings)) parts.push(`${k}=${v}`);
  if (b.style) parts.push(`style=${b.style}`);
  return parts.join(" ");
}

/** 本文の中のプラグインのブロック（先頭から APP_BLOCKS_MAX 個。変換が印を付けるのと同じ順） */
export function appBlocksOf(body: string): AppBlock[] {
  const out: AppBlock[] = [];
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    if (!BLOCK_LINE.test(line)) continue;
    const b = parseAppLine(line);
    if (b) out.push(b);
    if (out.length >= APP_BLOCKS_MAX) break;
  }
  return out;
}

export const appMarker = (i: number) => `<!--banto:app:${i}-->`;

export function fillAppBlocks(html: string, rendered: readonly string[]): string {
  return html.replace(/<!--banto:app:(\d)-->/g, (_, i: string) => rendered[Number(i)] ?? "");
}
