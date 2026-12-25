/** Zettle and Code Library persistence (685 and 688). The unique keys predate
 * project isolation. On a workspace key collision never update another project,
 * and only acknowledge records that can be read back in the caller's scope. */

function requireScope(workspaceId, projectId) {
  if (![workspaceId, projectId].every(id => Number.isSafeInteger(id) && id > 0)) {
    throw Object.assign(new Error('invalid_scope'), { statusCode: 400 });
  }
}

function requireText(value, maxLength) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength) {
    throw Object.assign(new Error('invalid_field'), { statusCode: 400 });
  }
}

function requireRecord(record) {
  if (!record) throw Object.assign(new Error('conflict'), { statusCode: 409 });
  return record;
}

export function createPackDZettleCodeStore(pool) {
  const memNotes = [];
  const memLinks = [];
  const memCodeSets = [];
  const memCodeDocs = [];

  async function runQuery(sql, params) {
    const [result] = await pool.query(sql, params);
    return result;
  }

  return {
    async upsertZettleNote({ workspaceId, projectId, slug, title, bodyText = '', noteKind = 'permanent', noteDate = null }) {
      requireScope(workspaceId, projectId);
      requireText(slug, 120);
      requireText(title, 200);
      requireText(noteKind, 32);
      if (typeof bodyText !== 'string' || (noteDate !== null && (typeof noteDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(noteDate)))) {
        throw Object.assign(new Error('invalid_note'), { statusCode: 400 });
      }
      const cleanSlug = slug.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-');
      if (!pool) {
        const idx = memNotes.findIndex(n => n.workspace_id === workspaceId && n.slug === cleanSlug);
        if (idx >= 0) requireRecord(memNotes[idx].project_id === projectId);
        const rec = {
          id: idx >= 0 ? memNotes[idx].id : memNotes.length + 1,
          workspace_id: workspaceId, project_id: projectId, slug: cleanSlug,
          title, body_text: bodyText, note_kind: noteKind, note_date: noteDate,
        };
        if (idx >= 0) memNotes[idx] = rec;
        else memNotes.push(rec);
        return rec;
      }
      await runQuery(
        `INSERT INTO va_zettle_notes (workspace_id, project_id, slug, title, body_text, note_kind, note_date)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           title = IF(project_id = VALUES(project_id), VALUES(title), title),
           body_text = IF(project_id = VALUES(project_id), VALUES(body_text), body_text),
           note_kind = IF(project_id = VALUES(project_id), VALUES(note_kind), note_kind),
           note_date = IF(project_id = VALUES(project_id), VALUES(note_date), note_date)`,
        [workspaceId, projectId, cleanSlug, title, bodyText, noteKind, noteDate]
      );
      const rows = await runQuery(
        `SELECT id, workspace_id, project_id, slug, title, body_text, note_kind, note_date, updated_at
         FROM va_zettle_notes WHERE workspace_id = ? AND project_id = ? AND slug = ? LIMIT 1`,
        [workspaceId, projectId, cleanSlug]
      );
      return requireRecord(rows[0]);
    },

    async listZettleNotes({ workspaceId, projectId }) {
      requireScope(workspaceId, projectId);
      if (!pool) return memNotes.filter(n => n.workspace_id === workspaceId && n.project_id === projectId);
      return runQuery(
        `SELECT id, workspace_id, project_id, slug, title, body_text, note_kind, note_date, updated_at
         FROM va_zettle_notes WHERE workspace_id = ? AND project_id = ? ORDER BY updated_at DESC`,
        [workspaceId, projectId]
      );
    },

    async linkZettleNotes({ workspaceId, projectId, fromSlug, toSlug, relationType = 'reference' }) {
      requireScope(workspaceId, projectId);
      requireText(fromSlug, 120);
      requireText(toSlug, 120);
      requireText(relationType, 32);
      if (!pool) {
        for (const slug of [fromSlug, toSlug]) {
          requireRecord(memNotes.find(n => n.workspace_id === workspaceId && n.project_id === projectId && n.slug === slug));
        }
        const existing = memLinks.find(l => l.workspace_id === workspaceId && l.from_slug === fromSlug && l.to_slug === toSlug);
        if (existing) {
          requireRecord(existing.project_id === projectId);
          existing.relation_type = relationType;
          return existing;
        }
        const rec = { id: memLinks.length + 1, workspace_id: workspaceId, project_id: projectId, from_slug: fromSlug, to_slug: toSlug, relation_type: relationType };
        memLinks.push(rec);
        return rec;
      }
      await runQuery(
        `INSERT INTO va_zettle_links (workspace_id, project_id, from_slug, to_slug, relation_type)
         SELECT ?, ?, ?, ?, ? FROM DUAL
         WHERE EXISTS (SELECT 1 FROM va_zettle_notes WHERE workspace_id = ? AND project_id = ? AND slug = ?)
           AND EXISTS (SELECT 1 FROM va_zettle_notes WHERE workspace_id = ? AND project_id = ? AND slug = ?)
         ON DUPLICATE KEY UPDATE relation_type = IF(project_id = VALUES(project_id), VALUES(relation_type), relation_type)`,
        [workspaceId, projectId, fromSlug, toSlug, relationType, workspaceId, projectId, fromSlug, workspaceId, projectId, toSlug]
      );
      const rows = await runQuery(
        `SELECT id, workspace_id, project_id, from_slug, to_slug, relation_type
         FROM va_zettle_links WHERE workspace_id = ? AND project_id = ? AND from_slug = ? AND to_slug = ?`,
        [workspaceId, projectId, fromSlug, toSlug]
      );
      return requireRecord(rows[0]);
    },

    async upsertCodeSet({ workspaceId, projectId, setKey, standardFamily, jurisdiction, title }) {
      requireScope(workspaceId, projectId);
      requireText(setKey, 96);
      requireText(standardFamily, 32);
      requireText(jurisdiction, 120);
      requireText(title, 200);
      if (!pool) {
        const idx = memCodeSets.findIndex(s => s.workspace_id === workspaceId && s.set_key === setKey);
        if (idx >= 0) requireRecord(memCodeSets[idx].project_id === projectId);
        const rec = {
          id: idx >= 0 ? memCodeSets[idx].id : memCodeSets.length + 1,
          workspace_id: workspaceId, project_id: projectId, set_key: setKey,
          standard_family: standardFamily, jurisdiction, title, customer_owned_copy: 1,
        };
        if (idx >= 0) memCodeSets[idx] = rec;
        else memCodeSets.push(rec);
        return rec;
      }
      await runQuery(
        `INSERT INTO va_code_library_sets (workspace_id, project_id, set_key, standard_family, jurisdiction, title, customer_owned_copy)
         VALUES (?, ?, ?, ?, ?, ?, 1)
         ON DUPLICATE KEY UPDATE
           title = IF(project_id = VALUES(project_id), VALUES(title), title),
           standard_family = IF(project_id = VALUES(project_id), VALUES(standard_family), standard_family),
           jurisdiction = IF(project_id = VALUES(project_id), VALUES(jurisdiction), jurisdiction)`,
        [workspaceId, projectId, setKey, standardFamily, jurisdiction, title]
      );
      const rows = await runQuery(
        `SELECT id, workspace_id, project_id, set_key, standard_family, jurisdiction, title, customer_owned_copy
         FROM va_code_library_sets WHERE workspace_id = ? AND project_id = ? AND set_key = ? LIMIT 1`,
        [workspaceId, projectId, setKey]
      );
      return requireRecord(rows[0]);
    },

    async listCodeSets({ workspaceId, projectId }) {
      requireScope(workspaceId, projectId);
      if (!pool) return memCodeSets.filter(s => s.workspace_id === workspaceId && s.project_id === projectId);
      return runQuery(
        `SELECT id, workspace_id, project_id, set_key, standard_family, jurisdiction, title, customer_owned_copy, created_at
         FROM va_code_library_sets WHERE workspace_id = ? AND project_id = ? ORDER BY created_at DESC`,
        [workspaceId, projectId]
      );
    },

    async addCodeDocument({ workspaceId, projectId, setKey, sectionRef, title, summaryNotes = null }) {
      requireScope(workspaceId, projectId);
      requireText(setKey, 96);
      requireText(sectionRef, 64);
      requireText(title, 200);
      if (summaryNotes !== null && typeof summaryNotes !== 'string') {
        throw Object.assign(new Error('invalid_summary'), { statusCode: 400 });
      }
      if (!pool) {
        requireRecord(memCodeSets.find(s => s.workspace_id === workspaceId && s.project_id === projectId && s.set_key === setKey));
        const rec = {
          id: memCodeDocs.length + 1, workspace_id: workspaceId, project_id: projectId, set_key: setKey,
          section_ref: sectionRef, title, summary_notes: summaryNotes, private_to_workspace: 1,
        };
        memCodeDocs.push(rec);
        return rec;
      }
      const result = await runQuery(
        `INSERT INTO va_code_library_documents (workspace_id, project_id, set_key, section_ref, title, summary_notes, private_to_workspace)
         SELECT workspace_id, project_id, set_key, ?, ?, ?, 1 FROM va_code_library_sets
         WHERE workspace_id = ? AND project_id = ? AND set_key = ?`,
        [sectionRef, title, summaryNotes, workspaceId, projectId, setKey]
      );
      requireRecord(result.affectedRows);
      const rows = await runQuery(
        `SELECT id, workspace_id, project_id, set_key, section_ref, title, summary_notes, private_to_workspace
         FROM va_code_library_documents WHERE workspace_id = ? AND project_id = ? AND id = ?`,
        [workspaceId, projectId, result.insertId]
      );
      return requireRecord(rows[0]);
    },
  };
}
