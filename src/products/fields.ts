/**
 * カスタム項目（WooCommerce の ACF 相当の「器」。docs/knowledge/08-woo-migration.md）。
 * 項目の定義は shops.settings.product_fields、値は products.attributes（0008_catalog.sql）。
 * 宣言して入力する形までで、任意のコードは動かさない。表示はテーマ、利用はモジュールが決める。
 */
import { shopImageUrl } from "../pages/markdown";
/** image: 画像の URL（このショップの画像の置き場のものだけ。メンテナの決定 2026-11-05、src/routes/admin/field-image.tsx）。会員の項目には使わない */
export type FieldType = "text" | "textarea" | "number" | "url" | "select" | "image";
export const FIELD_TYPES: readonly FieldType[] = ["text", "textarea", "number", "url", "select", "image"];
/** WooCommerce のメタ（洗濯表示のフラグ・サイズ寸法など）を受け止められる数。管理画面の商品フォームが長くなるので、まとめ方は今後の課題 */
export const MAX_FIELDS = 150;
/** 項目の定義を AI 用 API で読み書きする（0145、docs/ai-access.md §19）。当たるまで口を出さない */
export const FIELD_DEFS_MIGRATION = "0145_api_field_definitions";
/** 商品の発売日（0146、products.released_at）。当たるまで欄を出さない・受け付けない */
export const RELEASED_AT_MIGRATION = "0146_product_released_at";
/** 発売日の前は買えない（Coming Soon）と商品の公開日（0148、publish_at・publish_scheduled_products） */
export const SALE_DATES_MIGRATION = "0148_product_sale_dates";
/** 店頭のみ（ネットでは買えない）商品の印（0149、products.store_only） */
export const STORE_ONLY_MIGRATION = "0149_product_store_only";
/** 検索用のキーワード（products.search_keywords、0163） */
export const SEARCH_KEYWORDS_MIGRATION = "0163_product_search_keywords";
/** 検索用のキーワードの長さの上限（文字。DB の制約と同じ） */
export const SEARCH_KEYWORDS_MAX = 200;

export interface ProductField {
  /** 値の保存キー（英小文字・数字・アンダースコア、1〜40 文字） */
  key: string;
  label: string;
  type: FieldType;
  /** select の選択肢 */
  options?: string[];
  /** ストアフロントと公開 API に出すか（false なら管理画面と AI 用 API だけ） */
  public: boolean;
  /** 一覧のカードにも出すか（0121、公開の項目だけ。一覧が重くならないよう選んだものだけ） */
  card?: boolean;
  /** お店の一覧の絞り込みに使うか（0187、公開の選択肢の項目だけ。?filter.p.m.custom.<key>=） */
  filter?: boolean;
}

/** 一覧の絞り込みに使う項目（0187。定義で filter を付けた公開の選択肢の項目。DB の banto_attr_filter_keys と同じ決まり） */
export const filterFields = (fields: readonly ProductField[]): ProductField[] => fields.filter((f) => f.filter === true && f.public && f.type === "select");

const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
/** 前後の空白を落として n 文字（コードポイント）まで。DB の banto_field_defs_norm（0145）と同じ数え方（サロゲートの組を割らない） */
const clip = (s: string, n: number) => Array.from(s.trim()).slice(0, n).join("");

export function productFields(settings: Record<string, unknown> | null | undefined): ProductField[] {
  return fieldDefinitions((settings ?? {})["product_fields"]);
}

/**
 * 宣言型の項目定義の配列を読む（商品の product_fields と会員の customer_fields で共通。src/customers/fields.ts）。
 * 形の違う行・重なるキーは捨てる。public の既定は true（会員の項目は呼び手が false に倒す）
 */
export function fieldDefinitions(raw: unknown, opts: { publicDefault?: boolean } = {}): ProductField[] {
  if (!Array.isArray(raw)) return [];
  const out: ProductField[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const key = typeof o["key"] === "string" ? o["key"] : "";
    const type = o["type"] as FieldType;
    if (!KEY_RE.test(key) || !FIELD_TYPES.includes(type) || out.some((f) => f.key === key)) continue;
    const label = typeof o["label"] === "string" && o["label"].trim() ? clip(o["label"], 60) : key;
    const options = type === "select" && Array.isArray(o["options"]) ? o["options"].filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => clip(x, 60)).slice(0, 50) : undefined;
    const pub = opts.publicDefault === false ? o["public"] === true : o["public"] !== false;
    out.push({ key, label, type, ...(options ? { options } : {}), public: pub, ...(pub && o["card"] === true ? { card: true } : {}), ...(pub && type === "select" && o["filter"] === true ? { filter: true } : {}) });
    if (out.length >= MAX_FIELDS) break;
  }
  return out;
}

/**
 * 管理画面の項目定義フォーム → 定義の配列。1 行 1 項目で「キー | 表示名 | 種類 | 選択肢（/ 区切り）| 印」。印は private（非公開）か card（一覧のカードにも出す）。
 * 例: material | 素材 | text | | card
 *     origin | 原産国 | select | 日本/中国/ベトナム
 *     cost | 原価 | number | | private
 */
export function parseFieldDefinitions(input: string): ProductField[] {
  return productFields({ product_fields: parseFieldRows(input) });
}

/** 定義フォームの行 → 生の行（検査は fieldDefinitions が行う） */
export function parseFieldRows(input: string): Record<string, unknown>[] {
  return input
    .split(/\r?\n/)
    .map((line) => line.split("|").map((x) => x.trim()))
    .filter((cols) => cols[0])
    .map(([key, label, type, options, flag]) => {
      const flags = (flag ?? "").split(/[\s,]+/).filter(Boolean);
      return {
        key,
        label: label || key,
        type: (FIELD_TYPES as readonly string[]).includes(type ?? "") ? type : "text",
        options: options ? options.split("/") : undefined,
        public: !flags.includes("private"),
        ...(flags.includes("card") ? { card: true } : {}),
        ...(flags.includes("filter") ? { filter: true } : {}),
      };
    });
}

/** 選択肢を表の欄に出す形（fieldRowsFromForm は、欄がこのままなら元の配列を使う） */
export const optionsText = (options: readonly string[] | undefined): string => (options ?? []).join(", ");
/** 選択肢に区切りの文字を含むか（含めば、欄を編集すると分かれる） */
export const optionsHaveSeparator = (options: readonly string[] | undefined): boolean => (options ?? []).some((o) => /[,、\n]/.test(o));

/**
 * 欄の文字が表示したときのままか。<input type="text"> はブラウザが値から改行を落とすので、両方から改行を除いて比べる
 * （改行を含む選択肢も、触っていなければ元の配列のまま）
 */
const sameOptionsText = (sent: string, shown: string): boolean => sent.replace(/[\r\n]/g, "") === shown.replace(/[\r\n]/g, "");

function originalOptions(raw: string | undefined): string[] | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
  } catch {
    return null;
  }
}

/** 表の「公開」の欄の値（商品だけ。会員の項目はお客様の画面に出さない） */
export type FieldVisibility = "public" | "card" | "private";
export const fieldVisibility = (f: ProductField): FieldVisibility => (!f.public ? "private" : f.card ? "card" : "public");

/**
 * 管理画面の項目の表（メンテナの決定 2026-11-08「独自項目は表で決める」）→ 生の行（検査は fieldDefinitions）と、受け付けない行。
 * 行ごとの欄は f_key_<n>（新しい行だけ。今ある行の鍵は f_orig_<n> で固定。鍵を変えると入力済みの値と切れるため）・f_label_<n>・f_type_<n>・
 * f_options_<n>（「,」「、」か改行で区切る。今ある行は表示したときの配列を f_options_orig_<n> に JSON で持ち、欄の文字が表示したときのままなら
 * 元の配列を使う。区切りの文字を含む選択肢（WooCommerce から取り込んだ「A, B」など）が、触っていないのに分かれて、商品の値が選択肢から外れないように）・
 * f_vis_<n>・f_del_<n>。鍵も表示名も空の行は飛ばす。形の違う鍵・重なる鍵は invalid に入れ、呼び手は保存しない
 */
export function fieldRowsFromForm(form: Record<string, string | undefined>): { rows: Record<string, unknown>[]; invalid: string[] } {
  const n = Math.min(Number.parseInt(form["f_n"] ?? "0", 10) || 0, MAX_FIELDS + 20);
  const rows: Record<string, unknown>[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < n; i++) {
    if (form[`f_del_${i}`] === "on") continue;
    const key = (form[`f_orig_${i}`] ?? form[`f_key_${i}`] ?? "").trim();
    const label = (form[`f_label_${i}`] ?? "").trim();
    if (!key && !label) continue;
    if (!KEY_RE.test(key) || seen.has(key)) {
      invalid.push(key || label);
      continue;
    }
    seen.add(key);
    const type = form[`f_type_${i}`] ?? "text";
    const vis = form[`f_vis_${i}`];
    const text = form[`f_options_${i}`] ?? "";
    const before = originalOptions(form[`f_options_orig_${i}`]);
    const options = before && sameOptionsText(text, optionsText(before)) ? before : text.split(/[,、\n]/).map((x) => x.trim()).filter(Boolean);
    rows.push({
      key,
      label: label || key,
      type: (FIELD_TYPES as readonly string[]).includes(type) ? type : "text",
      ...(options.length ? { options } : {}),
      public: vis !== "private",
      ...(vis === "card" ? { card: true } : {}),
      // 絞り込みに使う（0187）。公開の選択肢の項目だけ（fieldDefinitions も同じ決まりで落とす）
      ...(form[`f_filter_${i}`] === "on" && type === "select" && vis !== "private" ? { filter: true } : {}),
    });
  }
  return { rows, invalid };
}

export function formatFieldDefinitions(fields: ProductField[]): string {
  return fields.map((f) => [f.key, f.label, f.type, (f.options ?? []).join("/"), f.public ? [f.card ? "card" : "", f.filter ? "filter" : ""].filter(Boolean).join(" ") : "private"].join(" | ").replace(/( \| )+$/, "")).join("\n");
}

/** 入力値（管理画面のフォーム or API）→ 保存する値。定義に無いキーと、型に合わない値は捨てる。image はこのショップの画像の置き場（mediaBase）のものだけ */
export function cleanAttributes(fields: ProductField[], input: Record<string, unknown>, mediaBase?: string): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const f of fields) {
    const v = input[f.key];
    if (v === undefined || v === null || v === "") continue;
    if (f.type === "number") {
      const n = typeof v === "number" ? v : Number(String(v).trim());
      if (Number.isFinite(n)) out[f.key] = n;
      continue;
    }
    const s = String(v).trim().slice(0, f.type === "textarea" ? 500 : 200);
    if (!s) continue;
    if (f.type === "url" && !/^https?:\/\//.test(s)) continue;
    if (f.type === "image") {
      const img = shopImageUrl(String(v), mediaBase);
      if (img) out[f.key] = img;
      continue;
    }
    if (f.type === "select" && !(f.options ?? []).includes(s)) continue;
    out[f.key] = s;
  }
  return out;
}

/** 一覧のカードに出す項目（0121。定義で card を付けた公開の項目で、値のあるもの。順は定義の順） */
export function cardAttributes(fields: ProductField[], values: Record<string, unknown> | null | undefined): { key: string; label: string; type: FieldType; value: string | number }[] {
  return publicAttributes(fields.filter((f) => f.card), values);
}

/** 公開してよい項目だけ、表示名つきで返す（ストアフロント・公開 API 用） */
export function publicAttributes(fields: ProductField[], values: Record<string, unknown> | null | undefined): { key: string; label: string; type: FieldType; value: string | number }[] {
  const v = values ?? {};
  return fields.filter((f) => f.public && (typeof v[f.key] === "string" || typeof v[f.key] === "number")).map((f) => ({ key: f.key, label: f.label, type: f.type, value: v[f.key] as string | number }));
}
