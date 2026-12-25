// n8n Workflow JSON (v1/v2/v3 + LangChain) + .n8np Portable Bundle + MCP Tool Manifest Interoperability
// Supports:
//   - n8n workflow JSON import/export with v2/v3 parameter translation (Set assignments[], IF conditions[], LangChain Agent/Classifier)
//   - Honest flagging of unsupported community nodes as disabled human-review placeholders
//   - n8n 2.27+ .n8np portable bundle export/import
//   - n8n 2.49 / n8n-mcp style MCP tool manifest generation for active flows

const N8N_TO_RANKHUB_TYPE = Object.freeze({
  'n8n-nodes-base.manualTrigger': 'trigger.manual',
  'n8n-nodes-base.formTrigger': 'trigger.form',
  'n8n-nodes-base.splitInBatches': 'logic.loop_batches',
  'n8n-nodes-base.removeDuplicates': 'logic.remove_duplicates',
  'n8n-nodes-base.sort': 'logic.sort',
  'n8n-nodes-base.limit': 'logic.limit',
  'n8n-nodes-base.dateTime': 'logic.date_time',
  'n8n-nodes-base.summarize': 'logic.summarize',
  'n8n-nodes-base.crypto': 'logic.crypto',
  'n8n-nodes-base.respondToWebhook': 'logic.respond_to_webhook',
  '@n8n/n8n-nodes-langchain.informationExtractor': 'ai.extract_json',
  '@n8n/n8n-nodes-langchain.chainSummarization': 'ai.summarize',

  'n8n-nodes-base.start': 'trigger.manual',
  'n8n-nodes-base.webhook': 'trigger.webhook',
  'n8n-nodes-base.scheduleTrigger': 'trigger.schedule',
  'n8n-nodes-base.cron': 'trigger.schedule',
  'n8n-nodes-base.if': 'logic.if',
  'n8n-nodes-base.switch': 'logic.switch',
  'n8n-nodes-base.set': 'logic.set',
  'n8n-nodes-base.filter': 'logic.filter',
  'n8n-nodes-base.merge': 'logic.merge',
  'n8n-nodes-base.wait': 'logic.wait',
  'n8n-nodes-base.errorTrigger': 'logic.error_trigger',
  'n8n-nodes-base.code': 'logic.code',
  'n8n-nodes-base.function': 'logic.code',
  'n8n-nodes-base.functionItem': 'logic.code',
  'n8n-nodes-base.httpRequest': 'external.http_request',
  'n8n-nodes-base.googleSheets': 'google.sheets',
  'n8n-nodes-base.emailSend': 'external.email_draft',
  'n8n-nodes-base.gmail': 'external.email_draft',
  'n8n-nodes-base.twilio': 'external.sms_draft',
  'n8n-nodes-base.slack': 'external.webhook_out',
  '@n8n/n8n-nodes-langchain.textClassifier': 'ai.structured_classifier',
  '@n8n/n8n-nodes-langchain.agent': 'ai.agent_run',

  // Parity Wave 1 (2026-12-24 audit): types the registry already executes
  // under RankHub names — remapped instead of placeholdered. dataTable,
  // itemLists and webhook-resume Wait resolve dynamically (operation /
  // resume mode decides the target) in resolveMappedType().
  'n8n-nodes-base.splitOut': 'logic.split_out',
  'n8n-nodes-base.aggregate': 'logic.aggregate',
  'n8n-nodes-base.extractFromFile': 'binary.extract_text',
  'n8n-nodes-base.convertToFile': 'binary.convert_format',
  'n8n-nodes-base.executeWorkflow': 'logic.execute_workflow',
  'n8n-nodes-base.executeWorkflowTrigger': 'trigger.manual',
});

const RANKHUB_TO_N8N_TYPE = Object.freeze({
  'trigger.manual': 'n8n-nodes-base.manualTrigger',
  'trigger.webhook': 'n8n-nodes-base.webhook',
  'trigger.schedule': 'n8n-nodes-base.scheduleTrigger',
  'trigger.rankhub_event': 'n8n-nodes-base.webhook',
  'logic.if': 'n8n-nodes-base.if',
  'logic.switch': 'n8n-nodes-base.switch',
  'logic.set': 'n8n-nodes-base.set',
  'logic.filter': 'n8n-nodes-base.filter',
  'logic.merge': 'n8n-nodes-base.merge',
  'logic.wait': 'n8n-nodes-base.wait',
  'logic.error_trigger': 'n8n-nodes-base.errorTrigger',
  'logic.code': 'n8n-nodes-base.code',
  'logic.human_approval': 'n8n-nodes-base.wait',
  'logic.confidence_gate': 'n8n-nodes-base.if',
  'ai.structured_classifier': '@n8n/n8n-nodes-langchain.textClassifier',
  'ai.agent_run': '@n8n/n8n-nodes-langchain.agent',
  'external.http_request': 'n8n-nodes-base.httpRequest',
  'google.sheets': 'n8n-nodes-base.googleSheets',
  'external.email_draft': 'n8n-nodes-base.emailSend',
  'external.sms_draft': 'n8n-nodes-base.twilio',
  'external.webhook_out': 'n8n-nodes-base.httpRequest',
  'logic.split_out': 'n8n-nodes-base.splitOut',
  'logic.aggregate': 'n8n-nodes-base.aggregate',
  'data.table_upsert': 'n8n-nodes-base.dataTable',
  'data.table_query': 'n8n-nodes-base.dataTable',
  'data.table_delete': 'n8n-nodes-base.dataTable',
  'binary.extract_text': 'n8n-nodes-base.extractFromFile',
  'binary.convert_format': 'n8n-nodes-base.convertToFile',
  'logic.execute_workflow': 'n8n-nodes-base.executeWorkflow',
});

const N8N_OP_MAP = Object.freeze({
  // IF/Filter/Switch v2 typed operations
  equals: 'eq',
  notEquals: 'neq',
  contains: 'contains',
  notContains: 'not_contains',
  startsWith: 'starts_with',
  endsWith: 'ends_with',
  exists: 'exists',
  notExists: 'not_exists',
  gt: 'gt',
  gte: 'gte',
  lt: 'lt',
  lte: 'lte',
  regex: 'regex',
  isEmpty: 'is_empty',
  isNotEmpty: 'is_not_empty',
  after: 'after',
  before: 'before',
  afterEq: 'after_or_eq',
  beforeEq: 'before_or_eq',
  true: 'is_true',
  false: 'is_false',
  // IF v1 grouped-condition operations
  equal: 'eq',
  notEqual: 'neq',
  larger: 'gt',
  largerEqual: 'gte',
  smaller: 'lt',
  smallerEqual: 'lte',
});

function slugifyName(name) {
  return String(name || 'imported-workflow')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120) || 'imported-workflow';
}

function normalizeN8nExpression(val) {
  if (typeof val === 'string' && val.startsWith('=')) {
    return val.slice(1);
  }
  if (Array.isArray(val)) return val.map(normalizeN8nExpression);
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = normalizeN8nExpression(v);
    }
    return out;
  }
  return val;
}

// n8n resource-locator values ({ __rl, value, mode }) unwrap to their value.
function resourceLocatorValue(v) {
  if (v && typeof v === 'object') return v.value ?? v.id ?? null;
  return v ?? null;
}

// One n8n v2 typed condition -> RankHub condition entry. All four keys are
// always present (value/type may be undefined for single-value boolean ops).
function translateN8nConditionV2(c) {
  const opKey = c?.operator?.operation || 'equals';
  return {
    field: c?.leftValue,
    operator: N8N_OP_MAP[opKey] || 'eq',
    value: c?.rightValue,
    type: c?.operator?.type || undefined,
  };
}

// n8n IF v1 grouped conditions: { string: [...], number: [...], ... } with
// per-group typed rows { value1, operation, value2 }.
function translateN8nConditionsV1(condObj) {
  const out = [];
  for (const group of ['boolean', 'number', 'string', 'dateTime']) {
    const rows = condObj?.[group];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      out.push({
        field: row?.value1,
        operator: N8N_OP_MAP[row?.operation] || 'eq',
        value: row?.value2,
        type: group,
      });
    }
  }
  return out;
}

// A full n8n condition set (the `conditions` object of an IF / Filter /
// Switch rule) -> { conditions, combinator } in RankHub group shape.
// Returns null when the object carries no usable conditions.
function translateConditionSet(condObj, combineOperation) {
  if (!condObj || typeof condObj !== 'object') return null;
  if (Array.isArray(condObj.conditions) && condObj.conditions.length > 0) {
    return {
      conditions: condObj.conditions.map(translateN8nConditionV2),
      combinator: String(condObj.combinator || 'and').toLowerCase() === 'or' ? 'or' : 'and',
    };
  }
  const v1 = translateN8nConditionsV1(condObj);
  if (v1.length > 0) {
    return {
      conditions: v1,
      combinator: String(combineOperation || 'all').toLowerCase() === 'any' ? 'or' : 'and',
    };
  }
  return null;
}

// n8n HTTP credential slot name -> RankHub auth kind.
const HTTP_CRED_KIND = Object.freeze({
  httpHeaderAuth: 'header',
  httpBasicAuth: 'basic',
  httpBearerAuth: 'bearer',
  httpQueryAuth: 'query',
  httpDigestAuth: 'digest',
  oAuth2Api: 'bearer',
  oAuth1Api: 'oauth1',
});

// Derives parameters.auth { kind, credential_ref } from an n8n HTTP node's
// authentication settings + its credential binding. The reference is the
// credential's NAME (what a human re-binds in the vault); no secret material
// exists in an n8n export, and none is invented here.
function translateHttpAuth(params, n8nNode) {
  const creds = n8nNode?.credentials && typeof n8nNode.credentials === 'object' ? n8nNode.credentials : {};
  const authMode = String(params?.authentication || 'none');
  let slot = null;
  if (authMode === 'predefinedCredentialType' && params?.nodeCredentialType) {
    slot = String(params.nodeCredentialType);
  } else if (authMode === 'genericCredentialType' && params?.genericAuth?.type) {
    slot = String(params.genericAuth.type);
  }
  if (!slot || !creds[slot]) {
    const httpSlots = Object.keys(creds).filter((k) => HTTP_CRED_KIND[k]);
    if (httpSlots.length === 1) slot = httpSlots[0];
  }
  if (!slot || !creds[slot] || typeof creds[slot] !== 'object') return null;
  const kind = HTTP_CRED_KIND[slot] || 'header';
  const ref = creds[slot].name ?? creds[slot].id;
  if (ref == null) return null;
  return { kind, credential_ref: String(ref) };
}

// Per-node credential REFERENCES from an n8n export node. n8n exports carry
// only { id, name } per credential slot — never secret values — so recording
// the reference preserves the binding for human re-binding without ever
// storing credential material in a flow graph.
export function extractCredentialRefs(n8nNode) {
  const creds = n8nNode?.credentials;
  if (!creds || typeof creds !== 'object') return [];
  const refs = [];
  for (const [slot, ref] of Object.entries(creds)) {
    if (!ref || typeof ref !== 'object') continue;
    refs.push({
      type: slot,
      id: ref.id != null ? String(ref.id) : null,
      name: ref.name != null ? String(ref.name) : null,
    });
  }
  return refs;
}

// Types whose RankHub target depends on the node's own parameters
// (operation / resume mode) rather than the n8n type alone.
function resolveMappedType(n8nNode) {
  const params = n8nNode?.parameters || {};
  if (n8nNode?.type === 'n8n-nodes-base.dataTable') {
    const op = String(params.operation || 'insert').toLowerCase();
    if (op === 'get' || op === 'getmany' || op === 'select') return 'data.table_query';
    if (op === 'delete') return 'data.table_delete';
    return 'data.table_upsert';
  }
  if (n8nNode?.type === 'n8n-nodes-base.itemLists') {
    const op = String(params.operation || '').toLowerCase();
    const byOp = {
      splitout: 'logic.split_out',
      aggregateitems: 'logic.aggregate',
      summarize: 'logic.summarize',
      sort: 'logic.sort',
      limit: 'logic.limit',
      removeduplicates: 'logic.remove_duplicates',
    };
    return byOp[op] || null;
  }
  if (n8nNode?.type === 'n8n-nodes-base.wait') {
    return String(params.resume || '').toLowerCase() === 'webhook' ? 'logic.wait_webhook' : 'logic.wait';
  }
  return N8N_TO_RANKHUB_TYPE[n8nNode?.type] || null;
}

function isN8nTriggerType(type) {
  return typeof type === 'string' && (type.endsWith('Trigger') || type === 'n8n-nodes-base.webhook' || type === 'n8n-nodes-base.start');
}

// Translates n8n v2/v3 node parameter structures into RankHub Flows native parameter shapes
// n8n Google Sheets v4 node -> google.sheets parameters. Resource-list (RL) values are
// unwrapped; the spreadsheet id is extracted from a pasted URL; the credential NAME becomes
// credential_ref (a reference only — resolution rides the workspace Google connection).
// Operations RankHub does not implement pass through unchanged so the node fails visibly at
// run time (google_sheets_unsupported_operation) instead of silently doing nothing.
function translateGoogleSheetsParameters(params, credentials) {
  const out = {};
  const cred = credentials && typeof credentials === 'object' ? Object.values(credentials)[0] : null;
  if (cred && typeof cred.name === 'string' && cred.name) out.credential_ref = cred.name;

  const doc = params.documentId;
  const docVal = doc && typeof doc === 'object' ? doc.value : (typeof doc === 'string' ? doc : null);
  if (docVal) {
    const m = String(docVal).match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    out.spreadsheet_id = m ? m[1] : String(docVal);
  }
  const sheet = params.sheetName;
  if (sheet && typeof sheet === 'object') {
    const v = sheet.value;
    if (typeof v === 'string' && /^gid=\d+$/.test(v)) out.sheet_name = sheet.cachedResultName || 'Sheet1';
    else if (v !== undefined && v !== null && String(v) !== '') out.sheet_name = String(v);
    else if (sheet.cachedResultName) out.sheet_name = sheet.cachedResultName;
  } else if (typeof sheet === 'string' && sheet) {
    out.sheet_name = sheet;
  }

  const resource = params.resource || 'sheetWithinDocument';
  const op = params.operation || 'read';
  if (resource === 'spreadsheet' && op === 'create') {
    out.operation = 'create_spreadsheet';
    if (params.options?.title) out.spreadsheet_title = String(params.options.title);
    return out;
  }
  if (resource === 'sheet' && op === 'create') {
    out.operation = 'create_sheet';
    return out;
  }

  const OP_MAP = { read: 'read', append: 'append', update: 'update', appendOrUpdate: 'append_or_update', clear: 'clear' };
  out.operation = OP_MAP[op] || op;
  const cols = params.columns || {};
  if (Array.isArray(cols.matchingColumns) && cols.matchingColumns.length) {
    out.key_column = String(cols.matchingColumns[0]);
  }
  if (cols.value && typeof cols.value === 'object' && !Array.isArray(cols.value) && Object.keys(cols.value).length) {
    out.column_map = cols.value;
  }
  const vio = params.options?.cellFormat || params.options?.valueInputOption;
  if (vio === 'RAW' || vio === 'USER_ENTERED') out.value_input_option = vio;
  if (params.range) out.range = String(params.range);
  return out;
}

function translateN8nParameters(mappedType, rawParams, n8nNode) {
  const params = normalizeN8nExpression(rawParams || {});

  // n8n Google Sheets v4 -> google.sheets (the node's credentials ride on n8nNode)
  if (mappedType === 'google.sheets') {
    return translateGoogleSheetsParameters(params, n8nNode?.credentials || null);
  }

  // n8n Code / Function / FunctionItem -> logic.code (sandboxed). The legacy
  // Function nodes carry their body in functionCode; Code carries jsCode.
  // FunctionItem ran once per item; Function ran once for all items. The
  // ancient FunctionItem `item = ...` assignment style is NOT translated —
  // bodies must return the item, as modern n8n requires.
  if (mappedType === 'logic.code') {
    if (typeof params.jsCode === 'string') {
      return {
        mode: params.mode === 'runOnceForEachItem' ? 'runOnceForEachItem' : 'runOnceForAllItems',
        jsCode: params.jsCode,
      };
    }
    if (typeof params.functionCode === 'string') {
      return {
        mode: n8nNode?.type === 'n8n-nodes-base.functionItem' ? 'runOnceForEachItem' : 'runOnceForAllItems',
        jsCode: params.functionCode,
      };
    }
    return { mode: 'runOnceForAllItems', jsCode: '' };
  }

  // n8n Set: v3 assignments, v3 raw jsonOutput, and legacy v1/v2 values groups
  if (mappedType === 'logic.set') {
    if (Array.isArray(params?.assignments?.assignments)) {
      const fields = {};
      for (const row of params.assignments.assignments) {
        if (row && row.name) fields[row.name] = row.value;
      }
      return { fields, keep_only_set: Boolean(params.includeOtherFields === false) };
    }
    if (typeof params?.jsonOutput === 'string' && params.jsonOutput.trim()) {
      let parsed = null;
      try {
        const candidate = JSON.parse(params.jsonOutput);
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) parsed = candidate;
      } catch { /* unparsed raw output is preserved below, not dropped */ }
      if (parsed) {
        return { fields: parsed, keep_only_set: Boolean(params.includeOtherFields === false) };
      }
      return { fields: {}, keep_only_set: Boolean(params.includeOtherFields === false), json_output_unparsed: params.jsonOutput };
    }
    const values = params?.values;
    if (values && typeof values === 'object') {
      const fields = {};
      for (const group of ['string', 'number', 'boolean']) {
        if (!Array.isArray(values[group])) continue;
        for (const row of values[group]) {
          if (row && row.name) fields[row.name] = row.value;
        }
      }
      if (Object.keys(fields).length > 0) {
        return {
          fields,
          keep_only_set: Boolean(params.includeOtherFields === false || params.includeOutputData === false),
        };
      }
    }
    return params;
  }

  // n8n IF / Filter: the FULL condition set (Parity Wave 2.1). The first
  // condition is mirrored into field/operator/value so legacy consumers of
  // the single-condition shape keep working.
  if (mappedType === 'logic.if' || mappedType === 'logic.filter') {
    const group = translateConditionSet(params?.conditions, params?.combineOperation);
    if (group) {
      const first = group.conditions[0] || {};
      return {
        conditions: group.conditions,
        combinator: group.combinator,
        field: first.field,
        operator: first.operator || 'eq',
        value: first.value,
      };
    }
    return params;
  }

  // n8n Switch v3: each rule carries its own condition group.
  if (mappedType === 'logic.switch') {
    const values = params?.rules?.values;
    if (Array.isArray(values)) {
      const rules = values.map((v) => {
        const group = translateConditionSet(v?.conditions, v?.combineOperation);
        return {
          conditions: group ? group.conditions : [],
          combinator: group ? group.combinator : 'and',
          output_name: v?.outputKey ?? null,
        };
      });
      return { rules };
    }
    return params;
  }

  // n8n Split Out (and Item Lists splitOut): field name lives in fieldToSplitOut
  if (mappedType === 'logic.split_out') {
    const rawField = params.fieldToSplitOut ?? params.field ?? 'items';
    const field = typeof rawField === 'string' ? rawField.replace(/^\$json\./, '') : rawField;
    return { ...params, field };
  }

  // n8n Aggregate: destination field + optional single-field aggregation
  if (mappedType === 'logic.aggregate') {
    const out = { ...params, destination_field: params.destinationField || 'items' };
    const aggFields = params.fieldsToAggregate?.field;
    if (Array.isArray(aggFields) && aggFields.length > 0) out.sum_field = aggFields[0];
    return out;
  }

  // n8n Summarize (and Item Lists summarize): value field from fieldsToSummarize
  if (mappedType === 'logic.summarize') {
    const values = params.fieldsToSummarize?.values;
    if (Array.isArray(values) && values.length > 0 && values[0]?.field) {
      return { ...params, field: values[0].field };
    }
    return params;
  }

  // n8n Extract from File -> binary.extract_text
  if (mappedType === 'binary.extract_text') {
    return { ...params, binaryPropertyName: params.binaryPropertyName || 'data', parseAs: params.parseAs || 'auto' };
  }

  // n8n Convert to File -> binary.convert_format
  if (mappedType === 'binary.convert_format') {
    const byOp = { tocsv: 'csv', tojson: 'json', totext: 'text', tomarkdown: 'markdown' };
    const target = byOp[String(params.operation || '').toLowerCase()] || params.targetFormat || 'markdown';
    return { ...params, binaryPropertyName: params.binaryPropertyName || 'data', targetFormat: target };
  }

  // n8n Execute Workflow: workflowId may be a resource locator
  if (mappedType === 'logic.execute_workflow') {
    const wid = resourceLocatorValue(params.workflowId);
    return { ...params, workflow_id: wid != null ? String(wid) : null };
  }

  // n8n Data Table operations -> data.table_*
  if (mappedType === 'data.table_upsert' || mappedType === 'data.table_query' || mappedType === 'data.table_delete') {
    const tableKey = resourceLocatorValue(params.dataTableId) ?? params.table_key ?? 'default_table';
    if (mappedType === 'data.table_upsert') {
      const out = { table_key: String(tableKey) };
      const data = params.columns?.value;
      if (data && typeof data === 'object') out.data = data;
      if (params.row_key != null) out.row_key = params.row_key;
      return out;
    }
    if (mappedType === 'data.table_query') {
      return { table_key: String(tableKey), limit: Number(params.limit || 100) };
    }
    return { table_key: String(tableKey), id: params.id ?? null, row_key: params.row_key ?? null };
  }

  // n8n Wait: resume modes (Parity Wave 2.4). Webhook-resume waits resolve
  // to logic.wait_webhook in resolveMappedType and never reach this branch.
  if (mappedType === 'logic.wait') {
    const resume = String(params.resume || '').toLowerCase();
    if (resume === 'specifictime' && params.dateTime) {
      return { resume_at: String(params.dateTime) };
    }
    const amount = Number(params.amount);
    if (Number.isFinite(amount)) {
      const unit = String(params.unit || 'minutes').toLowerCase();
      const mult = { seconds: 1 / 60, minutes: 1, hours: 60, days: 1440, weeks: 10080 }[unit] ?? 1;
      return { delay_minutes: amount * mult };
    }
    return params;
  }

  // n8n HTTP Request: translate the auth intent into a vault reference
  // (Parity Wave 2.2). The credential VALUE is resolved at run time from
  // the Flows vault — it is never part of the stored graph.
  if (mappedType === 'external.http_request') {
    const auth = translateHttpAuth(params, n8nNode);
    return auth ? { ...params, auth } : params;
  }

  // n8n LangChain Agent -> ai.agent_run
  if (mappedType === 'ai.agent_run') {
    return {
      agent_name: params.agentName || 'Imported n8n Agent',
      system_prompt: params.options?.systemMessage || params.text || 'Process incoming item safely.',
      confidence_threshold: 0.85,
    };
  }

  // n8n LangChain TextClassifier -> ai.structured_classifier
  if (mappedType === 'ai.structured_classifier' && Array.isArray(params?.categories?.categories)) {
    return {
      text: params.inputText || '{{ $json.text }}',
      categories: params.categories.categories.map((c) => c.category || String(c)).filter(Boolean),
    };
  }

  return params;
}

export function importN8nWorkflowJson(n8nPayload) {
  const doc = typeof n8nPayload === 'string' ? JSON.parse(n8nPayload) : n8nPayload;
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.nodes)) {
    const err = new Error('invalid_n8n_workflow_json');
    err.code = 'INVALID_N8N_JSON';
    throw err;
  }

  const unsupportedNodes = [];
  const nodes = doc.nodes.map((n, idx) => {
    const mappedType = resolveMappedType(n);
    const isUnsupported = !mappedType;
    if (isUnsupported) {
      unsupportedNodes.push({
        id: n.id || `node_${idx + 1}`,
        name: n.name || `Node ${idx + 1}`,
        original_n8n_type: n.type || 'unknown',
        status: 'manual_review_required',
      });
    }

    return {
      id: String(n.id || `node_${idx + 1}`),
      name: String(n.name || `Node ${idx + 1}`),
      type: mappedType || 'logic.human_approval',
      original_n8n_type: n.type || null,
      position: Array.isArray(n.position) && n.position.length === 2
        ? [Number(n.position[0]) || 0, Number(n.position[1]) || 0]
        : [120 + idx * 240, 140],
      disabled: Boolean(n.disabled) || isUnsupported,
      continueOnFail: Boolean(n.continueOnFail),
      retryOnFail: Boolean(n.retryOnFail),
      maxTries: Number.isInteger(n.maxTries) ? n.maxTries : 1,
      // Parity Wave 1.2: credential bindings survive as named references
      // (id + name only — n8n exports never carry secret values).
      credential_refs: extractCredentialRefs(n),
      parameters: isUnsupported
        ? {
            title: `Review imported n8n node: ${n.name || n.type}`,
            action_kind: 'manual_review_required',
            original_n8n_type: n.type || 'unknown',
            original_parameters: normalizeN8nExpression(n.parameters || {}),
          }
        : translateN8nParameters(mappedType, n.parameters || {}, n),
    };
  });

  let triggerKind = 'manual';
  const triggerNode = nodes.find((n) => n.type.startsWith('trigger.'));
  if (triggerNode) {
    if (triggerNode.type === 'trigger.webhook') triggerKind = 'webhook';
    else if (triggerNode.type === 'trigger.schedule') triggerKind = 'schedule';
    else if (triggerNode.type === 'trigger.rankhub_event') triggerKind = 'rankhub_event';
  }

  // Parity Wave 1.2: when the original trigger type has no RankHub
  // counterpart, the trigger is PRESERVED in settings instead of vanishing
  // (the audit found 484 workflows whose trigger silently became "manual").
  let originalTrigger = null;
  if (!triggerNode) {
    const origTriggerNode = doc.nodes.find((n) => isN8nTriggerType(n.type));
    if (origTriggerNode) {
      originalTrigger = {
        node_id: String(origTriggerNode.id || ''),
        name: String(origTriggerNode.name || ''),
        original_n8n_type: origTriggerNode.type,
      };
    }
  }
  const callableAsSubworkflow = doc.nodes.some((n) => n.type === 'n8n-nodes-base.executeWorkflowTrigger');

  const connections = doc.connections && typeof doc.connections === 'object' ? doc.connections : {};

  // Parity Wave 1.2: workflow settings survive import. errorWorkflow is the
  // load-bearing one — the engine reads graph.settings.errorWorkflow, so the
  // same object is embedded in the graph as well as the settings record.
  const settings = {
    executionOrder: doc.settings?.executionOrder || 'v1',
    importedFrom: 'n8n',
  };
  if (doc.settings?.errorWorkflow) settings.errorWorkflow = String(doc.settings.errorWorkflow);
  if (doc.settings?.timezone) settings.timezone = String(doc.settings.timezone);
  if (originalTrigger) settings.original_trigger = originalTrigger;
  if (callableAsSubworkflow) settings.callable_as_subworkflow = true;

  return {
    name: String(doc.name || 'Imported n8n Workflow').slice(0, 180),
    slug: slugifyName(doc.name),
    status: 'draft',
    trigger_kind: triggerKind,
    external_live_enabled: 0,
    graph: {
      nodes,
      connections,
      settings,
    },
    settings,
    unsupported_nodes: unsupportedNodes,
  };
}

export function exportToN8nWorkflowJson(workflowRecord) {
  const graph = typeof workflowRecord.graph_json === 'string'
    ? JSON.parse(workflowRecord.graph_json)
    : (workflowRecord.graph || { nodes: [], connections: {} });

  const nodes = (graph.nodes || []).map((n, idx) => {
    const exported = {
      id: String(n.id || `node_${idx + 1}`),
      name: String(n.name || `Node ${idx + 1}`),
      type: RANKHUB_TO_N8N_TYPE[n.type] || `n8n-nodes-rankhub.${String(n.type || 'custom').replace(/\./g, '_')}`,
      typeVersion: 1,
      position: Array.isArray(n.position) && n.position.length === 2 ? n.position : [120 + idx * 240, 140],
      disabled: Boolean(n.disabled),
      continueOnFail: Boolean(n.continueOnFail),
      parameters: n.parameters || {},
    };
    // Round-trip the preserved credential references (names/ids only).
    if (Array.isArray(n.credential_refs) && n.credential_refs.length > 0) {
      exported.credentials = {};
      for (const ref of n.credential_refs) {
        if (ref && ref.type) exported.credentials[ref.type] = { id: ref.id ?? null, name: ref.name ?? null };
      }
    }
    return exported;
  });

  const storedSettings = typeof workflowRecord.settings_json === 'string' && workflowRecord.settings_json
    ? JSON.parse(workflowRecord.settings_json)
    : (workflowRecord.settings || graph.settings || {});

  return {
    name: workflowRecord.name || 'RankHub Flow',
    active: false,
    nodes,
    connections: graph.connections || {},
    settings: {
      executionOrder: 'v1',
      exportedFrom: 'rankhub-flows',
      ...(storedSettings.errorWorkflow ? { errorWorkflow: storedSettings.errorWorkflow } : {}),
      ...(storedSettings.timezone ? { timezone: storedSettings.timezone } : {}),
    },
  };
}

export function exportN8npBundle(workflows = [], { projectName = null } = {}) {
  return {
    format: 'n8np',
    schema_version: 1,
    exported_at: new Date().toISOString(),
    source_project: projectName,
    workflows: workflows.map((wf) => ({
      slug: wf.slug || slugifyName(wf.name),
      trigger_kind: wf.trigger_kind || 'manual',
      trigger_event_key: wf.trigger_event_key || null,
      n8n_workflow: exportToN8nWorkflowJson(wf),
    })),
  };
}

export function importN8npBundle(bundlePayload) {
  const bundle = typeof bundlePayload === 'string' ? JSON.parse(bundlePayload) : bundlePayload;
  if (!bundle || bundle.format !== 'n8np' || !Array.isArray(bundle.workflows)) {
    const err = new Error('invalid_n8np_bundle');
    err.code = 'INVALID_N8NP_BUNDLE';
    throw err;
  }
  return bundle.workflows.map((entry) => importN8nWorkflowJson(entry.n8n_workflow || entry));
}

export function buildMcpToolManifest(workflows = []) {
  return workflows
    .filter((w) => w.status === 'active')
    .map((w) => ({
      name: `rankhub_flow_${String(w.slug || w.id).replace(/[^a-z0-9_]/gi, '_')}`,
      workflow_id: w.id,
      description: w.description || `Run RankHub Flow "${w.name}" (Ship Dark & Law 6 approvals enforced).`,
      inputSchema: {
        type: 'object',
        properties: {
          input: { type: 'object', description: 'JSON payload passed to the flow trigger node.' },
        },
      },
    }));
}
