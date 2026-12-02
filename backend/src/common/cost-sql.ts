import { isCurrencyCode, normaliseCurrency } from './money';

/**
 * Spend summed in SQL, per currency (common/money.ts).
 *
 * Every table that adds up spend has a `costs` jsonb map, whole units per
 * currency, USD included. A sum is always of one currency's entry; two
 * currencies are never summed into one number. Every SUM over spend in
 * the codebase is built here: the guard test
 * (src/test/__tests__/cost-sums-and-caps.guard.spec.ts) fails when a new
 * `SUM(... totalCost)` appears anywhere else.
 *
 * `totalCost` units differ by table (dollars on runs, executions and
 * hosted calls; cents of USD on conversations and providers). `costs` is
 * whole units everywhere. A row written before it had a map, or by a path
 * that set only its dollars, is read as its USD column.
 */

/** What a table's totalCost is in: whole dollars, or cents of a dollar. */
export type LegacyUsdUnit = 'dollars' | 'cents';

/** A row's spend map, falling back to its USD column when the map is empty. */
export function costsExpr(alias: string, legacy: LegacyUsdUnit = 'dollars'): string {
  const a = quoteAlias(alias);
  const usd = legacy === 'cents' ? `(${a}."totalCost" / 100.0)` : `${a}."totalCost"`;
  return `(CASE WHEN COALESCE(${a}."costs", '{}'::jsonb) = '{}'::jsonb AND COALESCE(${a}."totalCost", 0) <> 0 THEN jsonb_build_object('USD', ${usd}) ELSE ${a}."costs" END)`;
}

/** SUM of one currency's spend over the rows, whole units of it, 0 when none. */
export function sumCostSql(alias: string, currency: string, legacy: LegacyUsdUnit = 'dollars'): string {
  const code = normaliseCurrency(currency);
  if (!isCurrencyCode(code)) throw new Error(`Not a currency code: ${currency}`);
  return `COALESCE(SUM((${costsExpr(alias, legacy)} ->> '${code}')::numeric), 0)`;
}

/** The currencies the rows spent in, one row per currency: select it AS "currency" with DISTINCT. */
export function currencyKeysSql(alias: string, legacy: LegacyUsdUnit = 'dollars'): string {
  return `jsonb_object_keys(${costsExpr(alias, legacy)})`;
}

/**
 * A lateral join that turns each row's map into (currency, amount) rows,
 * for a GROUP BY that sums each currency apart: `FROM t r ${eachCostSql('r')} e`
 * then `e.key` is the currency and `e.value::numeric` the amount.
 */
export function eachCostSql(alias: string, legacy: LegacyUsdUnit = 'dollars'): string {
  return `CROSS JOIN LATERAL jsonb_each_text(${costsExpr(alias, legacy)})`;
}

/** SUM of the amounts a lateral `eachCostSql` join yields, grouped by its currency. */
export function sumEachCostSql(each: string): string {
  return `SUM((${each}.value)::numeric)`;
}

/**
 * Whole maps summed per currency in one value: a jsonb object of
 * currency -> amount over the rows. For a GROUP BY that needs every
 * currency of each group without a column per currency.
 */
export function sumCostsJsonSql(alias: string, legacy: LegacyUsdUnit = 'dollars'): string {
  return `(SELECT COALESCE(jsonb_object_agg(k, s), '{}'::jsonb) FROM (SELECT e.key AS k, SUM(e.value::numeric) AS s FROM jsonb_array_elements(COALESCE(jsonb_agg(${costsExpr(alias, legacy)}), '[]'::jsonb)) AS m(v) CROSS JOIN LATERAL jsonb_each_text(m.v) AS e GROUP BY e.key) AS per)`;
}

/**
 * One atomic statement that adds a map ($1, jsonb) to a row's `costs`
 * ($2 is the row id), currency by currency, for counters that are grown in
 * place rather than saved from memory (a conversation, a provider).
 *
 * A row whose map is still empty (written before it had one) starts from
 * its USD column, cents of a dollar on both tables, so no backfill is
 * needed. Run it before the statement that grows `totalCost` by the same
 * call, so the start is what the row had before this call.
 */
export function addToCostsColumnSql(table: string): string {
  if (!/^[a-z_]+$/.test(table)) throw new Error(`Not a table: ${table}`);
  const usd = `(COALESCE("totalCost", 0)::numeric / 100.0)`;
  const start =
    `(CASE WHEN COALESCE("costs", '{}'::jsonb) = '{}'::jsonb AND ${usd} <> 0 ` +
    `THEN jsonb_build_object('USD', ROUND(${usd}, 10)) ELSE COALESCE("costs", '{}'::jsonb) END)`;
  return (
    `UPDATE "${table}" SET "costs" = (SELECT COALESCE(jsonb_object_agg(k, s), '{}'::jsonb) FROM (` +
    `SELECT k, ROUND(SUM(v), 10) AS s FROM (` +
    `SELECT key AS k, value::numeric AS v FROM jsonb_each_text(${start}) ` +
    `UNION ALL SELECT key, value::numeric FROM jsonb_each_text($1::jsonb)) AS x GROUP BY k) AS y) ` +
    `WHERE "id" = $2`
  );
}

function quoteAlias(alias: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error(`Not an alias: ${alias}`);
  return alias;
}
