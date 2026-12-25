// Website Builder WB-2 — both shells, one store (flag WEBSITE_BUILDER,
// default off; both shells 404 while off):
//   ROS:     /ros/sites?project=N
//   Classic: /sites?project=N
//   Public:  /wb/<slug> (+ /wb/<slug>/<page>, POST /wb/<slug>/lead)
// The editor is AGENTIC (spec §3.2, amended Dec 19 07:29 ET): a split view —
// live preview (page selector + Desktop/Tablet/Phone + Draft/Live) beside a
// chat panel. Chat edits land on the DRAFT snapshot only; Publish promotes
// the draft live. Every change is a site_versions snapshot, so Undo/Redo/
// History/Restore work identically in both shells. The Advanced panel
// (Global Styles tokens + section list) writes through the same snapshot
// system. Public pages render ONLY the published (live_seq) snapshot.
import { config } from '../config.js';
import { q, one } from '../db.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import * as S from '../webbuilder/store.js';
import { renderPage } from '../webbuilder/render.js';

export const sitesEnabled = () => !!config.websites?.enabled;
export const studyFirstEnabled = () => !!config.websites?.enabled && !!config.websites?.studyFirst;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const CSS = `<style>
.ws{max-width:1180px;margin:0 auto;padding:8px 4px 48px;font-family:system-ui,sans-serif}
.ws h1{font-size:26px;margin:6px 0}.ws h2{font-size:18px;margin:20px 0 8px}
.ws .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:14px}
.ws .card{border:1px solid #d6d3cd;border-radius:12px;padding:14px}
.ws .card h3{margin:0 0 4px}.ws .muted{opacity:.75;font-size:13px}
.ws .pill{display:inline-block;border:1px solid #d6d3cd;border-radius:999px;padding:1px 9px;font-size:12px}
.ws .btn{display:inline-block;background:#0b1f3a;color:#fff;border:0;border-radius:9px;padding:8px 14px;cursor:pointer;text-decoration:none;font-size:14px}
.ws .btn.amber{background:#f5a623;color:#141414;font-weight:700}.ws .btn.ghost{background:#fff;color:#0b1f3a;border:1px solid #0b1f3a}
.ws input,.ws select,.ws textarea{padding:7px 9px;border:1px solid #d6d3cd;border-radius:7px;font:inherit}
.ws .split{display:grid;grid-template-columns:1fr 360px;gap:14px;align-items:start}@media(max-width:900px){.ws .split{grid-template-columns:1fr}}
.ws iframe.preview{width:100%;height:640px;border:1px solid #d6d3cd;border-radius:12px;background:#fff;transition:width .2s}
.ws .chatbox{border:1px solid #d6d3cd;border-radius:12px;padding:12px;position:sticky;top:10px}
.ws .hist{max-height:300px;overflow:auto;font-size:13px}.ws .hist li{margin:6px 0}
.ws .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.ws .note{border:1px solid #15803d;color:#14532d;border-radius:8px;padding:8px 12px}
.ws .swatch{display:inline-block;width:14px;height:14px;border-radius:4px;vertical-align:-2px;border:1px solid rgba(0,0,0,.2)}
</style>`;
const page = (title, inner) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title></head><body>${inner}</body></html>`;

function catalogHtml(base, projectQ, templates, sites, msg, study = null) {
  const briefSelect = study?.corpora?.length ? `<label>Design brief <select name="study_category"><option value="">Template only</option>${study.corpora.map((c) => `<option value="${esc(c.category)}">Study-first: ${esc(c.label || c.category)} (${c.site_count} sites)</option>`).join('')}</select></label>` : '';
  const cards = templates.map((t) => {
    return `<div class="card"><span class="pill">${esc(t.category)}</span><h3>${esc(t.name)}</h3>
<p class="muted">${esc(t.description)}</p><p class="muted">${t.page_count} page${t.page_count === 1 ? '' : 's'} · token-driven design</p>
<form method="post" action="${base}/create${projectQ}"><input type="hidden" name="template_slug" value="${esc(t.slug)}">
<label>Site name <input type="text" name="name" value="${esc(t.name)}" required></label>
<label>Business name <input type="text" name="business_name" placeholder="Shown on the site"></label>
${briefSelect}
<button class="btn amber" type="submit">Use this template</button></form></div>`;
  }).join('');
  const mine = sites.length ? `<h2>Your sites</h2><div class="grid">${sites.map((s) => `<div class="card"><h3>${esc(s.name)}</h3>
<p class="muted">Template: ${esc(s.template_slug)} · Status: ${esc(s.status)} · Draft v${s.head_seq}${s.live_seq ? ` · Live v${s.live_seq}` : ''}</p>
<p class="row"><a class="btn" href="${base}/${s.id}/edit${projectQ}">Open editor</a>${s.status === 'published' ? `<a class="btn ghost" href="/wb/${esc(s.slug)}" target="_blank" rel="noopener">View live</a>` : ''}</p>
<form method="post" action="${base}/${s.id}/delete${projectQ}" onsubmit="return confirm('Delete this site and its history?')"><button class="btn ghost" type="submit">Delete</button></form></div>`).join('')}</div>` : '<p class="muted">No sites yet — pick a template below and your first draft is one click away.</p>';
  return `${CSS}<div class="ws"><h1>Website Builder</h1><p class="muted">Pick a stunning template, then edit it by chatting with the AI. Every change is versioned — undo anything. Nothing goes live until you Publish.</p>${msg ? `<p class="note">${esc(msg)}</p>` : ''}${mine}<h2>Template catalog</h2><div class="grid">${cards}</div>${study ? studyHtml(base, projectQ, study) : ''}</div>`;
}

// Study-First panel (STUDY_FIRST only): the stored corpora + briefs, the
// brief editor, and the explicit re-study form. Rendered only when the
// caller passes study data (flag on); with the flag off this never renders
// and the catalog is byte-identical to WB-2.
function studyHtml(base, projectQ, study) {
  const cards = (study.corpora || []).map((c) => `<div class="card"><span class="pill">${esc(c.source)}</span><h3>${esc(c.label || c.category)}</h3>
<p class="muted">${c.site_count} sites studied · last study ≈ $${Number(c.cost_usd || 0).toFixed(4)} · updated ${esc(String(c.updated_at || '').slice(0, 10))}</p>
<p class="row"><a class="btn ghost" href="${base}/study/${esc(c.category)}${projectQ}">View pattern brief</a></p>
<details><summary><strong>Edit the brief</strong> — your workspace's copy; the seed stays untouched</summary>
<form method="post" action="${base}/study-brief${projectQ}"><input type="hidden" name="category" value="${esc(c.category)}">
<textarea name="brief_md" rows="14" style="width:100%">${esc(c.brief_md || '')}</textarea>
<button class="btn" type="submit">Save brief</button></form></details>
<details><summary><strong>Re-study this category</strong> — fresh capture, replaces your corpus</summary>
<form method="post" action="${base}/study-restudy${projectQ}"><input type="hidden" name="category" value="${esc(c.category)}">
<label>Live site URLs, one per line <textarea name="urls" rows="5" style="width:100%" placeholder="https://example-roofing.com/"></textarea></label>
<p class="muted">Each URL is one Firecrawl capture (≈ $0.0063, estimate). Generation never re-studies — only this button does.</p>
<button class="btn ghost" type="submit">Re-study</button></form></details></div>`).join('');
  return `<h2>Study-first pattern briefs</h2><p class="muted">Drafts can be shaped by a studied pattern brief: real sites in the category were captured, measured, and distilled into section order, proof placement and CTA rules. Patterns only — a studied site's words never reach a draft.</p><div class="grid">${cards}</div>`;
}

function briefHtml(base, projectQ, corpus) {
  return `${CSS}<div class="ws"><h1>Pattern brief — ${esc(corpus.label || corpus.category)}</h1>
<p class="muted">${corpus.site_count} sites · source: ${esc(corpus.source)} · <a href="${base}${projectQ}">← Website Builder</a></p>
<pre style="white-space:pre-wrap;border:1px solid #d6d3cd;border-radius:12px;padding:16px;font:13px/1.6 ui-monospace,monospace">${esc(corpus.brief_md || '')}</pre></div>`;
}

function editorHtml(base, projectQ, site, hist, said, opts = {}) {
  const previewUrl = `${base}/${site.id}/preview`;
  const chatInit = (opts.chatRows || []).map((m) => `<p><strong>${m.role === 'ai' ? 'AI' : 'You'}:</strong> ${esc(m.body)}</p>`).join('');
  const rows = hist.map((h) => `<li><strong>v${h.seq}</strong> ${esc(h.summary)} <span class="muted">· ${esc(h.actor)}${h.checkpoint_name ? ` · ⚑ ${esc(h.checkpoint_name)}` : ''}${h.is_head ? ' · current draft' : ''}${h.is_live ? ' · LIVE' : ''} · ${esc(String(h.created_at).slice(0, 16).replace('T', ' '))}</span>
${h.is_head ? '' : `<form method="post" action="${base}/${site.id}/restore${projectQ}" style="display:inline"><input type="hidden" name="seq" value="${h.seq}"><button class="btn ghost" type="submit">Restore</button></form>`}</li>`).join('');
  return `${CSS}<div class="ws"><h1>${esc(site.name)} — Agentic Editor</h1>
<p class="muted" id="siteStatus">Status: ${esc(site.status)} · Draft v${site.head_seq}${site.live_seq ? ` · Live v${site.live_seq}` : ' · not published yet'} · Public: ${site.status === 'published' ? `<a href="/wb/${esc(site.slug)}" target="_blank" rel="noopener">/wb/${esc(site.slug)}</a>` : 'publish to get your link'}</p>
${said ? `<p class="note">${esc(said)}</p>` : ''}
<div class="split"><div>
<div class="row"><label>Page <select id="pgSel"></select></label>
<label>View <select id="devSel"><option value="100%">Desktop</option><option value="768px">Tablet</option><option value="380px">Phone</option></select></label>
<label>Show <select id="modeSel"><option value="draft">Draft</option><option value="live">Live</option></select></label>
<form method="post" action="${base}/${site.id}/publish${projectQ}"><button class="btn amber" type="submit">Publish draft live</button></form>
<a class="btn ghost" href="${base}${projectQ}">← All sites</a></div>
<iframe class="preview" id="pv" title="Site preview"></iframe>
<details><summary><strong>Advanced</strong> — Global Styles &amp; sections (also undoable)</summary>
<h3>Global Styles</h3><form method="post" action="${base}/${site.id}/advanced${projectQ}" class="row" id="tokForm"></form>
<h3>Sections (home page)</h3><div id="secList"></div></details>
<h2>History</h2><ul class="hist" id="histList">${rows}</ul>
<form method="post" action="${base}/${site.id}/checkpoint${projectQ}" class="row"><input type="text" name="name" placeholder="Checkpoint name, e.g. Before rebrand" required><button class="btn ghost" type="submit">Save checkpoint</button></form>
</div>
<div class="chatbox"><h2 style="margin-top:0">Chat with your AI editor</h2>
<p class="muted">Try: “make the hero darker”, “make it navy”, “change the headline to …”, “add a services section”, “add the estimate form”, “remove the FAQ”, “undo that”.</p>
<div id="chatLog" style="font-size:14px;margin-bottom:10px">${chatInit}</div>
<form id="chatForm" class="row"><input type="text" id="chatIn" placeholder="Tell the AI what to change…" style="flex:1;min-width:180px" autocomplete="off"><button class="btn" type="submit">Send</button></form>
<div class="row" style="margin-top:10px">
<form method="post" action="${base}/${site.id}/undo${projectQ}"><button class="btn ghost" type="submit">↩ Undo</button></form>
<form method="post" action="${base}/${site.id}/redo${projectQ}"><button class="btn ghost" type="submit">↪ Redo</button></form></div>
<p class="muted">Edits change the <strong>draft only</strong>. The live site updates when you Publish. The AI never invents prices, warranties or reviews.</p></div></div>
<script>
const siteId=${Number(site.id)}, base=${JSON.stringify(base)}, pq=${JSON.stringify(projectQ)};
window.__wbCsrf=${JSON.stringify(opts.csrf || '')};
const csrfTok=window.__wbCsrf||(document.querySelector('meta[name="csrf-token"]')?.content||'');
const pv=document.getElementById('pv'), pgSel=document.getElementById('pgSel'), devSel=document.getElementById('devSel'), modeSel=document.getElementById('modeSel');
let pages=[];
function loadPreview(){ pv.style.width=devSel.value; pv.src=base+'/'+siteId+'/preview'+pq+(pq?'&':'?')+'page='+encodeURIComponent(pgSel.value||'home')+'&mode='+modeSel.value; }
async function loadState(){ const keep=pgSel.value; const r=await fetch(base+'/'+siteId+'/state'+pq,{headers:{accept:'application/json'}}); const j=await r.json(); renderStatus(j.site); renderHistory(j.history); pages=j.snapshot.pages||[];
 pgSel.innerHTML=pages.map(p=>'<option value="'+p.slug+'">'+p.title+'</option>').join('');
 if(keep&&pages.some(p=>p.slug===keep)) pgSel.value=keep;
 const tk=j.snapshot.tokens||{}; document.getElementById('tokForm').innerHTML=Object.keys(tk).filter(k=>/^(primary|accent|bg|surface|text|muted)$/.test(k)).map(k=>'<label>'+k+' <span class="swatch" style="background:'+tk[k]+'"></span> <input type="text" name="token_'+k+'" value="'+tk[k]+'"></label>').join('')+'<button class="btn" type="submit">Save styles</button>';
 const home=pages[0]; document.getElementById('secList').innerHTML=(home?home.sections:[]).map(s=>'<form method="post" action="'+base+'/'+siteId+'/section'+pq+'" class="row" style="margin:4px 0"><input type="hidden" name="section_id" value="'+s.id+'"><span style="min-width:110px">'+s.type+'</span><button name="dir" value="up" class="btn ghost">↑</button><button name="dir" value="down" class="btn ghost">↓</button><button name="remove" value="1" class="btn ghost">Remove</button></form>').join('');
 loadPreview(); }
function renderStatus(s){ const el=document.getElementById('siteStatus'); if(!el||!s) return; el.innerHTML='Status: '+escT(s.status)+' · Draft v'+s.head_seq+(s.live_seq?(' · Live v'+s.live_seq):' · not published yet')+' · Public: '+(s.status==='published'?('<a href="/wb/'+escT(s.slug)+'" target="_blank" rel="noopener">/wb/'+escT(s.slug)+'</a>'):'publish to get your link'); }
function histRow(h){ return '<li><strong>v'+h.seq+'</strong> '+escT(h.summary)+' <span class="muted">· '+escT(h.actor)+(h.checkpoint_name?(' · \u2691 '+escT(h.checkpoint_name)):'')+(h.is_head?' · current draft':'')+(h.is_live?' · LIVE':'')+' · '+escT(String(h.created_at).slice(0,16).replace('T',' '))+'</span>'+(h.is_head?'':(' <form method="post" action="'+base+'/'+siteId+'/restore'+pq+'" style="display:inline"><input type="hidden" name="seq" value="'+h.seq+'"><button class="btn ghost" type="submit">Restore</button></form>'))+'</li>'; }
function renderHistory(hist){ const el=document.getElementById('histList'); if(el&&Array.isArray(hist)) el.innerHTML=hist.map(histRow).join(''); }
pgSel.onchange=loadPreview; devSel.onchange=loadPreview; modeSel.onchange=loadPreview;
const log=document.getElementById('chatLog');
const escT=(s)=>String(s??'').replace(/</g,'&lt;');
function aiSay(txt){ log.innerHTML+='<p><strong>AI:</strong> '+escT(txt)+'</p>'; }
document.getElementById('chatForm').onsubmit=async(e)=>{ e.preventDefault(); const inp=document.getElementById('chatIn'); const text=inp.value.trim(); if(!text) return; inp.value='';
 log.innerHTML+='<p><strong>You:</strong> '+escT(text)+'</p>';
 try{
  const r=await fetch(base+'/'+siteId+'/chat'+pq,{method:'POST',headers:{'content-type':'application/json','x-csrf-token':csrfTok,accept:'application/json'},body:JSON.stringify({message:text})});
  let j=null; try{ j=await r.json(); }catch{ j=null; }
  if(!r.ok||!j||j.error||!j.reply){ aiSay('That change did not go through — '+((j&&(j.message||j.error))||('the server answered '+r.status))+'. Nothing was changed. If it keeps happening, reload the page and try again.'); return; }
  aiSay(j.reply); if(j.site) renderStatus(j.site); if(j.history) renderHistory(j.history); if(j.changed) loadState();
 }catch(err){ aiSay('That change did not go through — the editor could not be reached just now. Nothing was changed. Check your connection and try again.'); } };
loadState();
</script></div>`;
}

async function resolveClassicProject(req) {
  const auth = req.auth || req.session?.auth;
  if (!auth?.workspace?.id || auth.kind !== 'session') return null;
  let project = Number(req.query?.project || req.body?.project || 0) || null;
  if (!project) {
    const p = await one('SELECT id FROM projects WHERE workspace_id=? ORDER BY id LIMIT 1', [auth.workspace.id]);
    project = p ? Number(p.id) : null;
  }
  if (!project) return null;
  return { ws: auth.workspace.id, project, user: auth.user?.id ?? null };
}

async function handleAction(action, scope, id, body) {
  const site = await S.getSite(scope.ws, scope.project, id);
  if (!site) return { status: 404 };
  if (action === 'undo') { const v = await S.undo(scope.ws, scope.project, site.id); return { msg: v ? `Undone — draft is back to v${v.seq}.` : 'Nothing to undo.' }; }
  if (action === 'redo') { const v = await S.redo(scope.ws, scope.project, site.id); return { msg: v ? `Redone — draft is at v${v.seq}.` : 'Nothing to redo.' }; }
  if (action === 'publish') { await S.publish(scope.ws, scope.project, site.id); return { msg: `Published — draft v${site.head_seq} is now live at /wb/${site.slug}.` }; }
  if (action === 'checkpoint') { const out = await S.checkpoint(scope.ws, scope.project, site.id, body.name || 'Checkpoint'); return { msg: `Checkpoint saved as v${out.seq}.` }; }
  if (action === 'restore') { const out = await S.restoreVersion(scope.ws, scope.project, site.id, Number(body.seq)); return { msg: out ? `Restored — the restored snapshot is draft v${out.seq} (the restore itself is undoable).` : 'That version is gone.' }; }
  if (action === 'delete') { await S.deleteSite(scope.ws, scope.project, site.id); return { deleted: true }; }
  if (action === 'advanced') {
    const ops = Object.keys(body).filter((k) => k.startsWith('token_')).map((k) => ({ op: 'set_token', key: k.slice(6), value: body[k] })).filter((o) => o.value);
    if (!ops.length) return { msg: 'No style changes submitted.' };
    const out = await S.applyEdit(scope.ws, scope.project, site.id, ops, { actor: 'user' });
    return { msg: `Styles saved as draft v${out.seq}.` };
  }
  if (action === 'section') {
    const op = body.remove ? { op: 'remove_section', section_id: body.section_id } : { op: 'move_section', section_id: body.section_id, dir: body.dir === 'up' ? 'up' : 'down' };
    const out = await S.applyEdit(scope.ws, scope.project, site.id, [op], { actor: 'user' });
    return { msg: `Section updated in draft v${out.seq}.` };
  }
  return { status: 404 };
}

async function statePayload(s, site) {
  const draft = await S.getDraft(site);
  const hist = await S.history(s.ws, s.project, site.id);
  return { site: { id: site.id, name: site.name, slug: site.slug, status: site.status, head_seq: site.head_seq, live_seq: site.live_seq }, history: hist || [], snapshot: draft ? draft.snapshot : null };
}

// Study-First route helpers (STUDY_FIRST): null while the flag is off, and
// every study route 404s then — the builder is byte-identical to WB-2.
async function studyData(ws) {
  if (!studyFirstEnabled()) return null;
  const SS = await import('../webbuilder/study-store.js');
  return { corpora: await SS.listCorpora(ws) };
}
async function studyRoutes(app, base, resolveScope, wrap, preHandler = null) {
  const opts = preHandler ? { preHandler } : {};
  app.get(base + '/study/:category', opts, async (req, reply) => {
    if (!studyFirstEnabled()) return reply.code(404).send({ error: 'not_found' });
    const s = await resolveScope(req); if (!s) return reply.code(404).send({ error: 'not_found' });
    const SS = await import('../webbuilder/study-store.js');
    const corpus = await SS.getCorpus(s.ws, req.params.category);
    if (!corpus) return reply.code(404).send({ error: 'not_found' });
    return wrap(req, reply, briefHtml(base, `?project=${s.project}`, corpus), 'Pattern brief');
  });
  app.post(base + '/study-brief', opts, async (req, reply) => {
    if (!studyFirstEnabled()) return reply.code(404).send({ error: 'not_found' });
    const s = await resolveScope(req); if (!s) return reply.code(404).send({ error: 'not_found' });
    try {
      const SS = await import('../webbuilder/study-store.js');
      await SS.updateBrief(s.ws, (req.body || {}).category, (req.body || {}).brief_md, s.user ?? null);
      return reply.redirect(`${base}?project=${s.project}&msg=${encodeURIComponent('Pattern brief saved for this workspace.')}`, 303);
    } catch (e) { return reply.redirect(`${base}?project=${s.project}&msg=${encodeURIComponent(e.message)}`, 303); }
  });
  app.post(base + '/study-restudy', opts, async (req, reply) => {
    if (!studyFirstEnabled()) return reply.code(404).send({ error: 'not_found' });
    const s = await resolveScope(req); if (!s) return reply.code(404).send({ error: 'not_found' });
    try {
      const SS = await import('../webbuilder/study-store.js');
      const urls = String((req.body || {}).urls || '').split(/[\s,]+/).filter(Boolean);
      const out = await SS.restudyCategory(s.ws, (req.body || {}).category, urls, { userId: s.user ?? null });
      const msg = out.row ? `Studied ${out.siteCount} site(s) — fresh brief stored. Capture cost ≈ $${out.costUsd.toFixed(4)}.${out.failed.length ? ` Failed: ${out.failed.join(', ')}` : ''}` : `Every capture failed (${out.failed.join(', ')}) — nothing was stored.`;
      return reply.redirect(`${base}?project=${s.project}&msg=${encodeURIComponent(msg)}`, 303);
    } catch (e) { return reply.redirect(`${base}?project=${s.project}&msg=${encodeURIComponent(e.message)}`, 303); }
  });
}

export function registerSitesClassicRoutes(app) {
  const base = '/sites';
  app.get(base, async (req, reply) => {
    if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
    const s = await resolveClassicProject(req);
    if (!s) return reply.code(404).send({ error: 'not_found' });
    const pq = `?project=${s.project}`;
    const sites = await S.listSites(s.ws, s.project);
    return reply.type('text/html').send(page('Website Builder', catalogHtml(base, pq, templateCards(), sites, req.query.msg || null, await studyData(s.ws))));
  });
  app.post(base + '/create', async (req, reply) => {
    if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
    const s = await resolveClassicProject(req);
    if (!s) return reply.code(404).send({ error: 'not_found' });
    try {
      const { site } = await S.createSite(s.ws, s.project, req.body || {}, 'user', s.user);
      return reply.redirect(`${base}/${site.id}/edit?project=${s.project}`, 303);
    } catch (e) { return reply.redirect(`${base}?project=${s.project}&msg=${encodeURIComponent(e.message)}`, 303); }
  });
  const scopeForSite = async (req) => {
    const s = await resolveClassicProject(req);
    if (!s) return null;
    const site = await S.getSite(s.ws, s.project, req.params.id);
    return site ? s : null;
  };
  app.get(base + '/:id/edit', async (req, reply) => {
    if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
    const s = await scopeForSite(req); if (!s) return reply.code(404).send({ error: 'not_found' });
    const site = await S.getSite(s.ws, s.project, req.params.id);
    const hist = await S.history(s.ws, s.project, site.id);
    const chatRows = await S.chatLog(s.ws, s.project, site.id);
    return reply.type('text/html').send(page('Site editor', editorHtml(base, `?project=${s.project}`, site, hist, req.query.said || null, { csrf: req.csrfToken || '', chatRows })));
  });
  app.get(base + '/:id/preview', async (req, reply) => {
    if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
    const s = await scopeForSite(req); if (!s) return reply.code(404).send({ error: 'not_found' });
    const site = await S.getSite(s.ws, s.project, req.params.id);
    const v = req.query.mode === 'live' ? await S.getLive(site) : await S.getDraft(site);
    if (!v) return reply.type('text/html').send('<!doctype html><p>Not published yet — this is the Live view. Publish the draft first.</p>');
    return reply.type('text/html').send(renderPage(v.snapshot, req.query.page || 'home', { base: `/wb/${site.slug}` }));
  });
  app.get(base + '/:id/state', async (req, reply) => {
    if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
    const s = await scopeForSite(req); if (!s) return reply.code(404).send({ error: 'not_found' });
    const site = await S.getSite(s.ws, s.project, req.params.id);
    return statePayload(s, site);
  });
  app.post(base + '/:id/chat', async (req, reply) => {
    if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
    const s = await scopeForSite(req); if (!s) return reply.code(404).send({ error: 'not_found' });
    const wantsJson = (req.headers.accept || '').includes('application/json');
    try {
      const out = await S.chat(s.ws, s.project, req.params.id, (req.body || {}).message || '', { actor: 'ai', reviews: [] });
      if (!out) return reply.code(404).send({ error: 'not_found' });
      if (!out.reply) out.reply = 'Done — the preview shows the draft; nothing is live until you Publish.';
      if (wantsJson) { const fresh = await S.getSite(s.ws, s.project, req.params.id); if (fresh) { const sp = await statePayload(s, fresh); out.site = sp.site; out.history = sp.history; } return out; }
      return reply.redirect(`${base}/${req.params.id}/edit?project=${s.project}&said=${encodeURIComponent(out.reply)}`, 303);
    } catch (e) {
      if (wantsJson) return reply.code(500).send({ error: 'chat_failed', message: e.message, reply: `That change did not go through — ${e.message}` });
      return reply.redirect(`${base}/${req.params.id}/edit?project=${s.project}&said=${encodeURIComponent('That change did not go through — ' + e.message)}`, 303);
    }
  });
  for (const action of ['undo', 'redo', 'publish', 'checkpoint', 'restore', 'delete', 'advanced', 'section']) {
    app.post(base + '/:id/' + action, async (req, reply) => {
      if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
      const s = await scopeForSite(req); if (!s) return reply.code(404).send({ error: 'not_found' });
      try {
        const r = await handleAction(action, s, req.params.id, req.body || {});
        if (r.status === 404) return reply.code(404).send({ error: 'not_found' });
        if (r.deleted) return reply.redirect(`${base}?project=${s.project}`, 303);
        return reply.redirect(`${base}/${req.params.id}/edit?project=${s.project}&said=${encodeURIComponent(r.msg || 'Done.')}`, 303);
      } catch (e) { return reply.redirect(`${base}/${req.params.id}/edit?project=${s.project}&said=${encodeURIComponent(e.message)}`, 303); }
    });
  }
  studyRoutes(app, base, resolveClassicProject, (req, reply, inner, title) => reply.type('text/html').send(page(title, inner)));
  registerPublicSiteRoutes(app);
}

function templateCards() {
  // Catalog cards need tokens-free metadata + page counts (store.listTemplates).
  return S.listTemplates();
}

export function registerPublicSiteRoutes(app) {
  app.get('/wb/:slug', async (req, reply) => {
    if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
    const found = await S.getPublishedBySlug(req.params.slug);
    if (!found) return reply.code(404).send({ error: 'not_found' });
    return reply.type('text/html').send(renderPage(found.snapshot, 'home', { base: `/wb/${found.site.slug}` }));
  });
  app.get('/wb/:slug/:page', async (req, reply) => {
    if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
    const found = await S.getPublishedBySlug(req.params.slug);
    if (!found) return reply.code(404).send({ error: 'not_found' });
    return reply.type('text/html').send(renderPage(found.snapshot, req.params.page, { base: `/wb/${found.site.slug}` }));
  });
  app.post('/wb/:slug/lead', async (req, reply) => {
    if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
    const found = await S.getPublishedBySlug(req.params.slug);
    if (!found) return reply.code(404).send({ error: 'not_found' });
    await S.submitLead(found.site, req.body || {});
    return reply.type('text/html').send(renderPage(found.snapshot, 'home', { base: `/wb/${found.site.slug}` }).replace('</header>', '</header><p style="font-family:system-ui;text-align:center;padding:10px;background:#e7f6e7">Thanks — we got it and will call you back.</p>'));
  });
}

export function registerSitesRosRoutes(app, store) {
  const base = '/ros/sites';
  async function guard(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!sitesEnabled()) return reply.code(404).send({ error: 'not_found' });
    if (!req.auth?.user?.id || !req.packScope?.workspaceId) return reply.code(404).send({ error: 'not_found' });
    if (req.query.project != null && req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const scope = (req) => ({ ws: req.packScope.workspaceId, project: req.packScope.projectId, user: req.auth.user.id });
  const shell = async (req, inner, title) => {
    const settings = await store.getSettingsData({ projectId: req.packScope.projectId });
    const locals = buildRosNativeShellLocals(req, settings, { projectId: req.packScope.projectId, classicHref: '/sites', backHref: '/ros/today?project=' + req.packScope.projectId, backLabel: 'Home' });
    return { ...locals, projectId: req.packScope.projectId, sitesHtml: inner };
  };
  app.get(base, { preHandler: guard }, async (req, reply) => {
    const s = scope(req); const pq = `?project=${s.project}`;
    const sites = await S.listSites(s.ws, s.project);
    return reply.view('ros/page-sites.ejs', await shell(req, catalogHtml(base, pq, templateCards(), sites, req.query.msg || null, await studyData(s.ws))));
  });
  studyRoutes(app, base,
    async (req) => (!req.auth?.user?.id || !req.packScope?.workspaceId ? null : scope(req)),
    async (req, reply, inner, title) => reply.view('ros/page-sites.ejs', await shell(req, inner, title)),
    guard);
  app.post(base + '/create', { preHandler: guard }, async (req, reply) => {
    const s = scope(req);
    try { const { site } = await S.createSite(s.ws, s.project, req.body || {}, 'user', s.user); return reply.redirect(`${base}/${site.id}/edit?project=${s.project}`, 303); }
    catch (e) { return reply.redirect(`${base}?project=${s.project}&msg=${encodeURIComponent(e.message)}`, 303); }
  });
  app.get(base + '/:id/edit', { preHandler: guard }, async (req, reply) => {
    const s = scope(req);
    const site = await S.getSite(s.ws, s.project, req.params.id); if (!site) return reply.code(404).send({ error: 'not_found' });
    const hist = await S.history(s.ws, s.project, site.id);
    const chatRows = await S.chatLog(s.ws, s.project, site.id);
    return reply.view('ros/page-sites.ejs', await shell(req, editorHtml(base, `?project=${s.project}`, site, hist, req.query.said || null, { csrf: req.csrfToken || '', chatRows })));
  });
  app.get(base + '/:id/preview', { preHandler: guard }, async (req, reply) => {
    const s = scope(req);
    const site = await S.getSite(s.ws, s.project, req.params.id); if (!site) return reply.code(404).send({ error: 'not_found' });
    const v = req.query.mode === 'live' ? await S.getLive(site) : await S.getDraft(site);
    if (!v) return reply.type('text/html').send('<!doctype html><p>Not published yet — this is the Live view. Publish the draft first.</p>');
    return reply.type('text/html').send(renderPage(v.snapshot, req.query.page || 'home', { base: `/wb/${site.slug}` }));
  });
  app.get(base + '/:id/state', { preHandler: guard }, async (req, reply) => {
    const s = scope(req);
    const site = await S.getSite(s.ws, s.project, req.params.id); if (!site) return reply.code(404).send({ error: 'not_found' });
    return statePayload(s, site);
  });
  app.post(base + '/:id/chat', { preHandler: guard }, async (req, reply) => {
    const s = scope(req);
    const wantsJson = (req.headers.accept || '').includes('application/json');
    try {
      const out = await S.chat(s.ws, s.project, req.params.id, (req.body || {}).message || '', { actor: 'ai', reviews: [] });
      if (!out) return reply.code(404).send({ error: 'not_found' });
      if (!out.reply) out.reply = 'Done — the preview shows the draft; nothing is live until you Publish.';
      if (wantsJson) { const fresh = await S.getSite(s.ws, s.project, req.params.id); if (fresh) { const sp = await statePayload(s, fresh); out.site = sp.site; out.history = sp.history; } return out; }
      return reply.redirect(`${base}/${req.params.id}/edit?project=${s.project}&said=${encodeURIComponent(out.reply)}`, 303);
    } catch (e) {
      if (wantsJson) return reply.code(500).send({ error: 'chat_failed', message: e.message, reply: `That change did not go through — ${e.message}` });
      return reply.redirect(`${base}/${req.params.id}/edit?project=${s.project}&said=${encodeURIComponent('That change did not go through — ' + e.message)}`, 303);
    }
  });
  for (const action of ['undo', 'redo', 'publish', 'checkpoint', 'restore', 'delete', 'advanced', 'section']) {
    app.post(base + '/:id/' + action, { preHandler: guard }, async (req, reply) => {
      const s = scope(req);
      try {
        const r = await handleAction(action, s, req.params.id, req.body || {});
        if (r.status === 404) return reply.code(404).send({ error: 'not_found' });
        if (r.deleted) return reply.redirect(`${base}?project=${s.project}`, 303);
        return reply.redirect(`${base}/${req.params.id}/edit?project=${s.project}&said=${encodeURIComponent(r.msg || 'Done.')}`, 303);
      } catch (e) { return reply.redirect(`${base}/${req.params.id}/edit?project=${s.project}&said=${encodeURIComponent(e.message)}`, 303); }
    });
  }
}
