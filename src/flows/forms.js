// n8n 3.x Hosted Form Trigger Engine for RankHub Flows
// Renders strict-CSP HTML forms (zero inline <script>/onclick) and validates submissions
// before launching the linked workflow.

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizeSlug(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

export function validateFormSubmission(fields = [], payload = {}) {
  const errors = [];
  const cleaned = {};
  for (const field of fields) {
    const name = String(field.name || '').trim();
    if (!name) continue;
    const raw = payload[name];
    const type = String(field.type || 'text').toLowerCase();

    if (field.required && (raw === undefined || raw === null || String(raw).trim() === '')) {
      errors.push({ field: name, message: `${field.label || name} is required` });
      continue;
    }

    if (raw === undefined || raw === null || raw === '') {
      cleaned[name] = type === 'checkbox' ? false : '';
      continue;
    }

    if (type === 'number') {
      const n = Number(raw);
      if (Number.isNaN(n)) {
        errors.push({ field: name, message: `${field.label || name} must be a valid number` });
      } else {
        cleaned[name] = n;
      }
    } else if (type === 'email') {
      const s = String(raw).trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) {
        errors.push({ field: name, message: `${field.label || name} must be a valid email` });
      } else {
        cleaned[name] = s;
      }
    } else if (type === 'checkbox') {
      cleaned[name] = raw === true || raw === 'true' || raw === 'on' || raw === '1';
    } else if (type === 'select' && Array.isArray(field.options) && field.options.length > 0) {
      const s = String(raw);
      if (!field.options.includes(s)) {
        errors.push({ field: name, message: `${field.label || name} has an invalid option` });
      } else {
        cleaned[name] = s;
      }
    } else {
      cleaned[name] = String(raw).trim().slice(0, 4000);
    }
  }
  return { valid: errors.length === 0, errors, data: cleaned };
}

export function renderHostedFormHtml(form, { actionUrl, errorMessage = null, submitted = false } = {}) {
  const fieldsHtml = (form.fields || [])
    .map((f) => {
      const id = `rh_f_${escapeHtml(f.name)}`;
      const req = f.required ? ' required' : '';
      const label = `<label class="rh-flows-label" for="${id}">${escapeHtml(f.label || f.name)}${f.required ? ' *' : ''}</label>`;
      if (f.type === 'textarea') {
        return `<div class="rh-flows-field">${label}<textarea id="${id}" name="${escapeHtml(f.name)}" class="rh-flows-textarea" rows="4"${req}></textarea></div>`;
      }
      if (f.type === 'select') {
        const opts = (f.options || []).map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
        return `<div class="rh-flows-field">${label}<select id="${id}" name="${escapeHtml(f.name)}" class="rh-flows-input"${req}>${opts}</select></div>`;
      }
      if (f.type === 'checkbox') {
        return `<label class="rh-flows-check-row"><input type="checkbox" id="${id}" name="${escapeHtml(f.name)}" value="true"><span>${escapeHtml(f.label || f.name)}</span></label>`;
      }
      const inputType = ['email', 'tel', 'number', 'date'].includes(f.type) ? f.type : 'text';
      return `<div class="rh-flows-field">${label}<input type="${inputType}" id="${id}" name="${escapeHtml(f.name)}" class="rh-flows-input" placeholder="${escapeHtml(f.placeholder || '')}"${req}></div>`;
    })
    .join('\n');

  const body = submitted
    ? `<div class="rh-flows-status-banner" role="status"><strong>Received</strong><span>${escapeHtml(form.success_message || 'Thank you — your submission was received.')}</span></div>`
    : `${errorMessage ? `<div class="rh-flows-status-banner" role="alert"><strong>Please check your input:</strong><span>${escapeHtml(errorMessage)}</span></div>` : ''}
      <form method="POST" action="${escapeHtml(actionUrl)}" class="rh-flows-inspector-grid">
        ${fieldsHtml}
        <div class="rh-flows-dialog-actions">
          <button type="submit" class="rh-flows-btn rh-flows-btn-primary">${escapeHtml(form.submit_label || 'Submit')}</button>
        </div>
      </form>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(form.title || 'Intake Form')}</title>
  <link rel="stylesheet" href="/static/rankhub-flows.css">
</head>
<body>
  <main class="rh-flows-shell">
    <section class="rh-flows-card">
      <h1 class="rh-flows-h1">${escapeHtml(form.title || 'Intake Form')}</h1>
      ${form.description ? `<p class="rh-flows-subtitle">${escapeHtml(form.description)}</p>` : ''}
      ${body}
    </section>
  </main>
</body>
</html>`;
}

export function createFormsStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    throw new Error('createFormsStore requires a MariaDB pool unless inMemory: true is explicitly passed');
  }

  const mem = new Map();
  let nextId = 1;

  async function upsertForm(scope, { workflow_id, form_slug, title, description = '', fields = [], submit_label = 'Submit', success_message = 'Thank you — your submission was received.', status = 'active' }) {
    const slug = sanitizeSlug(form_slug || title);
    if (!slug) throw new Error('form_slug is required');
    if (!workflow_id) throw new Error('workflow_id is required');
    const cleanFields = Array.isArray(fields) ? fields : [];

    if (inMemory) {
      for (const f of mem.values()) {
        if (f.workspace_id === scope.workspaceId && f.project_id === scope.projectId && f.form_slug === slug) {
          Object.assign(f, {
            workflow_id: Number(workflow_id),
            title: String(title || slug).slice(0, 180),
            description: String(description || ''),
            fields: cleanFields,
            submit_label: String(submit_label || 'Submit').slice(0, 80),
            success_message: String(success_message || 'Thank you.').slice(0, 255),
            status: String(status || 'active'),
            updated_at: new Date().toISOString(),
          });
          return { ...f };
        }
      }
      const id = nextId++;
      const rec = {
        id,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        workflow_id: Number(workflow_id),
        form_slug: slug,
        title: String(title || slug).slice(0, 180),
        description: String(description || ''),
        fields: cleanFields,
        submit_label: String(submit_label || 'Submit').slice(0, 80),
        success_message: String(success_message || 'Thank you.').slice(0, 255),
        status: String(status || 'active'),
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      mem.set(id, rec);
      return { ...rec };
    }

    await pool.query(
      `INSERT INTO va_flow_forms (workspace_id, project_id, workflow_id, form_slug, title, description, fields_json, submit_label, success_message, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE workflow_id = VALUES(workflow_id), title = VALUES(title), description = VALUES(description),
         fields_json = VALUES(fields_json), submit_label = VALUES(submit_label), success_message = VALUES(success_message), status = VALUES(status)`,
      [scope.workspaceId, scope.projectId, Number(workflow_id), slug, String(title || slug), String(description || ''), JSON.stringify(cleanFields), String(submit_label), String(success_message), String(status)]
    );
    return getFormBySlug(scope, slug);
  }

  async function getFormBySlug(scope, slug) {
    const clean = sanitizeSlug(slug);
    if (inMemory) {
      for (const f of mem.values()) {
        if (f.workspace_id === Number(scope.workspaceId) && f.project_id === Number(scope.projectId) && f.form_slug === clean) {
          return { ...f };
        }
      }
      return null;
    }
    const [rows] = await pool.query(
      `SELECT * FROM va_flow_forms WHERE workspace_id = ? AND project_id = ? AND form_slug = ? LIMIT 1`,
      [Number(scope.workspaceId), Number(scope.projectId), clean]
    );
    if (!rows[0]) return null;
    return { ...rows[0], fields: JSON.parse(rows[0].fields_json || '[]') };
  }

  async function listForms(scope) {
    if (inMemory) {
      return [...mem.values()].filter((f) => f.workspace_id === scope.workspaceId && f.project_id === scope.projectId);
    }
    const [rows] = await pool.query(
      `SELECT * FROM va_flow_forms WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC`,
      [scope.workspaceId, scope.projectId]
    );
    return rows.map((r) => ({ ...r, fields: JSON.parse(r.fields_json || '[]') }));
  }

  return {
    upsertForm,
    getFormBySlug,
    listForms,
  };
}
