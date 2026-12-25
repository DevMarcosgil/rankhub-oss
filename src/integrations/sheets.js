// Google Sheets + Drive (version only) client for the Roofing Books sync (src/field/sheet-sync.js).
// Auth: the workspace's existing Google connection (src/integrations/google.js accessToken). Its full `drive` scope is
// accepted by the Sheets API for values reads and writes, so no new scope or consent is needed.
// Every call is free (no paid API). Errors carry { status, retryable, retryAfterS } so the caller can back off:
// 429 and 5xx (and network failures) are retryable; 4xx are not. Error messages never include cell values.
import { accessToken } from './google.js';

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const DRIVE = 'https://www.googleapis.com/drive/v3/files';

export class SheetsError extends Error {
  constructor(message, { status = 0, retryable = false, retryAfterS = 0 } = {}) {
    super(message);
    this.status = status; this.retryable = retryable; this.retryAfterS = retryAfterS; this.sheets = true;
  }
}

// 'Tab name' -> "'Tab name'" (A1 notation; a quote inside the name is doubled).
export const quoteTab = title => `'${String(title).replace(/'/g, "''")}'`;
// 0-based column index -> A, B, ..., Z, AA, ...
export function colLetter(i) {
  let n = i + 1; let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

// client({ workspaceId, http, token }): token is an async () => string override (tests); default is accessToken().
export function sheetsClient({ workspaceId, http = fetch, token } = {}) {
  const getToken = token || (async () => {
    const t = await accessToken(workspaceId, { http });
    if (!t) throw new SheetsError('Google is not connected for this workspace (Traffic -> Get Started -> Connect Google).', { status: 401 });
    return t;
  });
  async function call(url, { method = 'GET', body } = {}) {
    const t = await getToken();
    let res;
    try {
      res = await http(url, { method, headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    } catch (e) {
      throw new SheetsError(`Google network error: ${String(e.message || e).slice(0, 120)}`, { retryable: true });
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const status = Number(res.status) || 0;
      const ra = Number(res.headers?.get?.('retry-after')) || 0;
      // Google's error message is about the request (quota, permission, range), never about cell contents.
      throw new SheetsError(`Google ${status}: ${String(json.error?.message || 'error').slice(0, 200)}`, { status, retryable: status === 429 || status >= 500, retryAfterS: ra });
    }
    return json;
  }
  return {
    // Drive file version: increases on every change to the sheet. One cheap call per minute tells whether to read.
    async version(fileId) {
      const j = await call(`${DRIVE}/${encodeURIComponent(fileId)}?fields=version,modifiedTime&supportsAllDrives=true`);
      return { version: String(j.version || ''), modifiedTime: j.modifiedTime || null };
    },
    async tabs(spreadsheetId) {
      const j = await call(`${SHEETS}/${encodeURIComponent(spreadsheetId)}?fields=properties.title,sheets.properties(title,sheetId)`);
      return { title: j.properties?.title || '', tabs: (j.sheets || []).map(s => s.properties?.title).filter(Boolean) };
    },
    // Whole tabs, formatted the way the sheet shows them (the same view Tally reads and compares against).
    async batchGet(spreadsheetId, titles) {
      if (!titles.length) return {};
      const u = new URL(`${SHEETS}/${encodeURIComponent(spreadsheetId)}/values:batchGet`);
      for (const t of titles) u.searchParams.append('ranges', quoteTab(t));
      u.searchParams.set('valueRenderOption', 'FORMATTED_VALUE');
      u.searchParams.set('majorDimension', 'ROWS');
      const j = await call(u.toString());
      const out = {};
      (j.valueRanges || []).forEach((vr, i) => { out[titles[i]] = (vr.values || []).map(r => r.map(c => (c == null ? '' : String(c)))); });
      return out;
    },
    // Data-validation rules (dropdowns) on the given A1 ranges: the spreadsheets.get(includeGridData) answer narrowed
    // to dataValidation, one entry per grid sheet touched. No cell value is asked for. Free.
    async validations(spreadsheetId, ranges) {
      if (!ranges.length) return [];
      const u = new URL(`${SHEETS}/${encodeURIComponent(spreadsheetId)}`);
      for (const r of ranges) u.searchParams.append('ranges', r);
      u.searchParams.set('includeGridData', 'true');
      u.searchParams.set('fields', 'sheets(properties.title,data(startRow,startColumn,rowData(values(dataValidation))))');
      const j = await call(u.toString());
      return (j.sheets || []).map(s => ({ title: s.properties?.title || '', data: s.data || [] }));
    },
    // Plain A1 ranges (a dropdown's source list such as Settings!A2:A20, or a row B1:Z1) -> { range: [values...] },
    // every cell of the range in row order.
    async getRanges(spreadsheetId, ranges) {
      if (!ranges.length) return {};
      const u = new URL(`${SHEETS}/${encodeURIComponent(spreadsheetId)}/values:batchGet`);
      for (const r of ranges) u.searchParams.append('ranges', r);
      u.searchParams.set('valueRenderOption', 'FORMATTED_VALUE');
      u.searchParams.set('majorDimension', 'ROWS');
      const j = await call(u.toString());
      const out = {};
      (j.valueRanges || []).forEach((vr, i) => { out[ranges[i]] = (vr.values || []).flatMap(r => r.map(c => (c == null ? '' : String(c)))); });
      return out;
    },
    // Tabs with their grid ids and sizes (books/bank-sheet: create a tab, grow it before writing past its last row).
    async sheetProps(spreadsheetId) {
      const j = await call(`${SHEETS}/${encodeURIComponent(spreadsheetId)}?fields=sheets.properties(title,sheetId,gridProperties(rowCount,columnCount))`);
      return (j.sheets || []).map((s) => ({ title: s.properties?.title || '', sheetId: Number(s.properties?.sheetId ?? 0), rowCount: Number(s.properties?.gridProperties?.rowCount || 0), columnCount: Number(s.properties?.gridProperties?.columnCount || 0) }));
    },
    // Structural requests (addSheet, appendDimension, setDataValidation, addProtectedRange, updateSheetProperties).
    async structure(spreadsheetId, requests) {
      if (!requests.length) return { replies: [] };
      return call(`${SHEETS}/${encodeURIComponent(spreadsheetId)}:batchUpdate`, { method: 'POST', body: { requests } });
    },
    // Workflow Google Sheets action (wave 2 lane 9): one row added under the last row of a tab. USER_ENTERED, INSERT_ROWS.
    async appendRow(spreadsheetId, tab, values) {
      const range = encodeURIComponent(`${quoteTab(tab)}!A1`);
      return call(`${SHEETS}/${encodeURIComponent(spreadsheetId)}/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, { method: 'POST', body: { values: [values] } });
    },
    // Batch R1 D-A3-065: several rows in one append, same options as appendRow.
    async appendRows(spreadsheetId, tab, rows, valueInputOption = 'USER_ENTERED') {
      if (!rows.length) return { updates: { updatedRows: 0 } };
      const range = encodeURIComponent(`${quoteTab(tab)}!A1`);
      return call(`${SHEETS}/${encodeURIComponent(spreadsheetId)}/values/${range}:append?valueInputOption=${valueInputOption === 'RAW' ? 'RAW' : 'USER_ENTERED'}&insertDataOption=INSERT_ROWS`, { method: 'POST', body: { values: rows } });
    },
    // Flows google.sheets node: one explicit A1 range read, formatted the way the sheet shows it.
    // Returns a rows matrix of strings (missing cells are ''), trailing empty rows/cells trimmed by the API.
    async getValues(spreadsheetId, range) {
      const j = await call(`${SHEETS}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS`);
      return (j.values || []).map(r => (r || []).map(c => (c == null ? '' : String(c))));
    },
    // Flows google.sheets node: write a values matrix at an explicit A1 range.
    async updateValues(spreadsheetId, range, values, valueInputOption = 'USER_ENTERED') {
      const opt = valueInputOption === 'RAW' ? 'RAW' : 'USER_ENTERED';
      return call(`${SHEETS}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=${opt}`, { method: 'PUT', body: { range, majorDimension: 'ROWS', values } });
    },
    // Flows google.sheets node: clear the values inside an A1 range (structure/rows stay).
    async clearValues(spreadsheetId, range) {
      return call(`${SHEETS}/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}:clear`, { method: 'POST', body: {} });
    },
    // Flows google.sheets node: create a new spreadsheet (lands in the connected account's Drive root).
    async createSpreadsheet(title) {
      return call(SHEETS, { method: 'POST', body: { properties: { title: String(title || 'Untitled Spreadsheet') } } });
    },
    // data: [{ range: "'Tab'!B12", values: [[...]] }]. USER_ENTERED like Tally: numbers and dates parse, formulas stay.
    async batchUpdate(spreadsheetId, data) {
      if (!data.length) return { totalUpdatedCells: 0 };
      return call(`${SHEETS}/${encodeURIComponent(spreadsheetId)}/values:batchUpdate`, { method: 'POST', body: { valueInputOption: 'USER_ENTERED', data } });
    },
  };
}
