// scripts/gates/rules/money.mjs - customer money is integer cents (AGENTS.md rule 13), in migrations after the cut.
// Flags money-named columns with a non-integer type, and *_cents columns that are not integers.
// Vendor costs kept in *_usd are exempt. Integer columns without _cents are not flagged (cannot tell dollars from counts).
const MONEY = /(^|_)(price|amount|total|fee|deposit|balance|payment|paid|due|cost)(_|$)/;
const NON_INTEGER = /^(DECIMAL|NUMERIC|FLOAT|DOUBLE|REAL)/;
const INTEGER = /^(BIGINT|INT|INTEGER|MEDIUMINT|SMALLINT)/;

export default function money(facts) {
  return facts.schema.columns
    .filter((c) => c.num > facts.cut && MONEY.test(c.name) && !c.name.endsWith('_usd'))
    .filter((c) => NON_INTEGER.test(c.type) || (c.name.endsWith('_cents') && !INTEGER.test(c.type)))
    .map((c) => ({
      rule: 'money',
      file: `migrations/${c.migration}`,
      line: 0,
      key: `money|${c.migration}|${c.table}.${c.name}`,
      msg: `${c.table}.${c.name} is ${c.type}; money is stored as integer cents`,
      fix: `use ${c.name.endsWith('_cents') ? c.name : `${c.name}_cents`} BIGINT NOT NULL DEFAULT 0`,
    }));
}
