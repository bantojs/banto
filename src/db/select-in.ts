import type { DbClient, Row } from "./client";

/**
 * ショップの中で、列の値が ids のどれかの行だけを読む（in.(…) を 250 個ずつ、並列に）。
 * 「ショップ全体を読んでから探す」をやめるための部品（PostgREST の 1 回 1,000 行で欠けるため。docs/knowledge/02-decisions.md 2026-10-26）
 */
export async function selectIn<T extends Row>(db: DbClient, table: string, columns: string, shopId: string, col: string, ids: readonly string[]): Promise<T[]> {
  const unique = [...new Set(ids)];
  const parts: string[][] = [];
  for (let i = 0; i < unique.length; i += 250) parts.push(unique.slice(i, i + 250));
  return (await Promise.all(parts.map((part) => db.from<T>(table).select(columns, { eq: { shop_id: shopId }, in: { [col]: part } })))).flat();
}

/** PostgREST（Supabase 既定）が 1 回に返す行の上限 */
const PAGE_ROWS = 1000;

/**
 * selectIn と同じだが、250 個の ids に 1,000 行を超えて当たる表（注文の明細など）のために、
 * 上限に届いた回は ids を半分に分けて読み直す（1 回の応答で黙って欠けないように）。
 * offset で回さないのは、明細に並びの列が無く、id（uuid）の順だと注文の中の行の順が崩れるため。
 * 1 つの id だけで上限に届いたときだけ id の順に 1,000 行ずつ読む
 */
export async function selectInPaged<T extends Row>(db: DbClient, table: string, columns: string, shopId: string, col: string, ids: readonly string[]): Promise<T[]> {
  const unique = [...new Set(ids)];
  const read = async (part: readonly string[]): Promise<T[]> => {
    const rows = await db.from<T>(table).select(columns, { eq: { shop_id: shopId }, in: { [col]: part } });
    if (rows.length < PAGE_ROWS) return rows;
    if (part.length > 1) {
      const mid = Math.ceil(part.length / 2);
      return (await Promise.all([read(part.slice(0, mid)), read(part.slice(mid))])).flat();
    }
    const out: T[] = [];
    for (let offset = 0; ; offset += PAGE_ROWS) {
      const page = await db.from<T>(table).select(columns, { eq: { shop_id: shopId }, in: { [col]: part }, order: "id.asc", limit: PAGE_ROWS, offset });
      out.push(...page);
      if (page.length < PAGE_ROWS) return out;
    }
  };
  const parts: string[][] = [];
  for (let i = 0; i < unique.length; i += 250) parts.push(unique.slice(i, i + 250));
  return (await Promise.all(parts.map(read))).flat();
}
