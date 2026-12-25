import { createHash } from 'node:crypto';

// Commit 33e5cd17 shipped on the campaign branch before 5ae3ad5 specified
// InnoDB explicitly and split 771's column additions for MySQL. Keep both
// sides pinned. A reviewed old checksum alone cannot bless future edits.
// Each entry contains the main LF checksum, then the earlier LF and CRLF ones.
const pairs = new Map([
  ['741_stripe_checkout.sql',[
    'e1d3c8e324559e79621e2ba29c607a5acecc2951a346d85899ce386772976497',
    'afe41188932c75df4cf5407fd95006c7a4da28255f8ef594fc000b66d9ba900b',
    'b81a82aa30ecf4ee71350c1219e6d5a2f39be17809c7c0a577e2a44241eec522',
  ]],
  ['752_monthly_market_reports.sql',[
    '27820fdf72d3c3717a652bd44e907d6381103c8c7c9e45e86b393c800ae7ee80',
    '5d536f8b3816eab6e17c47003fdfc75092477bfe3fb8e621c531830ef3ddaa68',
    'bb019d45451cae5d80e833cb3503da7d73d2bd5fd3037317901ae48a8ffc4148',
  ]],
  ['759_twilio_voice_bridge.sql',[
    'e1d5f6b93b5a2b5c7fd8e4b35b98a50b5e56c11e84e8cd80ff64a02a7e2c884e',
    '79f08ceb558079777c0c4acda5f046acdb42cf9b434808eac97f9eff29337630',
    '16fdd7ee697c379c91b336b4940fd1a1023ca203cd44bd5be8cd1e0fd51922a3',
  ]],
  ['766_agency_launch.sql',[
    'c97868aadbd165b3017a152a2ba3cc51021a893d8f5f2c1805de61f6c24a11c5',
    '12b9e50bb77772aa3aa1831616f6f4bc18587cf6c4942a41f18820f61f43d8cd',
    'ae9bfb2b40eb210d4711536217b4dc628caa8324a1e53d9195c818b28931fa0c',
  ]],
  ['771_license_filing_cycles.sql',[
    '0429df998c39791bc993b369dc61bba696b7ecf74296dbb3f55455ed6fe6ed73',
    '0079a4188983d765126b346d48487fd00bf3225502c87eb2587840eecaf8798a',
    '9a4089b567fb976f1c4a821ef8d9b0eebcd9e76d918b442c2aec8303ccf9d2ac',
  ]],
]);

export async function matchesCampaignSchema(name,sql,recorded,run) {
  const pair = pairs.get(name);
  if (!pair || !pair.slice(1).includes(recorded)) return false;
  const text = sql.replace(/\r\n/g,'\n');
  if (createHash('sha256').update(text).digest('hex')!==pair[0]) return false;

  if (name!=='771_license_filing_cycles.sql') {
    const names = [...text.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) /g)].map(m=>m[1]);
    if (!names.length) return false;
    const rows = await run(`SELECT TABLE_NAME AS tableName,ENGINE AS engine FROM information_schema.TABLES
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?)`,[names]);
    return names.every(t=>rows.some(r=>r.tableName===t && r.engine==='InnoDB'));
  }

  // The old IF NOT EXISTS variant could have left an incompatible column.
  // Verify all twelve declarations including types, nullability and defaults.
  const rows = await run(`SELECT TABLE_NAME AS tableName,COLUMN_NAME AS columnName,COLUMN_TYPE AS columnType,
    IS_NULLABLE AS nullable,COLUMN_DEFAULT AS defaultValue FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('ros_business_licenses','ros_license_history')`);
  const columns = [...text.matchAll(/ALTER TABLE (\w+) ADD COLUMN (\w+) (.+?) (NOT NULL|NULL)(?: DEFAULT '([^']*)')?;/g)];
  return columns.length===12 && columns.every(([,table,column,type,nullable,value])=>{
    const row=rows.find(r=>r.tableName===table && r.columnName===column);
    if (!row || row.columnType.replace(/^tinyint\(\d+\)/,'tinyint')!==type.toLowerCase() ||
        row.nullable!==(nullable==='NULL'?'YES':'NO')) return false;
    // MariaDB returns quoted string defaults and the literal NULL, MySQL
    // returns unquoted strings and a null value.
    return value===undefined ? row.defaultValue===null || row.defaultValue==='NULL' :
      row.defaultValue===value || row.defaultValue==="'"+value+"'";
  });
}
