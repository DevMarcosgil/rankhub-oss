// Field > AI Receptionist (Roofr Voice parity RX-w7-01/02/03, migration 525). The landing (plan/trial state and
// what is missing before a call can be answered), the setup wizard (business name, hours, services, greeting,
// voice, transfer number, phone number pick/buy/port), and the call log (recording, transcript, AI summary,
// the lead each call created). The work is in src/field/receptionist.js; telephony is the Phone System's
// provider (src/crm/phone/provider.js) — until it is connected this page says so and names what is missing.
// Reading needs jobs.view; changing anything needs jobs.edit. Buying a number spends the project's own
// Twilio balance and only happens on the explicit Buy action.
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import * as receptionist from '../field/receptionist.js';
import { providerFor } from '../crm/phone/provider.js';
import { q } from '../db.js';
import { config } from '../config.js';

registerTool('field/ai-receptionist', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. The receptionist answers one project\u2019s phone number.' };
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'AI Receptionist');
  const canEdit = await team.can(s, 'jobs.edit');
  const req = ctx.req;
  const directOwner = canEdit && req.auth?.kind === 'session' && !req.auth.internal && !req.auth.impersonator && !req.auth.support
    && req.auth.user.role === 'owner' && !!req.auth.user.email_verified_at;
  const f = req.query || {};
  const action = req.method === 'POST' ? String(f.action || '') : '';
  let flash = null; let error = null; let statusCode = 0; let searchResults = null;
  const run = async (fn, ok) => { try { await fn(); flash = ok; } catch (e) { if (!e.crm) throw e; error = e.message; statusCode = e.statusCode || 400; } };
  if (action && !canEdit) { error = 'You need the jobs.edit permission to change the receptionist.'; statusCode = 403; }
  else if (config.receptionistPaidPlan && !directOwner && ['start-trial','plan-on','plan-off'].includes(action)) {
    error = 'Sign in directly as a verified workspace owner to manage the receptionist plan.';
    statusCode = 403;
  } else if (action === 'save-setup') {
    const hours = {};
    for (const d of receptionist.DAYS) hours[d] = { open: f[`open_${d}`] || '', close: f[`close_${d}`] || '', closed: f[`closed_${d}`] ? '1' : '' };
    await run(() => receptionist.saveSettings(s, { business_name: f.business_name, hours, services: f.services, greeting: f.greeting, voice: f.voice, transfer_number: f.transfer_number, language_mode: f.language_mode, greeting_es: f.greeting_es, voice_es: f.voice_es, callback_booking: f.callback_booking ? '1' : '', callback_within_hours: f.callback_within_hours, escalation_number: f.escalation_number }), 'Setup saved.');
  } else if (action === 'start-trial') await run(() => receptionist.startTrial(s), `Free trial started: ${receptionist.TRIAL_DAYS} days. No card is taken; the receptionist stops answering when the trial ends unless a plan is chosen.`);
  else if (action === 'plan-on') await run(() => receptionist.setPlanStatus(s, 'active'), 'Plan marked active for this project.');
  else if (action === 'plan-off') await run(() => receptionist.setPlanStatus(s, 'off'), 'Receptionist switched off. It answers nothing until a plan or trial is on.');
  else if (action === 'pick-number') await run(() => receptionist.setPhoneNumber(s, { e164: f.e164, sid: f.sid || null }), 'Phone number saved. Point that number\u2019s voice webhook at the URL on the Overview tab.');
  else if (action === 'port-request') await run(() => receptionist.requestPort(s, f.port_number), 'Port requested. The carrier paperwork follows outside RankHub; the status here is updated by hand as it moves.');
  else if (action === 'port-status') await run(async () => {
    const st = String(f.port_status || '');
    if (!['requested', 'in_progress', 'complete', 'failed'].includes(st)) throw Object.assign(new Error('Unknown port status.'), { statusCode: 400, crm: true });
    await q('UPDATE field_receptionist_settings SET port_status=? WHERE workspace_id=? AND project_id=?', [st, s.workspaceId, s.projectId]);
    if (st === 'complete') { const cur = await receptionist.getSettings(s); if (cur?.port_number) await receptionist.setPhoneNumber(s, { e164: cur.port_number, sid: null }); }
  }, 'Port status updated.');
  else if (action === 'search-numbers') {
    const provider = await providerFor(s.workspaceId, s.projectId).catch(() => null);
    if (!provider) { error = 'Connect Twilio first (Settings > Phone): number search runs on your own Twilio account.'; statusCode = 409; }
    else { try { searchResults = await provider.searchNumbers({ country: 'US', type: 'local', areaCode: String(f.area_code || '').replace(/\D/g, '').slice(0, 3) || undefined, limit: 10 }); } catch (e) { error = `Number search failed: ${e.message}`; statusCode = 502; } }
  } else if (action === 'buy-number') {
    const provider = await providerFor(s.workspaceId, s.projectId).catch(() => null);
    if (!provider) { error = 'Connect Twilio first (Settings > Phone): the number is bought on your own Twilio account.'; statusCode = 409; }
    else await run(async () => {
      const settings = await receptionist.getSettings(s);
      if (!settings?.webhook_token) throw Object.assign(new Error('Save the setup wizard first: the number needs the receptionist webhook to point at.'), { statusCode: 400, crm: true });
      const hook = `${String(config.appUrl || '').replace(/\/+$/, '')}/hooks/voice/${settings.webhook_token}`;
      const bought = await provider.buyNumber({ e164: String(f.e164 || ''), voiceUrl: `${hook}/voice`, statusUrl: `${hook}/status`, label: 'AI Receptionist' });
      await receptionist.setPhoneNumber(s, { e164: bought.e164, sid: bought.sid });
    }, 'Number bought on your Twilio account and pointed at the receptionist.');
  }
  const status = await receptionist.receptionistStatus(s);
  const calls = await receptionist.listCalls(s);
  const ownNumbers = await q("SELECT e164, label, provider_sid FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND status='active' ORDER BY id", [s.workspaceId, s.projectId]);
  const tab = ['overview', 'setup', 'calls'].includes(String(f.tab || '')) ? String(f.tab) : 'overview';
  const vm = {
    state: 'ok', view: 'field-ai-receptionist',
    kpis: [
      { label: 'Plan', value: status.plan.status.replace(/_/g, ' ') },
      { label: 'Ready to answer', value: status.ready ? 'yes' : 'not yet' },
      { label: 'Calls logged', value: calls.length },
    ],
    source: { name: 'RankHub AI Receptionist (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    tabs: [
      { key: 'overview', label: 'Overview', href: `?tab=overview&project=${ctx.project.id}` },
      { key: 'setup', label: 'Setup', href: `?tab=setup&project=${ctx.project.id}` },
      { key: 'calls', label: 'Call log', count: calls.length, href: `?tab=calls&project=${ctx.project.id}` },
    ],
    extra: {
      tab, canEdit, status, calls, ownNumbers, searchResults,
      ...(config.receptionistPaidPlan ? { directOwner } : {}),
      voices: receptionist.VOICES, voicesEs: receptionist.VOICES_ES, languageModes: receptionist.LANGUAGE_MODES, disclosure: receptionist.DISCLOSURE, days: receptionist.DAYS, dayLabels: receptionist.DAY_LABELS,
      webhookBase: status.settings?.webhook_token ? `${String(config.appUrl || '').replace(/\/+$/, '')}/hooks/voice/${status.settings.webhook_token}` : '',
      trialDays: receptionist.TRIAL_DAYS,
    },
  };
  if (error) { vm.statusCode = statusCode; vm.flash = error; vm.error = error; }
  else if (flash) vm.flash = flash;
  return vm;
}, { cost: 'local' });
