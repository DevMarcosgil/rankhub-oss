// Google Sheets adapter for the Flows `google.sheets` node (n8n parity Wave 3).
// Auth: the workspace's EXISTING Google connection (src/integrations/google.js accessToken via
// src/integrations/sheets.js sheetsClient) — the same connection Books sync rides. No new
// credential path is created here. A flow graph may carry a `credential_ref` (a NAME only,
// never a secret); resolution today is the workspace Google connection, and the ref is echoed
// in node output metadata so the parity Wave 1 credential-binding model can bind it later.
//
// Row semantics mirror n8n's Google Sheets node: the first row of a sheet is the header row
// and its cells are the item keys; reads return one item per data row; appends/updates align
// item fields to the sheet's header order (fields with no matching header are not written).

import { sheetsClient, quoteTab, colLetter } from '../integrations/sheets.js';

// values matrix (array of string rows) -> { headers, items } using header-row semantics.
export function valuesToItems(values) {
  const rows = Array.isArray(values) ? values : [];
  if (!rows.length) return { headers: [], items: [] };
  const seen = new Map();
  const headers = (rows[0] || []).map((h, i) => {
    const base = String(h ?? '').trim() === '' ? `column_${i + 1}` : String(h);
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}_${n}`;
  });
  const items = [];
  for (const row of rows.slice(1)) {
    const cells = Array.isArray(row) ? row : [];
    if (cells.every((c) => String(c ?? '').trim() === '')) continue;
    const json = {};
    headers.forEach((h, i) => { json[h] = cells[i] ?? ''; });
    items.push(json);
  }
  return { headers, items };
}

// items -> values matrix aligned to `headers` (sheet order). When the sheet has no header row
// yet, headers are derived from the items' keys in first-seen order. Item fields that have no
// matching header are dropped (n8n autoMap behaviour); objects are JSON-encoded.
export function itemsToRows(items, headers) {
  const list = Array.isArray(items) ? items : [];
  let eff = Array.isArray(headers) ? [...headers] : [];
  if (!eff.length) {
    for (const it of list) {
      for (const k of Object.keys(it || {})) {
        if (!eff.includes(k)) eff.push(k);
      }
    }
  }
  const rows = list.map((it) => eff.map((h) => {
    const v = it ? it[h] : undefined;
    if (v === undefined || v === null) return '';
    if (typeof v === 'object') return JSON.stringify(v);
    return v;
  }));
  return { headers: eff, rows };
}

function sheetNotFound(sheetName) {
  const err = new Error(`google_sheets_sheet_not_found: Unable to parse range: '${sheetName}'`);
  err.code = 'GOOGLE_SHEETS_SHEET_NOT_FOUND';
  err.status = 400;
  return err;
}

function withTab(range, sheetName) {
  const r = String(range || '').trim();
  if (!r) return quoteTab(sheetName);
  if (r.includes('!') || r.startsWith("'")) return r;
  return `${quoteTab(sheetName)}!${r}`;
}

// createGoogleSheetsAdapter({ http, token, clientFor }):
//   http/token are pass-throughs to sheetsClient (tests inject a mocked Sheets API this way).
//   clientFor(workspaceId) may return a prebuilt client (tests/observability); when it returns
//   undefined the default sheetsClient for that workspace is used.
// forScope(scope, credentialRef) resolves the runtime ops object for one execution scope.
export function createGoogleSheetsAdapter({ http = fetch, token, clientFor } = {}) {
  return {
    async forScope(scope, credentialRef = null) {
      const workspaceId = scope?.workspaceId;
      const client = (typeof clientFor === 'function' ? clientFor(workspaceId) : undefined)
        || sheetsClient({ workspaceId, http, token });

      async function requireSheet(spreadsheetId, sheetName) {
        const { tabs } = await client.tabs(spreadsheetId);
        if (!tabs.includes(sheetName)) throw sheetNotFound(sheetName);
        return tabs;
      }

      const ops = {
        credential_ref: credentialRef || null,
        connection: 'workspace_google',

        async read({ spreadsheetId, sheetName, range = null }) {
          await requireSheet(spreadsheetId, sheetName);
          const values = await client.getValues(spreadsheetId, withTab(range, sheetName));
          const { headers, items } = valuesToItems(values);
          return { spreadsheet_id: spreadsheetId, sheet_name: sheetName, headers, items };
        },

        async append({ spreadsheetId, sheetName, items, valueInputOption = 'USER_ENTERED' }) {
          await requireSheet(spreadsheetId, sheetName);
          const head = await client.getValues(spreadsheetId, `${quoteTab(sheetName)}!A1:ZZ1`);
          const existingHeaders = (head[0] || []).map((h) => String(h ?? ''));
          const { headers, rows } = itemsToRows(items, existingHeaders);
          if (!rows.length) {
            return { spreadsheet_id: spreadsheetId, sheet_name: sheetName, headers, appended_rows: 0 };
          }
          await client.appendRows(spreadsheetId, sheetName, rows, valueInputOption);
          return { spreadsheet_id: spreadsheetId, sheet_name: sheetName, headers, appended_rows: rows.length };
        },

        async update({ spreadsheetId, sheetName, keyColumn, items, valueInputOption = 'USER_ENTERED', upsert = false }) {
          await requireSheet(spreadsheetId, sheetName);
          const values = await client.getValues(spreadsheetId, quoteTab(sheetName));
          const headers = (values[0] || []).map((h) => String(h ?? ''));
          const keyIdx = headers.indexOf(keyColumn);
          if (keyIdx < 0) {
            const err = new Error(`google_sheets_key_column_not_found:${keyColumn}`);
            err.code = 'GOOGLE_SHEETS_KEY_COLUMN_NOT_FOUND';
            err.status = 400;
            throw err;
          }
          const rowByKey = new Map();
          values.forEach((row, idx) => {
            if (idx === 0) return;
            const k = String(row?.[keyIdx] ?? '');
            if (k !== '' && !rowByKey.has(k)) rowByKey.set(k, idx);
          });
          let updated = 0;
          const unmatchedItems = [];
          const unmatchedKeys = [];
          for (const item of items || []) {
            const keyVal = item ? item[keyColumn] : undefined;
            const idx = keyVal === undefined || keyVal === null || String(keyVal) === ''
              ? undefined
              : rowByKey.get(String(keyVal));
            if (idx === undefined) {
              unmatchedItems.push(item);
              unmatchedKeys.push(keyVal === undefined || keyVal === null ? null : String(keyVal));
              continue;
            }
            const current = [...(values[idx] || [])];
            while (current.length < headers.length) current.push('');
            headers.forEach((h, hi) => {
              if (item && Object.prototype.hasOwnProperty.call(item, h)) {
                const v = item[h];
                current[hi] = v === undefined || v === null ? '' : (typeof v === 'object' ? JSON.stringify(v) : v);
              }
            });
            const rowNum = idx + 1;
            await client.updateValues(
              spreadsheetId,
              `${quoteTab(sheetName)}!A${rowNum}:${colLetter(headers.length - 1)}${rowNum}`,
              [current],
              valueInputOption,
            );
            values[idx] = current;
            updated += 1;
          }
          let appended = 0;
          if (upsert && unmatchedItems.length) {
            const res = await ops.append({ spreadsheetId, sheetName, items: unmatchedItems, valueInputOption });
            appended = res.appended_rows;
          }
          return {
            spreadsheet_id: spreadsheetId,
            sheet_name: sheetName,
            updated_rows: updated,
            unmatched_keys: unmatchedKeys,
            appended_rows: appended,
          };
        },

        async clear({ spreadsheetId, sheetName, range = null, keepHeader = false }) {
          await requireSheet(spreadsheetId, sheetName);
          const target = range
            ? withTab(range, sheetName)
            : (keepHeader ? `${quoteTab(sheetName)}!A2:ZZ` : quoteTab(sheetName));
          await client.clearValues(spreadsheetId, target);
          return { spreadsheet_id: spreadsheetId, sheet_name: sheetName, cleared_range: target };
        },

        async createSpreadsheet({ title }) {
          const j = await client.createSpreadsheet(title);
          return {
            spreadsheet_id: j.spreadsheetId || null,
            title: j.properties?.title || String(title || ''),
            url: j.spreadsheetUrl || null,
          };
        },

        async createSheet({ spreadsheetId, sheetName }) {
          const j = await client.structure(spreadsheetId, [{ addSheet: { properties: { title: sheetName } } }]);
          const props = j?.replies?.[0]?.addSheet?.properties || {};
          return {
            spreadsheet_id: spreadsheetId,
            sheet_name: props.title || sheetName,
            sheet_id: props.sheetId ?? null,
            created: true,
          };
        },
      };
      return ops;
    },
  };
}
