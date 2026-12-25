/**
 * CSP-Safe Phone-First Controller for RankHub SEO Fix Engine Wave 2.
 * Zero inline event handlers; binds cleanly to [data-component="seo-fix-engine-wave2"].
 */
(function initSeoFixEngineWave2() {
  if (typeof document === 'undefined') return;

  function renderOutput(root, label, data) {
    const box = root.querySelector('[data-seo-w2-output]');
    if (!box) return;
    box.hidden = false;
    box.textContent = `${label}\n${JSON.stringify(data, null, 2)}`;
  }

  async function postJson(url, payload) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body };
  }

  function bindSheet(root) {
    const projectId = Number(root.getAttribute('data-project-id') || 0);
    const workspaceId = Number(root.getAttribute('data-workspace-id') || 0);

    root.addEventListener('click', async (evt) => {
      const btn = evt.target.closest('[data-seo-w2-action]');
      if (!btn || btn.disabled) return;

      const action = btn.getAttribute('data-seo-w2-action');
      btn.disabled = true;

      try {
        if (action === 'preview') {
          const out = await postJson('/api/seo/fix-engine/v2/one-button', {
            workspace_id: workspaceId,
            project_id: projectId,
            mode: 'dry_run',
            triggered_by: 'human',
          });
          renderOutput(root, 'Dry-Run Diff Preview', out.body);
        } else if (action === 'apply') {
          const out = await postJson('/api/seo/fix-engine/v2/one-button', {
            workspace_id: workspaceId,
            project_id: projectId,
            mode: 'apply',
            confirm_apply: true,
            triggered_by: 'human',
          });
          renderOutput(root, 'Apply Result', out.body);
        } else if (action === 'verify') {
          const out = await postJson('/api/seo/fix-engine/v2/verify', {
            workspace_id: workspaceId,
            project_id: projectId,
            targets: [],
          });
          renderOutput(root, 'Live Verification', out.body);
        } else if (action === 'approve-draft') {
          const draftId = Number(btn.getAttribute('data-draft-id') || 0);
          const out = await postJson(`/api/seo/fix-engine/v2/flywheel/drafts/${draftId}/approve`, {
            workspace_id: workspaceId,
            project_id: projectId,
          });
          renderOutput(root, `Draft #${draftId} Approval`, out.body);
        }
      } finally {
        btn.disabled = false;
      }
    });
  }

  document.querySelectorAll('[data-component="seo-fix-engine-wave2"]').forEach(bindSheet);
})();
