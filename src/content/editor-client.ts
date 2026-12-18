/**
 * ページの本文の見たままの編集（同梱モジュール pages、0079、docs/pages.md）。管理画面に toString() で埋め込む
 * （送り状 CSV と同じ作り、CLIENT_PRELUDE を前に付ける）。この関数は外の変数を参照しない。
 *
 * - 編集はブラウザの中だけ（contenteditable）。**保存するときは決まった書式（Markdown の一部）に直して送る**。
 *   サーバーは今までどおり Markdown を受け取り、描くときに HTML にするので、見たままの編集で HTML やスクリプトは入らない
 * - 書式は Markdown と同じ範囲だけ（見出し・太字・斜体・コード・リンク・画像・箇条書き・番号付き・引用・区切り線・表・改行）。
 *   それ以外の要素は中の文字だけを残す。貼り付けは文字だけ（ほかのサイトの見た目を持ち込まない）
 * - 「ビジュアル」と「Markdown」を切り替えられる。Markdown → ビジュアルはサーバーで HTML にしてもらう（お店の画面と同じ変換）
 * - JS が無いブラウザでは、今までどおり Markdown の入力欄だけ
 */
export function pageEditorClient() {
  /** 読むだけの DOM（テストでは同じ形の偽物を渡す） */
  interface MdNode {
    nodeType: number;
    nodeName: string;
    childNodes: ArrayLike<MdNode>;
    textContent: string | null;
    getAttribute?(name: string): string | null;
  }

  const BLOCK = /^(P|DIV|H1|H2|H3|H4|H5|H6|UL|OL|LI|BLOCKQUOTE|HR|TABLE|THEAD|TBODY|TR|PRE|SECTION|ARTICLE|FIGURE|DETAILS)$/;

  /** 文字の中の書式の記号を、記号のまま出るように \ を付ける */
  function escapeText(s: string, inTable: boolean): string {
    let out = s.replace(/[\\`*_[\]]/g, (ch) => `\\${ch}`).replace(/!(?=\\\[)/g, "\\!");
    if (inTable) out = out.replace(/\|/g, "\\|");
    return out;
  }

  /** 行の頭が見出し・箇条書き・引用・区切り線・番号付きに見えるなら、頭の記号に \ を付ける */
  function escapeLineStart(line: string): string {
    if (/^\s{0,3}(#|>|[-+*]\s|[-*_]{3,}\s*$)/.test(line)) return line.replace(/^(\s*)([#>\-+*_])/, "$1\\$2");
    if (/^\s{0,3}\d{1,9}[.)]\s/.test(line)) return line.replace(/^(\s*\d{1,9})([.)])/, "$1\\$2");
    // 「:::」で始まる行はブロックの行（商品・ボタン）に読まれるので、文字のままにする
    if (/^\s{0,3}:::/.test(line)) return line.replace(/^(\s*):/, "$1\\:");
    return line;
  }

  const attr = (n: MdNode, k: string) => (n.getAttribute ? (n.getAttribute(k) ?? "") : "");

  /** 書式の記号の内側の端の空白は外へ出す（「** 太字**」は太字にならないため） */
  function wrap(mark: string, inner: string): string {
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
    return m[2] ? `${m[1]}${mark}${m[2]}${mark}${m[3]}` : inner;
  }

  function inline(n: MdNode, inTable: boolean): string {
    if (n.nodeType === 3) return escapeText((n.textContent ?? "").replace(/[\s ]+/g, " "), inTable);
    if (n.nodeType !== 1) return "";
    const tag = n.nodeName.toUpperCase();
    const kids = () => Array.from(n.childNodes, (c) => inline(c, inTable)).join("");
    switch (tag) {
      case "BR":
        return inTable ? " " : "\n";
      case "STRONG":
      case "B":
        return wrap("**", kids());
      case "EM":
      case "I":
        return wrap("*", kids());
      case "CODE":
        return (n.textContent ?? "").includes("`") ? escapeText(n.textContent ?? "", inTable) : `\`${n.textContent ?? ""}\``;
      case "A": {
        const href = attr(n, "href").trim();
        const text = kids();
        return href && !/[\s()<>]/.test(href) ? `[${text}](${href})` : text;
      }
      case "IMG": {
        const src = attr(n, "src").trim();
        return src && !/[\s()<>]/.test(src) ? `![${escapeText(attr(n, "alt").replace(/[\s ]+/g, " "), false)}](${src})` : "";
      }
      default:
        return BLOCK.test(tag) ? Array.from(n.childNodes, (c) => inline(c, inTable)).join(" ") : kids();
    }
  }

  /** 段落の中の行を整える（行の頭の記号を逃がし、空の行を詰める） */
  function paragraph(text: string): string {
    return text
      .split("\n")
      .map((l) => escapeLineStart(l.trim().replace(/ {2,}/g, " ")))
      .filter((l, i, a) => l !== "" || (i > 0 && i < a.length - 1 && a[i - 1] !== ""))
      .join("\n")
      .trim();
  }

  function listItems(n: MdNode, ordered: boolean, out: string[]): void {
    let k = 1;
    for (const li of Array.from(n.childNodes)) {
      if (li.nodeType !== 1) continue;
      const tag = li.nodeName.toUpperCase();
      if (tag === "UL" || tag === "OL") {
        // 入れ子の箇条書きは書式に無いので、同じ段に並べる
        listItems(li, tag === "OL", out);
        continue;
      }
      const inner: string[] = [];
      const nested: MdNode[] = [];
      for (const c of Array.from(li.childNodes)) {
        const ct = c.nodeType === 1 ? c.nodeName.toUpperCase() : "";
        if (ct === "UL" || ct === "OL") nested.push(c);
        else inner.push(inline(c, false));
      }
      const text = inner.join("").split("\n").map((l) => l.trim()).filter(Boolean);
      if (text.length) out.push(`${ordered ? `${k++}.` : "-"} ${escapeLineStart(text[0]!)}${text.slice(1).map((l) => `\n  ${escapeLineStart(l)}`).join("")}`);
      for (const ns of nested) listItems(ns, ns.nodeName.toUpperCase() === "OL", out);
    }
  }

  function table(n: MdNode): string {
    const rows: string[][] = [];
    const walk = (x: MdNode) => {
      for (const c of Array.from(x.childNodes)) {
        if (c.nodeType !== 1) continue;
        const tag = c.nodeName.toUpperCase();
        if (tag === "TR") rows.push(Array.from(c.childNodes).filter((d) => d.nodeType === 1 && /^(TD|TH)$/i.test(d.nodeName)).map((d) => inline(d, true).replace(/\s+/g, " ").trim()));
        else walk(c);
      }
    };
    walk(n);
    if (rows.length === 0) return "";
    const width = Math.max(...rows.map((r) => r.length), 1);
    const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] || " ").join(" | ")} |`;
    return [line(rows[0]!), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
  }

  /** 商品を並べるブロックの箱 → 「::: products …」の 1 行（値は blocks.ts の parseProductsLine が受ける形だけ） */
  function productsLine(n: MdNode): string {
    const parts = ["::: products"];
    // 選んだ商品（0112）: 書いた順に並べる。絞り込み・数・並び順は持たない
    // 記事の項目の商品（0117）: from=@field:<key>
    const from = attr(n, "data-from");
    if (/^[a-z][a-z0-9_]{0,39}$/.test(from)) {
      parts.push(`from=@field:${from}`, `layout=${attr(n, "data-layout") === "scroll" ? "scroll" : "grid"}`);
      const st1 = styleName(attr(n, "data-style"));
      if (st1) parts.push(`style=${st1}`);
      return parts.join(" ");
    }
    const slugs = attr(n, "data-slugs").split(",").map((x) => x.trim()).filter((x) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(x)).slice(0, 24);
    if (slugs.length) {
      parts.push(`slugs=${slugs.join(",")}`, `layout=${attr(n, "data-layout") === "scroll" ? "scroll" : "grid"}`);
      const st0 = styleName(attr(n, "data-style"));
      if (st0) parts.push(`style=${st0}`);
      return parts.join(" ");
    }
    // 似た商品（商品詳細のひな形）: カテゴリー・タグは持たない
    const related = attr(n, "data-related") === "1";
    if (related) parts.push("related=@product");
    const category = related ? "" : attr(n, "data-category");
    if (/^[a-z0-9][a-z0-9-]{0,62}$/.test(category)) parts.push(`category=${category}`);
    const tag = related ? "" : attr(n, "data-tag").replace(/["\n\r]/g, "").trim().slice(0, 50);
    if (tag) parts.push(/\s/.test(tag) ? `tag="${tag}"` : `tag=${tag}`);
    // セール中の商品だけ（0184）
    if (!related && attr(n, "data-sale") === "1") parts.push("sale=1");
    // その会員の条件の商品だけ（0190）
    const audience = related ? "" : attr(n, "data-audience");
    const hasAudience = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(audience);
    if (hasAudience) parts.push(`audience=${audience}`);
    // ふつうの一覧として読む（混ぜない条件の商品を除く。0190 の p_list）
    if (!related && !hasAudience && attr(n, "data-list") === "1") parts.push("list=1");
    const limit = Number(attr(n, "data-limit"));
    parts.push(`limit=${Number.isInteger(limit) && limit >= 1 && limit <= 24 ? limit : 8}`);
    parts.push(`layout=${attr(n, "data-layout") === "scroll" ? "scroll" : "grid"}`);
    const sort = attr(n, "data-sort");
    parts.push(`sort=${/^(new|updated|price_asc|price_desc|name)$/.test(sort) ? sort : "new"}`);
    const st = styleName(attr(n, "data-style"));
    if (st) parts.push(`style=${st}`);
    return parts.join(" ");
  }

  /** テーマのスタイルの名前（英小文字・数字・ハイフン、30 字まで） */
  function styleName(v: string): string {
    return /^[a-z0-9][a-z0-9-]{0,29}$/.test(v) ? v : "";
  }

  /** 記事を並べるブロックの箱 → 「::: articles …」の 1 行（blocks.ts の parseArticlesLine が受ける形だけ） */
  function articlesLine(n: MdNode): string {
    // 1 つの名前・カンマでつないだ名前（20 個まで。ショップのブログの上限と同じ）・"*"（すべてのブログ、0140）
    const blog = attr(n, "data-blog");
    if (!/^(\*|[a-z0-9][a-z0-9-]{0,63}(,[a-z0-9][a-z0-9-]{0,63}){0,19})$/.test(blog)) return "";
    const parts = ["::: articles", `blog=${blog}`];
    const tag = attr(n, "data-tag").replace(/["\n\r]/g, "").trim().slice(0, 50);
    if (tag) parts.push(/\s/.test(tag) ? `tag="${tag}"` : `tag=${tag}`);
    // 項目で絞る（0117）: field:<key>=<値>
    const fm = /^([a-z][a-z0-9_]{0,39})=(.{1,100})$/.exec(attr(n, "data-field").replace(/["\n\r]/g, "").trim());
    if (fm) parts.push(/\s/.test(fm[2]!) ? `field:${fm[1]}="${fm[2]}"` : `field:${fm[1]}=${fm[2]}`);
    const limit = Number(attr(n, "data-limit"));
    parts.push(`limit=${Number.isInteger(limit) && limit >= 1 && limit <= 12 ? limit : 3}`);
    parts.push(`layout=${attr(n, "data-layout") === "list" ? "list" : "grid"}`);
    const sort = attr(n, "data-sort");
    // 日付の項目の順（0124）: sort=field:<key>、from=today はそのときだけ
    if (sort === "new" || sort === "title" || sort === "manual" || /^field:[a-z][a-z0-9_]{0,39}$/.test(sort)) parts.push(`sort=${sort}`);
    if (sort.startsWith("field:") && attr(n, "data-from") === "today") {
      parts.push("from=today");
      const until = attr(n, "data-until");
      if (/^field:[a-z][a-z0-9_]{0,39}$/.test(until)) parts.push(`until=${until}`);
    }
    const st = styleName(attr(n, "data-style"));
    if (st) parts.push(`style=${st}`);
    return parts.join(" ");
  }

  /** プラグインのブロックの箱 → 「::: app <連携> <ブロック> product=… key=value…」の 1 行（blocks.ts の parseAppLine が受ける形だけ） */
  function appLine(n: MdNode): string {
    const name = /^[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
    const app = attr(n, "data-app");
    const block = attr(n, "data-block");
    const product = attr(n, "data-product");
    if (!name.test(app) || !name.test(block) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(product)) return "";
    const parts = ["::: app", app, block, `product=${product}`];
    let settings: Record<string, unknown> = {};
    try {
      const v: unknown = JSON.parse(attr(n, "data-settings") || "{}");
      if (v && typeof v === "object" && !Array.isArray(v)) settings = v as Record<string, unknown>;
    } catch {
      settings = {};
    }
    let count = 0;
    for (const [k, v] of Object.entries(settings)) {
      const val = String(v);
      if (count >= 8 || !/^[a-z][a-z0-9_]{0,30}$/.test(k) || k === "product" || k === "style") continue;
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(val) && !/^-?[0-9]{1,7}$/.test(val)) continue;
      parts.push(`${k}=${val}`);
      count++;
    }
    const st = styleName(attr(n, "data-style"));
    if (st) parts.push(`style=${st}`);
    return parts.join(" ");
  }

  /** 囲みの値に使える文字（選択肢は英小文字・数字・ハイフン。説明・題は " と改行を外す） */
  const word = (v: string) => (/^[a-z0-9-]{1,30}$/.test(v) ? v : "");
  const quoted = (v: string) => v.replace(/["\n\r]/g, "").replace(/\s+/g, " ").trim().slice(0, 200);
  const LAYOUT = /^(group|columns|column|cover|media|gallery|accordion|grid|tabs|tab|text)$/;
  /** 囲みの中身を持つ要素（カバー・画像と文・アコーディオンは中の欄、ほかは自分） */
  function slotOf(c: MdNode, kind: string): MdNode {
    const cls = kind === "cover" ? "banto-cover__inner" : kind === "media" ? "banto-media__body" : kind === "accordion" ? "banto-accordion__body" : kind === "tab" ? "banto-tab__body" : "";
    if (!cls) return c;
    return Array.from(c.childNodes).find((x) => x.nodeType === 1 && (" " + attr(x, "class") + " ").includes(` ${cls} `)) ?? { nodeType: 1, nodeName: "DIV", childNodes: [], textContent: "" };
  }
  /**
   * レイアウトの囲み → 「::: 名前 値…」・中身・「:::」（src/pages/layout.ts）。外側ほど : を多く書く（意味は同じ、読みやすさのため）。
   * heights に自分の高さ（中の囲みの段の数 + 1）を足す
   */
  function layout(c: MdNode, kind: string, out: string[], heights: number[]): void {
    const parts = [kind];
    // 選択肢の値（どの囲みにどの鍵があるかは変換が決める。ここは data-* にあるものをそのまま書く）
    for (const k of ["bg", "pad", "ratio", "valign", "height", "overlay", "align", "focus", "side", "cols", "icon", "open", "style"]) {
      const v = word(attr(c, `data-${k}`));
      if (v) parts.push(`${k}=${v}`);
    }
    const image = attr(c, "data-image").trim();
    if (image && !/[\s"<>()]/.test(image)) parts.push(`image=${image}`);
    const alt = quoted(attr(c, "data-alt"));
    if (alt) parts.push(`alt="${alt}"`);
    const inner: string[] = [];
    const hs: number[] = [];
    if (kind === "gallery") {
      const walk = (x: MdNode) => {
        for (const y of Array.from(x.childNodes)) {
          if (y.nodeType !== 1) continue;
          if (y.nodeName.toUpperCase() === "IMG") {
            const src = attr(y, "src").trim();
            if (src && !/[\s()<>]/.test(src)) inner.push(`![${escapeText(attr(y, "alt").replace(/[\s ]+/g, " "), false)}](${src})`);
          } else walk(y);
        }
      };
      walk(c);
    } else {
      if (kind === "accordion" || kind === "tab") {
        const tcls = kind === "tab" ? " banto-tab__title " : " banto-accordion__title ";
        const t = Array.from(c.childNodes).find((x) => x.nodeType === 1 && (" " + attr(x, "class") + " ").includes(tcls));
        const title = quoted(t?.textContent ?? "");
        if (title) parts.push(`title="${title}"`);
      }
      blocks(slotOf(c, kind), inner, hs);
    }
    const h = 1 + Math.max(0, ...hs);
    heights.push(h);
    const fence = ":".repeat(2 + h);
    out.push([`${fence} ${parts.join(" ")}`, ...(inner.length ? [inner.join(kind === "gallery" ? "\n" : "\n\n")] : []), fence].join("\n"));
  }

  /** 塊（段落・見出し・…）を順に Markdown にする。インラインの並びは 1 つの段落にまとめる */
  function blocks(n: MdNode, out: string[], heights: number[] = []): void {
    let run: MdNode[] = [];
    const flush = () => {
      const p = paragraph(run.map((c) => inline(c, false)).join(""));
      if (p) out.push(p);
      run = [];
    };
    for (const c of Array.from(n.childNodes)) {
      const tag = c.nodeType === 1 ? c.nodeName.toUpperCase() : "";
      if (!tag || !BLOCK.test(tag)) {
        run.push(c);
        continue;
      }
      flush();
      // レイアウトの囲みとスペーサー（src/pages/layout.ts）
      const kind = attr(c, "data-banto-block");
      // 見せる相手の囲み（0097）: 「::: audience id=… title="…"」・中身・「:::」
      if (kind === "audience") {
        const body = Array.from(c.childNodes).find((x) => x.nodeType === 1 && (" " + attr(x, "class") + " ").includes(" banto-audience__body ")) ?? { nodeType: 1, nodeName: "DIV", childNodes: [], textContent: "" };
        const inner: string[] = [];
        const hs: number[] = [];
        blocks(body, inner, hs);
        const h = 1 + Math.max(0, ...hs);
        heights.push(h);
        const fence = ":".repeat(2 + h);
        const id = attr(c, "data-id").trim().toLowerCase();
        const title = quoted(attr(c, "data-title"));
        const open = `${fence} audience${/^[0-9a-f-]{36}$/.test(id) ? ` id=${id}` : ""}${title ? ` title="${title}"` : ""}`;
        out.push([open, ...(inner.length ? [inner.join("\n\n")] : []), fence].join("\n"));
        continue;
      }
      if (LAYOUT.test(kind)) {
        layout(c, kind, out, heights);
        continue;
      }
      // お店のブロック（src/pages/shop-blocks.ts）: data-kind と data-attrs から 1 行に戻す（値の形はサーバーが描くときにも確かめる）
      if (kind === "shop") {
        const k = attr(c, "data-kind");
        if (!/^(search|categories|card|product|icon|date|embed|video|current|toc|stores|include)$/.test(k)) continue;
        let o: Record<string, unknown> = {};
        try {
          const v: unknown = JSON.parse(attr(c, "data-attrs") || "{}");
          if (v && typeof v === "object" && !Array.isArray(v)) o = v as Record<string, unknown>;
        } catch {
          o = {};
        }
        const parts = [k];
        for (const [key, raw] of Object.entries(o)) {
          if (!/^[a-z]{1,20}$/.test(key) || typeof raw !== "string" || raw === "") continue;
          // 既定の値は書かない（src/pages/shop-blocks.ts の def と同じ）
          if ((key === "size" && raw === "m") || (key === "tone" && raw === "text") || (key === "layout" && raw === "list") || (key === "of" && raw === "published") || (key === "format" && raw === "date") || ((key === "autoplay" || key === "loop") && raw === "0") || (key === "controls" && raw === "1") || (key === "levels" && raw === "3") || (key === "tryon" && raw === "0")) continue;
          if (key === "placeholder" || key === "label" || key === "title") parts.push(`${key}="${quoted(raw).slice(0, 60)}"`);
          else if (key === "url" || key === "src" || key === "poster") parts.push(`${key}="${raw.replace(/["\n\r]/g, "").slice(0, 300)}"`);
          // 商品の独自項目（show=…,field:<key>）の「:」も通す
          else if (/^[a-z0-9][a-z0-9,/_:-]{0,200}$/.test(raw)) parts.push(`${key}=${raw}`);
        }
        out.push(`::: ${parts.join(" ")}`);
        continue;
      }
      if (kind === "spacer") {
        const size = word(attr(c, "data-size"));
        out.push(`::: spacer${size ? ` size=${size}` : ""}`);
        continue;
      }
      // 商品を並べる・ボタンのブロック（src/pages/blocks.ts と同じ 1 行の形に戻す）
      if (tag === "DIV" && attr(c, "data-banto-block") === "app") {
        const line = appLine(c);
        if (line) out.push(line);
        continue;
      }
      if (tag === "DIV" && attr(c, "data-banto-block") === "articles") {
        const line = articlesLine(c);
        if (line) out.push(line);
        continue;
      }
      if (tag === "DIV" && attr(c, "data-banto-block") === "products") {
        const line = productsLine(c);
        if (line) out.push(line);
        continue;
      }
      if (tag === "P" && /(^|\s)banto-button(\s|$)/.test(attr(c, "class"))) {
        const a = Array.from(c.childNodes).find((x) => x.nodeType === 1 && x.nodeName.toUpperCase() === "A");
        const href = a ? attr(a, "href").trim() : "";
        const text = (a?.textContent ?? "").replace(/[\s ]+/g, " ").replace(/[[\]]/g, "").trim().slice(0, 100);
        const bst = styleName(attr(c, "data-style"));
        if (text && href && !/[\s()<>]/.test(href)) out.push(`::: button ${bst ? `style=${bst} ` : ""}[${text}](${href})`);
        else if (text) out.push(paragraph(escapeText(text, false)));
        continue;
      }
      if (/^H[1-6]$/.test(tag)) {
        // 見出しはもともと太いので、中の太字は外す（ブラウザは太字のまま見出しにすることがある）
        // 見出しの中の改行（Shift + Enter）は、行の末尾の「\」で次の行に続ける（4 行まで。src/pages/markdown.ts）
        const text = Array.from(c.childNodes, (x) => inline(x, false))
          .join("")
          .replace(/(?<!\\)\*\*/g, "")
          .split("\n")
          .map((x) => x.replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .slice(0, 4)
          .join(" \\\n");
        // h1・h2 は ##、h3 は ###、それより下は ####（変換は # を h2 にするため、h1 は使わない）
        if (text) out.push(`${tag === "H1" || tag === "H2" ? "##" : tag === "H3" ? "###" : "####"} ${text}`);
      } else if (tag === "UL" || tag === "OL") {
        const items: string[] = [];
        listItems(c, tag === "OL", items);
        if (items.length) out.push(items.join("\n"));
      } else if (tag === "BLOCKQUOTE") {
        const inner: string[] = [];
        blocks(c, inner);
        // 引用の中は段落だけ（変換と同じ）。行の頭に > を付ける
        const text = inner.join("\n\n").replace(/^(?:#{2,4}|-|\d+\.) /gm, "");
        if (text) out.push(text.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n"));
      } else if (tag === "HR") {
        out.push("---");
      } else if (tag === "TABLE") {
        const t = table(c);
        if (t) out.push(t);
      } else {
        // P・DIV・PRE・LI だけが残った・FIGURE など: 中に塊があれば塊ごとに、無ければ 1 つの段落
        blocks(c, out);
      }
    }
    flush();
  }

  /** 編集の領域（contenteditable）→ 決まった書式 */
  function toMarkdown(root: MdNode): string {
    const out: string[] = [];
    blocks(root, out);
    return out.join("\n\n");
  }

  // ---------- 画面（ブラウザの中だけ） ----------
  interface El {
    value: string;
    innerHTML: string;
    hidden: boolean;
    textContent: string | null;
    childNodes: ArrayLike<MdNode>;
    nodeType: number;
    nodeName: string;
    getAttribute(k: string): string | null;
    setAttribute(k: string, v: string): void;
    addEventListener(t: string, f: (e: Ev) => void): void;
    querySelectorAll(s: string): ArrayLike<El>;
    focus(): void;
    classList: { toggle(c: string, on: boolean): void };
  }
  interface Ev {
    preventDefault(): void;
    target: El | null;
    clipboardData?: { getData(t: string): string } | null;
  }
  interface Doc {
    getElementById(id: string): El | null;
    execCommand(cmd: string, ui?: boolean, value?: string): boolean;
    createElement(tag: string): Box;
  }
  /** 画像にリンクを付けるときに触る節（見たままの画面の DOM） */
  interface Box {
    nodeName: string;
    nodeType: number;
    textContent: string | null;
    childNodes: ArrayLike<Box>;
    parentNode: Box | null;
    closest(sel: string): Box | null;
    getAttribute(k: string): string | null;
    setAttribute(k: string, v: string): void;
    removeAttribute(k: string): void;
    insertBefore(n: Box, ref: Box | null): void;
    appendChild(n: Box): void;
    removeChild(n: Box): void;
    contains(n: Box | null): boolean;
  }
  interface MountConfig {
    /** 本文を HTML にしてもらう先（…/pages/render） */
    render: string;
    t: Record<string, string>;
  }

  /**
   * 見たままの画面で、リンクを付けられる画像か。レイアウトのブロック（カバー・画像と文・ギャラリーなど、書式に戻すときに画像の
   * リンクを持たないもの）の中の画像と、文字も入ったリンク・書式の中のリンクの中の画像は選ばない（今までどおり文字のリンクの扱い）
   */
  function imagePickable(img: Box): boolean {
    if (img.nodeName.toUpperCase() !== "IMG") return false;
    if (img.closest("[data-banto-block],[contenteditable=false]")) return false;
    const a = img.closest("a");
    if (!a) return true;
    return img.parentNode === a && Array.from(a.childNodes).every((n) => n === img || (n.nodeType === 3 && !(n.textContent ?? "").trim()));
  }

  /** 画像のリンクを付ける・変える・外す（href が空なら外す）。何をしたかを返す */
  function setImageLink(doc: { createElement(tag: string): Box }, img: Box, href: string): "added" | "updated" | "removed" | "none" {
    const parent = img.parentNode;
    if (!parent) return "none";
    const a = parent.nodeName.toUpperCase() === "A" ? parent : null;
    if (!href) {
      if (!a || !a.parentNode) return "none";
      // 外す: 画像を <a> の外へ出して <a> を消す（<a> の中は画像だけ）
      a.parentNode.insertBefore(img, a);
      a.parentNode.removeChild(a);
      return "removed";
    }
    if (a) {
      a.setAttribute("href", href);
      return "updated";
    }
    const link = doc.createElement("a");
    link.setAttribute("href", href);
    parent.insertBefore(link, img);
    link.appendChild(img);
    return "added";
  }

  function mount(cfg: MountConfig): void {
    const g = globalThis as unknown as { document: Doc; Event: new (type: string, init?: { bubbles?: boolean }) => unknown; fetch: (u: string, i: unknown) => Promise<{ ok: boolean; json(): Promise<{ html?: string }> }>; prompt: (m: string, d: string) => string | null; FormData: new () => { append(k: string, v: string): void } };
    const doc = g.document;
    const ta = doc.getElementById("body");
    const ed = doc.getElementById("body-visual");
    const form = doc.getElementById("page-form");
    if (!ta || !ed || !form) return;
    let mode: "visual" | "markdown" = "markdown";
    const tabs = doc.getElementById("body-tabs");
    const setMode = (m: "visual" | "markdown") => {
      mode = m;
      ed.hidden = m !== "visual";
      ta.hidden = m === "visual";
      if (tabs)
        for (const b of Array.from(tabs.querySelectorAll("[data-mode]"))) {
          const on = b.getAttribute("data-mode") === m;
          b.setAttribute("aria-selected", String(on));
          // 選んでいる方を塗りのボタンにする
          b.classList.toggle("secondary", !on);
        }
    };
    const toVisual = () => {
      const fd = new g.FormData();
      fd.append("body", ta.value);
      return g.fetch(cfg.render, { method: "POST", body: fd, credentials: "same-origin", headers: { Accept: "application/json" } })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error("render"))))
        .then((j) => {
          ed.innerHTML = j.html ?? "";
          setMode("visual");
        });
    };
    if (tabs) {
      tabs.hidden = false;
      for (const b of Array.from(tabs.querySelectorAll("[data-mode]"))) {
        b.addEventListener("click", () => {
          const want = b.getAttribute("data-mode");
          if (want === mode) return;
          if (want === "markdown") {
            ta.value = toMarkdown(ed);
            setMode("markdown");
          } else void toVisual().catch(() => undefined);
        });
      }
    }
    // 最初は見たままで開く（サーバーが入れた HTML がそのまま使える）
    if (ed.getAttribute("data-ready") === "1") setMode("visual");
    // 保存・プレビューの前に Markdown に直す
    form.addEventListener("submit", () => {
      if (mode === "visual") ta.value = toMarkdown(ed);
    });
    // プレビュー（PAGE_BLOCKS_SCRIPT）が、送る前に本文を Markdown に直すための口
    (form as unknown as { bantoSync?: () => void }).bantoSync = () => {
      if (mode === "visual") ta.value = toMarkdown(ed);
    };
    // 貼り付けは文字だけ
    ed.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
      doc.execCommand("insertText", false, text);
    });
    ed.addEventListener("drop", (e) => e.preventDefault());
    // 画像を押すと選んだ印を付ける（「リンク」のボタンがその画像にリンクを付ける。ブラウザは画像を文字の選択にしてくれないことがあるため）
    let picked: Box | null = null;
    const pick = (img: Box | null) => {
      if (picked) picked.removeAttribute("data-picked");
      picked = img;
      if (img) img.setAttribute("data-picked", "1");
    };
    ed.addEventListener("click", (e) => {
      const t = e.target as unknown as Box | null;
      pick(t && imagePickable(t) ? t : null);
    });
    ed.addEventListener("keydown", () => pick(null));
    /** 選んだ画像のリンクを付ける・変える・外す（空にすると外す）。画像を選んでいなければ false */
    const linkPicked = (ask: string): boolean => {
      const img = picked;
      if (!img || !(ed as unknown as Box).contains(img) || !img.parentNode || !imagePickable(img)) return false;
      const a = img.parentNode.nodeName.toUpperCase() === "A" ? img.parentNode : null;
      const u = g.prompt(cfg.t["image_link"] ?? ask, a?.getAttribute("href") ?? "https://");
      if (u === null) return true;
      const href = u.replace(/[\s()<>"]/g, "");
      const done = setImageLink(doc, img, href === "https://" ? "" : href);
      pick(null);
      // 変えたことを知らせる（保存せずに離れるときの確認・横のプレビューの描き直しは input で動く）
      if (done !== "none") (ed as unknown as { dispatchEvent(e: unknown): boolean }).dispatchEvent(new g.Event("input", { bubbles: true }));
      return true;
    };
    const run = (cmd: string, value?: string) => {
      ed.focus();
      doc.execCommand(cmd, false, value);
    };
    // 書式のボタン（Markdown のときは今までどおり記号を入れる。そちらは別のスクリプト）
    for (const b of Array.from(doc.getElementById("page-form")!.querySelectorAll("[data-md]"))) {
      b.addEventListener("click", (e) => {
        if (mode !== "visual") return;
        e.preventDefault();
        const k = b.getAttribute("data-md");
        if (k === "h2") run("formatBlock", "<h2>");
        else if (k === "h3") run("formatBlock", "<h3>");
        else if (k === "p") run("formatBlock", "<p>");
        else if (k === "b") run("bold");
        else if (k === "i") run("italic");
        else if (k === "ul") run("insertUnorderedList");
        else if (k === "ol") run("insertOrderedList");
        else if (k === "q") run("formatBlock", "<blockquote>");
        else if (k === "hr") run("insertHorizontalRule");
        else if (k === "table") run("insertHTML", `<table><thead><tr><th>${cfg.t["cell"] ?? ""}</th><th>${cfg.t["cell"] ?? ""}</th></tr></thead><tbody><tr><td>${cfg.t["cell"] ?? ""}</td><td>${cfg.t["cell"] ?? ""}</td></tr></tbody></table><p><br></p>`);
        else if (k === "link") {
          if (linkPicked(b.getAttribute("data-ask") ?? "URL")) return;
          const u = g.prompt(b.getAttribute("data-ask") ?? "URL", "https://");
          if (u) run("createLink", u.replace(/[\s()<>"]/g, ""));
        }
      });
    }
    // 画像を置いたら、見たままのときはその場所に入れる（Markdown のときは別のスクリプトが ![](URL) を入れる）
    (globalThis as unknown as { bantoPageImage?: (url: string) => boolean }).bantoPageImage = (url: string) => {
      if (mode !== "visual") return false;
      run("insertImage", url.replace(/[\s()<>"]/g, ""));
      return true;
    };
  }

  return { toMarkdown, mount, imagePickable, setImageLink };
}
