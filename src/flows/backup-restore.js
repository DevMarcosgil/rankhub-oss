// RankHub Flows Wave 14: Secrets-Safe Project Snapshot Export & Dry-Run/Apply Restore
// Enables portable migration and backup of a scoped workspace/project's workflows,
// variables (with secrets redacted), tags, data tables, custom nodes, and forms.

import crypto from 'node:crypto';

export const SNAPSHOT_SCHEMA_VERSION = 'rankhub.flows.snapshot.v1';
const SECRET_KEY_RE = /(secret|token|password|passwd|api[_-]?key|private[_-]?key|auth)/i;
export const REDACTED_MARKER = '[REDACTED_SECRET]';

function computeChecksum(payload) {
  const canonical = JSON.stringify(payload);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function sanitizeVariables(variables = []) {
  return variables.map((v) => {
    const isSensitive = Boolean(v.is_secret) || SECRET_KEY_RE.test(String(v.var_key || ''));
    return {
      var_key: v.var_key,
      var_value: isSensitive ? REDACTED_MARKER : v.var_value,
      is_secret: isSensitive,
      description: v.description || '',
    };
  });
}

export async function exportProjectSnapshot({
  scope,
  store,
  variablesStore,
  tagsStore,
  dataTablesStore,
  customNodesStore,
  formsStore,
} = {}) {
  const workflowsRaw = store ? await store.listWorkflows(scope) : [];
  const workflows = workflowsRaw.map((wf) => ({
    slug: wf.slug || null,
    name: wf.name,
    description: wf.description || '',
    trigger_kind: wf.trigger_kind || 'manual',
    trigger_event_key: wf.trigger_event_key || null,
    graph: typeof wf.graph_json === 'string' ? JSON.parse(wf.graph_json) : (wf.graph || { nodes: [], connections: {} }),
    settings: typeof wf.settings_json === 'string' ? JSON.parse(wf.settings_json) : (wf.settings || {}),
    // Ship Dark: exported snapshots always land as draft + external_live_enabled=false on import
    exported_status: wf.status || 'draft',
  }));

  const variables = variablesStore ? sanitizeVariables(await variablesStore.listVariables(scope)) : [];
  const tags = tagsStore ? (await tagsStore.listTags(scope)).map((t) => ({ tag_name: t.tag_name || t.name, color: t.color || 'slate' })) : [];
  const data_tables = dataTablesStore
    ? (await dataTablesStore.listTables(scope)).map((t) => ({
        table_key: t.table_key,
        display_name: t.display_name,
        schema: typeof t.schema_json === 'string' ? JSON.parse(t.schema_json) : (t.schema || []),
      }))
    : [];
  const custom_nodes = customNodesStore
    ? (await customNodesStore.listCustomNodes(scope)).map((c) => ({
        node_type: c.node_type,
        display_name: c.display_name,
        category: c.category || 'custom',
        description: c.description || '',
        definition: typeof c.definition_json === 'string' ? JSON.parse(c.definition_json) : (c.definition || {}),
      }))
    : [];
  const forms = formsStore
    ? (await formsStore.listForms(scope)).map((f) => ({
        form_slug: f.form_slug,
        title: f.title,
        description: f.description || '',
        fields: Array.isArray(f.fields) ? f.fields : (typeof f.fields_json === 'string' ? JSON.parse(f.fields_json) : []),
        success_message: f.success_message || 'Thank you.',
      }))
    : [];

  const body = {
    schema_version: SNAPSHOT_SCHEMA_VERSION,
    source_scope: { workspace_id: scope?.workspaceId ?? null, project_id: scope?.projectId ?? null },
    workflows,
    variables,
    tags,
    data_tables,
    custom_nodes,
    forms,
  };

  return {
    ...body,
    exported_at: new Date().toISOString(),
    checksum_sha256: computeChecksum(body),
    counts: {
      workflows: workflows.length,
      variables: variables.length,
      redacted_variables: variables.filter((v) => v.var_value === REDACTED_MARKER).length,
      tags: tags.length,
      data_tables: data_tables.length,
      custom_nodes: custom_nodes.length,
      forms: forms.length,
    },
  };
}

export async function restoreProjectSnapshot({
  scope,
  snapshot,
  dryRun = true,
  conflictStrategy = 'skip', // 'skip' | 'overwrite'
  store,
  variablesStore,
  tagsStore,
  dataTablesStore,
  customNodesStore,
} = {}) {
  if (!snapshot || snapshot.schema_version !== SNAPSHOT_SCHEMA_VERSION) {
    const err = new Error('invalid_snapshot_schema_version');
    err.code = 'INVALID_SNAPSHOT';
    throw err;
  }

  if (snapshot.checksum_sha256) {
    const body = {
      schema_version: snapshot.schema_version,
      source_scope: snapshot.source_scope,
      workflows: snapshot.workflows || [],
      variables: snapshot.variables || [],
      tags: snapshot.tags || [],
      data_tables: snapshot.data_tables || [],
      custom_nodes: snapshot.custom_nodes || [],
      forms: snapshot.forms || [],
    };
    const expected = computeChecksum(body);
    if (expected !== snapshot.checksum_sha256) {
      const err = new Error('snapshot_checksum_mismatch');
      err.code = 'CHECKSUM_MISMATCH';
      throw err;
    }
  }

  const plan = {
    dry_run: Boolean(dryRun),
    conflict_strategy: conflictStrategy,
    workflows: { created: [], overwritten: [], skipped: [] },
    variables: { created: [], skipped_redacted: [], skipped_existing: [] },
    tags: { created: [], skipped: [] },
    data_tables: { created: [], skipped: [] },
    custom_nodes: { created: [], skipped: [] },
  };

  const existingWorkflows = store ? await store.listWorkflows(scope) : [];
  const existingWfByName = new Map(existingWorkflows.map((w) => [w.name, w]));

  for (const wf of snapshot.workflows || []) {
    const match = existingWfByName.get(wf.name);
    if (match) {
      if (conflictStrategy === 'overwrite') {
        plan.workflows.overwritten.push(wf.name);
        if (!dryRun && store) {
          await store.updateWorkflow(scope, match.id, {
            description: wf.description,
            graph: wf.graph,
            settings: wf.settings,
          });
        }
      } else {
        plan.workflows.skipped.push(wf.name);
      }
    } else {
      plan.workflows.created.push(wf.name);
      if (!dryRun && store) {
        // Ship Dark: restored workflows always start as draft with external_live_enabled=false
        await store.createWorkflow(scope, {
          name: wf.name,
          description: wf.description,
          trigger_kind: wf.trigger_kind || 'manual',
          trigger_event_key: wf.trigger_event_key || null,
          graph: wf.graph,
          settings: wf.settings,
          status: 'draft',
          external_live_enabled: false,
        });
      }
    }
  }

  const existingVars = variablesStore ? await variablesStore.listVariables(scope) : [];
  const existingVarKeys = new Set(existingVars.map((v) => v.var_key));

  for (const v of snapshot.variables || []) {
    if (v.var_value === REDACTED_MARKER) {
      plan.variables.skipped_redacted.push(v.var_key);
      continue;
    }
    if (existingVarKeys.has(v.var_key) && conflictStrategy === 'skip') {
      plan.variables.skipped_existing.push(v.var_key);
      continue;
    }
    plan.variables.created.push(v.var_key);
    if (!dryRun && variablesStore) {
      await variablesStore.setVariable(scope, {
        var_key: v.var_key,
        var_value: v.var_value,
        description: v.description || '',
      });
    }
  }

  const existingTags = tagsStore ? await tagsStore.listTags(scope) : [];
  const existingTagNames = new Set(existingTags.map((t) => String(t.tag_name || t.name).toLowerCase()));
  for (const t of snapshot.tags || []) {
    const tName = t.tag_name || t.name;
    if (existingTagNames.has(String(tName).toLowerCase())) {
      plan.tags.skipped.push(tName);
      continue;
    }
    plan.tags.created.push(tName);
    if (!dryRun && tagsStore) {
      await tagsStore.createTag(scope, { tag_name: tName, color: t.color });
    }
  }

  const existingTables = dataTablesStore ? await dataTablesStore.listTables(scope) : [];
  const existingTableKeys = new Set(existingTables.map((t) => t.table_key));
  for (const tbl of snapshot.data_tables || []) {
    if (existingTableKeys.has(tbl.table_key)) {
      plan.data_tables.skipped.push(tbl.table_key);
      continue;
    }
    plan.data_tables.created.push(tbl.table_key);
    if (!dryRun && dataTablesStore) {
      await dataTablesStore.createTable(scope, {
        table_key: tbl.table_key,
        display_name: tbl.display_name,
        schema: tbl.schema,
      });
    }
  }

  const existingCustom = customNodesStore ? await customNodesStore.listCustomNodes(scope) : [];
  const existingCustomTypes = new Set(existingCustom.map((c) => c.node_type));
  for (const cn of snapshot.custom_nodes || []) {
    if (existingCustomTypes.has(cn.node_type)) {
      plan.custom_nodes.skipped.push(cn.node_type);
      continue;
    }
    plan.custom_nodes.created.push(cn.node_type);
    if (!dryRun && customNodesStore) {
      await customNodesStore.registerCustomNode(scope, cn);
    }
  }

  return plan;
}
