import { q, one } from '../db.js';
import { activity, fail, str, txRetry } from '../crm/store.js';
import { reserveSpend, markSpendUncertain, releaseSpend } from '../budgets.js';
import { seal, unseal } from '../vault.js';
import { presenterFor, createTwinProvider } from './provider.js';
import { storeFiles, streamAsset } from './media.js';
import { appsFor } from '../entitlements.js';
import { config } from '../config.js';
import { disclosure } from './brief.js';

function publicCaption(row) {
  return [row.caption.split(disclosure).join('').trim(), row.hashtags, disclosure].filter(Boolean).join('\n');
}
function binding(presenter) {
  return JSON.stringify([presenter.avatarId, presenter.voiceId, presenter.profileId, presenter.maxCents]);
}
const reader = { all: q, get: one };
const pageSize = 12;
function positive(value) {
  if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    fail(400, 'Select a valid record.');
  }
  return Number(value);
}
function confirmed(body) {
  if (body.confirm !== 'yes') fail(400, 'Please confirm this action.');
}

function copy(body) {
  if (!['owner', 'mascot'].includes(body.presenter)) fail(400, 'Choose the owner or mascot.');
  const text = (field, max, label, min = 0) => str(body[field], { min, max, label });
  const title = text('title', 100, 'Title', 1);
  const script = text('script', 1500, 'Spoken script', 1);
  const first = script.split(/(?<=[.!?])\s+/)[0];
  const short = text('short_script', 320, 'Short version') || (first.length <= 320 ? first : '');
  if (!short) fail(400, 'Write a short version of up to 320 characters.');
  const caption = text('caption', 1500, 'Caption') || script;
  const hashtags = text('hashtags', 240, 'Hashtags') || '#HomeServices #LocalBusiness';
  const tags = hashtags.split(/\s+/);
  if (tags.length > 8 || tags.some(t => !/^#[\p{L}\p{N}_]+$/u.test(t))) fail(400, 'Use up to eight hashtags separated by spaces.');
  return [body.presenter, title, script, short, caption, tags.join(' ')];
}

export function studioFor(scope, { provider = createTwinProvider() } = {}) {
  const ids = [scope.workspaceId, scope.projectId, scope.userId].map(positive);
  const bind = id => ['twin-provider', ...ids, id].join(':');
  const profile = (db, lock = false) => db.get(`SELECT id,consented_at FROM twin_profiles
    WHERE workspace_id=? AND project_id=? AND owner_id=?` + (lock ? ' FOR UPDATE' : ''), ids);
  const change = fn => txRetry(async db => {
    if (!await db.get(`SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE`, ids.slice(0, 2))) fail(404, 'Business unavailable.');
    if (!await db.get("SELECT id FROM users WHERE workspace_id=? AND id=? AND role='owner' AND deactivated_at IS NULL FOR UPDATE",
      [scope.workspaceId, scope.userId])) fail(403, 'The owner must be signed in.');
    return fn(db);
  });
  async function film(db, id, revision, allowed) {
    const lock = allowed ? ' FOR UPDATE' : '';
    const row = await db.get(`SELECT * FROM twin_films WHERE workspace_id=? AND project_id=? AND owner_id=? AND id=?` + lock,
      [...ids, positive(id)]);
    if (!row) fail(404, 'Video not found.');
    if (allowed && (!allowed.includes(row.status) || row.revision !== positive(revision))) {
      fail(409, 'This video changed. Reopen it before continuing.');
    }
    return row;
  }
  async function transition(db, row, next, { refs, reservation } = {}) {
    const encrypted = refs ? JSON.stringify(seal(refs, bind(row.id))) : null;
    await db.run(`UPDATE twin_films SET status=?,revision=revision+1,approved_at=IF(?='approved',CURRENT_TIMESTAMP(3),NULL),
      provider_ciphertext=?,reservation_id=COALESCE(?,reservation_id)
      WHERE workspace_id=? AND project_id=? AND owner_id=? AND id=? AND revision=?`,
    [next, next, encrypted, reservation || null, ...ids, row.id, row.revision]);
    const saved = await film(db, row.id, row.revision + 1, [next]);
    await activity(db, scope, 'twin.' + next, row.id, row.status + ' → ' + next);
    return saved;
  }
  async function library({ before, status, q: query }) {
    const project = await one('SELECT name FROM projects WHERE workspace_id=? AND id=?', ids.slice(0, 2));
    if (!project) fail(404, 'Business unavailable.');
    const current = await profile(reader);
    const search = str(query, { max: 100, label: 'Search' });
    const filter = ['draft', 'review', 'approved', 'rendering', 'failed', 'submitting'].includes(status) ? status : '';
    const films = await q(`SELECT id,title,script,short_script,caption,hashtags,presenter,status,revision,approved_at,created_at
      FROM twin_films WHERE workspace_id=? AND project_id=? AND owner_id=? AND id<?
      AND (?='' OR status=?) AND LOCATE(?,title)>0 ORDER BY id DESC LIMIT ?`,
    [...ids, before ? positive(before) : Number.MAX_SAFE_INTEGER, filter, filter, search, pageSize + 1]);
    const next = films.length > pageSize ? films[pageSize - 1].id : null;
    const costs = {
      owner: presenterFor(scope, 'owner', current?.id)?.maxCents,
      mascot: presenterFor(scope, 'mascot', null)?.maxCents,
    };
    return { name: project.name, profile: current, films: films.slice(0, pageSize).map(f => ({ ...f, shareText: publicCaption(f) })), filter, search, next, costs, disclosure };
  }
  async function upload(body) {
    if (body.action === 'setup') {
      if (body.consent !== 'yes') fail(400, 'The adult owner must consent to using their own face and voice.');
      return change(async db => {
        let created;
        try {
          created = await db.run(`INSERT INTO twin_profiles (workspace_id,project_id,owner_id,consent_version)
            VALUES (?,?,?,'owner-only-v1')`, ids);
        } catch (err) {
          if (err.code === 'ER_DUP_ENTRY') fail(409, 'This workspace already has a presenter. Remove the original profile first.');
          throw err;
        }
        await storeFiles(db, ids, created.insertId, 0, body);
        if ((await profile(db, true))?.id !== created.insertId) fail(409, 'Could not confirm enrollment.');
        await activity(db, scope, 'twin.consent', created.insertId, 'owner-only-v1');
      });
    }
    if (body.action !== 'import') fail(400, 'Select an upload type.');
    return change(async db => {
      const row = await film(db, body.id, body.revision, ['draft', 'failed']);
      await storeFiles(db, ids, row.profile_id || 0, row.id, body);
      await transition(db, row, 'review');
    });
  }
  async function revoke(body) {
    confirmed(body);
    return change(async db => {
      const id = positive(body.profile);
      if ((await profile(db, true))?.id !== id) fail(409, 'The active presenter has changed.');
      const keys = [...ids, id];
      await db.run('DELETE FROM twin_media WHERE workspace_id=? AND project_id=? AND owner_id=? AND profile_id=?', keys);
      await db.run('DELETE FROM twin_films WHERE workspace_id=? AND project_id=? AND owner_id=? AND profile_id=?', keys);
      await db.run('DELETE FROM twin_profiles WHERE workspace_id=? AND project_id=? AND owner_id=? AND id=?', keys);
      await activity(db, scope, 'twin.revoked', id, 'Removed local samples and owner films');
    });
  }
  function edit(body) {
    return change(async db => {
      if (body.action === 'save') {
        const values = copy(body);
        const profileId = body.presenter === 'owner' ? (await profile(db, true))?.id : null;
        if (body.presenter === 'owner' && !profileId) fail(409, 'Set up your own presenter first.');
        if (body.id) {
          const row = await film(db, body.id, body.revision, ['draft']);
          await db.run(`UPDATE twin_films SET profile_id=?,presenter=?,title=?,script=?,short_script=?,caption=?,hashtags=?,revision=revision+1
            WHERE workspace_id=? AND project_id=? AND owner_id=? AND id=?`, [profileId, ...values, ...ids, row.id]);
          await film(db, row.id, row.revision + 1, ['draft']);
          await activity(db, scope, 'twin.edited', row.id, 'Draft revised');
        } else {
          const result = await db.run(`INSERT INTO twin_films (workspace_id,project_id,owner_id,profile_id,presenter,title,script,short_script,caption,hashtags)
            VALUES (?,?,?,?,?,?,?,?,?,?)`, [...ids, profileId, ...values]);
          await film(db, result.insertId, 1, ['draft']);
          await activity(db, scope, 'twin.created', result.insertId, body.presenter);
        }
        return;
      }
      if (body.action === 'approve') {
        const row = await film(db, body.id, body.revision, ['review']);
        confirmed(body);
        return transition(db, row, 'approved');
      }
      if (!['reject', 'remove', 'unapprove'].includes(body.action)) fail(400, 'Choose a video action.');
      confirmed(body);
      const row = await film(db, body.id, body.revision, body.action === 'remove'
        ? ['draft', 'approved', 'review', 'failed', 'rendering', 'submitting'] : body.action === 'reject' ? ['review'] : ['approved']);
      if (body.action === 'unapprove') return transition(db, row, 'review');
      await db.run('DELETE FROM twin_media WHERE workspace_id=? AND project_id=? AND owner_id=? AND film_id=?', [...ids, row.id]);
      if (body.action === 'reject') return transition(db, row, 'draft');
      await db.run('DELETE FROM twin_films WHERE workspace_id=? AND project_id=? AND owner_id=? AND id=?', [...ids, row.id]);
      await activity(db, scope, 'twin.removed', row.id, 'Removed local film');
    });
  }
  // Recheck between individual network requests. A revoked enrollment, a
  // removed draft or a role change must stop the next billable step.
  function guard(expected, presenter) {
    return async () => {
      if (!config.rosFullSuite.enabled || !config.rosFullSuite.twin) fail(409, 'Studio unavailable.');
      const apps = await appsFor(ids[0]);
      if (!apps.has('crm') || !apps.has('seo') || !await one(`SELECT u.id FROM users u
        JOIN workspace_members m ON m.workspace_id=u.workspace_id AND m.user_id=u.id
        JOIN projects p ON p.workspace_id=u.workspace_id
        WHERE u.workspace_id=? AND p.id=? AND u.id=? AND u.role='owner' AND m.role='owner'
          AND u.deactivated_at IS NULL`, ids)) fail(403, 'Studio access changed.');
      const row = await film(reader, expected.id);
      const current = presenterFor(scope, row.presenter, row.profile_id);
      if (row.revision !== expected.revision || row.status !== expected.status ||
          !current || binding(current) !== binding(presenter) ||
          (row.presenter === 'owner' && (await profile(reader))?.id !== row.profile_id)) {
        fail(409, 'Presenter or approval changed.');
      }
    };
  }
  async function render(body) {
    const original = await film(reader, body.id);
    const presenter = presenterFor(scope, original.presenter, original.profile_id);
    if (!presenter) fail(409, 'Rendering is unavailable. Import your completed files instead.');
    confirmed(body);
    if (presenter.maxCents !== positive(body.maxCents) || original.status !== 'draft' || original.revision !== positive(body.revision)) {
      fail(409, 'Reopen the draft to check the script and current cost.');
    }
    await guard(original, presenter)();
    let hold;
    try {
      hold = await reserveSpend({ workspaceId: scope.workspaceId, provider: 'twin', endpoint: 'heygen-elevenlabs',
        estimateUsd: Math.trunc(presenter.maxCents / 100) + '.' + String(presenter.maxCents % 100).padStart(2, '0'), dedupeKey: bind(original.id) + ':' + original.revision });
    } catch (err) {
      if (['cap_reached', 'global_cap_reached', 'spend_request_exists'].includes(err.code)) fail(409, err.message);
      throw err;
    }
    let request;
    try {
      request = await change(async db => {
        const row = await film(db, body.id, body.revision, ['draft']);
        return transition(db, row, 'submitting', { reservation: hold.id });
      });
    } catch (err) {
      await releaseSpend(hold.id, { reason: 'Draft changed before any provider calls' });
      throw err;
    }
    // The render response has no invoice. Keep the ceiling reserved until an operator
    // reconciles the actual amount. Never silently bill a guess or auto-retry a timeout.
    let refs;
    try {
      const authorize = guard(request, presenter);
      await authorize();
      const result = await provider.submit(presenter, request, authorize);
      await authorize();
      if (result) refs = { ...result, binding: binding(presenter) };
    } catch {
      refs = null;
    } finally {
      await markSpendUncertain(hold.id, 'Twin film ' + request.id + '. Check both provider invoices before settlement.');
    }
    await change(async db => {
      const row = await film(db, request.id, request.revision, ['submitting']);
      await transition(db, row, refs ? 'rendering' : 'failed', { refs });
    });
  }
  async function refresh(body) {
    const row = await film(reader, body.id);
    if (row.status !== 'rendering' || row.revision !== positive(body.revision)) fail(409, 'No active render for this version.');
    const presenter = presenterFor(scope, row.presenter, row.profile_id);
    if (!presenter) fail(409, 'Provider access is off.');
    const refs = unseal(row.provider_ciphertext, bind(row.id));
    if (refs.binding !== binding(presenter)) fail(409, 'Presenter configuration changed.');
    const authorize = guard(row, presenter);
    await authorize();
    let output;
    try { output = await provider.collect(refs, authorize); }
    catch { fail(409, 'Could not retrieve the render. Check the provider and try refreshing again.'); }
    await authorize();
    if (!output) return;
    await change(async db => {
      const current = await film(db, row.id, row.revision, ['rendering']);
      if (!output.failed) await storeFiles(db, ids, row.profile_id || 0, row.id, output);
      await transition(db, current, output.failed ? 'failed' : 'review');
    });
  }
  return {
    library, upload,
    async submit(body) {
      if (body.action === 'revoke') return revoke(body);
      if (body.action === 'render') return render(body);
      if (body.action === 'refresh') return refresh(body);
      return edit(body);
    },
    async asset(req, reply) {
      const row = await film(reader, req.params.id);
      if (req.params.asset === 'caption') {
        if (row.status !== 'approved' || !row.approved_at || row.revision !== positive(req.query.revision)) {
          fail(409, 'Reopen this package and confirm approval.');
        }
        return reply.header('Cache-Control', 'private, no-store')
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Disposition', 'attachment; filename="twin-' + row.id + '-caption.txt"')
          .type('text/plain; charset=utf-8').send(publicCaption(row) + '\n');
      }
      return streamAsset(reader, ids, row, req, reply);
    },
  };
}
