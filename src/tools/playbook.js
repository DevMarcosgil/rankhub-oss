// Apps > Playbook (gaps lane 5, 2026-10-01). Renders data/playbook.json (the agent playbook's single source)
// as tables: the outrank loop step by step with links to every tool, the tool catalog, the recon and SWOT
// templates, the cadence and the rules. Read-only, own data, $0. The same file is served raw at GET /api/playbook
// and merged with ia.js at GET /api/catalog (src/routes/gaps1.js).
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { allTools } from '../ia.js';
import { registerTool } from './registry.js';

const FILE = path.join(config.root, 'data', 'playbook.json');
let cache = null;

// Re-read when the file changes on disk (cheap stat), so an edited playbook shows without a restart.
// BUG-070: tool_count is computed from the live catalog (ia.js), never trusted from the file, so it cannot drift
// when a track adds a tool and the playbook check has not been re-run.
export function loadPlaybook() {
  const st = fs.statSync(FILE);
  if (!cache || cache.mtime !== st.mtimeMs) cache = { mtime: st.mtimeMs, data: JSON.parse(fs.readFileSync(FILE, 'utf8')) };
  return { ...cache.data, tool_count: allTools().length, tool_count_in_file: cache.data.tool_count ?? null };
}

// Every ia.js tool with its playbook entry (null when the playbook has none yet: the coverage test catches it).
export function catalog() {
  const pb = loadPlaybook();
  return allTools().map((t) => {
    const key = `${t.toolkit}/${t.slug}`;
    const e = pb.tools?.[key] || null;
    return { key, toolkit: t.toolkit, slug: t.slug, title: t.title, path: t.path, blurb: t.blurb, inputs: t.inputs, source: t.source || 'own data', playbook: e };
  });
}

const PHASE_OF = (pb) => Object.fromEntries((pb.loop || []).map((p) => [p.phase, p.title]));
const toolLinks = (routes) => (routes || []).map((r) => ({ label: r, href: r }));

registerTool('apps/playbook', async ({ input }) => {
  const pb = loadPlaybook();
  const phases = PHASE_OF(pb);
  const steps = (pb.loop || []).flatMap((p) => p.steps.map((s) => ({ ...s, phaseTitle: `${p.phase} ${p.title}` })));
  const cat = catalog();
  const blocked = cat.filter((c) => c.playbook?.blocker);

  const tabs = [
    { key: 'loop', label: 'Loop', count: steps.length },
    { key: 'tools', label: 'Tool catalog', count: cat.length },
    { key: 'recon', label: 'Recon template', count: pb.recon_template?.fields?.length },
    { key: 'swot', label: 'SWOT template' },
    { key: 'cadence', label: 'Cadence' },
    { key: 'rules', label: 'Rules', count: pb.rules?.length },
    { key: 'decisions', label: 'Decision rules', count: pb.decision_rules?.length },
    { key: 'gates', label: 'Gates', count: pb.gates?.length },
    { key: 'intel', label: 'Baseline + SWOT + recon' },
  ];
  const tab = tabs.some((t) => t.key === input.tab) ? input.tab : 'loop';

  const kpis = [
    { label: 'Loop steps', value: steps.length, sub: `${(pb.loop || []).length} phases, setup to measure` },
    { label: 'Tools covered', value: cat.filter((c) => c.playbook).length, sub: `of ${cat.length} pages in ia.js` },
    { label: 'Blocked tools', value: blocked.length, sub: 'need a key or consent (PENDING-MARCOS)' },
    { label: 'Agent API', value: '/api/playbook', sub: 'and /api/catalog, Bearer rh_ key' },
  ];

  let tables = [];
  if (tab === 'loop') {
    tables = (pb.loop || []).map((p) => ({
      title: `Phase ${p.phase}: ${p.title}`,
      note: p.goal,
      columns: [
        { key: 'n', label: '#', align: 'right' },
        { key: 'id', label: 'Step' },
        { key: 'title', label: 'Do this' },
        { key: 'actions', label: 'Tools', kind: 'actions' },
        { key: 'look_at', label: 'Look at' },
        { key: 'decision', label: 'Decision it drives' },
        { key: 'rule', label: 'Rule of thumb' },
        { key: 'output', label: 'Output' },
        { key: 'actor', label: 'Who', kind: 'chip' },
        { key: 'cadence', label: 'Cadence' },
        { key: 'cost', label: 'Cost', kind: 'chip' },
        { key: 'inputs', label: 'Inputs', hidden: true },
      ],
      rows: p.steps.map((s) => ({ ...s, actions: toolLinks(s.tools) })),
    }));
  } else if (tab === 'tools') {
    tables = [{
      title: `Tool catalog (${cat.length})`,
      note: 'One row per RankHub page. Agents: the JSON column is the exact URL to GET with a Bearer rh_ key.',
      columns: [
        { key: 'title', label: 'Tool', link: 'path' },
        { key: 'toolkit', label: 'Toolkit', kind: 'chip' },
        { key: 'question', label: 'Question it answers' },
        { key: 'decision', label: 'Decision it informs' },
        { key: 'phases', label: 'Loop phase', kind: 'chip' },
        { key: 'cadence', label: 'Cadence' },
        { key: 'cost', label: 'Cost class', kind: 'chip' },
        { key: 'blocker', label: 'Blocker' },
        { key: 'json', label: 'JSON', link: 'json' },
        { key: 'human', label: 'How a human uses it', hidden: true },
        { key: 'agentHow', label: 'How an agent uses it', hidden: true },
      ],
      rows: cat.map((c) => {
        const e = c.playbook || {};
        return { title: c.title, path: c.path, toolkit: c.toolkit, question: e.question, decision: e.decision, phases: (e.phases || []).map((n) => phases[n] || String(n)), cadence: e.cadence, cost: e.cost_class, blocker: e.blocker, json: e.agent?.json_url, human: e.human, agentHow: e.agent?.how };
      }),
    }];
  } else if (tab === 'recon') {
    tables = [{ title: `Recon template, one per ${pb.recon_template?.per || 'competitor'}`, columns: [{ key: 'field', label: 'Field' }, { key: 'tool', label: 'Tool', link: 'href' }, { key: 'how', label: 'Where to read it' }], rows: (pb.recon_template?.fields || []).map((f) => ({ ...f, href: f.tool.startsWith('/') ? f.tool : null })) }];
  } else if (tab === 'swot') {
    const sw = pb.swot_template || {};
    tables = [
      { title: `SWOT item fields, one SWOT per ${sw.per || 'business'}`, columns: [{ key: 'field', label: 'Field' }, { key: 'how', label: 'What goes in it' }], rows: sw.item_fields || [] },
      ...Object.entries(sw.prompts || {}).map(([q, items]) => ({ title: { S: 'Strengths', W: 'Weaknesses', O: 'Opportunities', T: 'Threats' }[q] || q, columns: [{ key: 'field', label: 'Look for' }, { key: 'tool', label: 'Tool', link: 'href' }, { key: 'how', label: 'Evidence' }], rows: items.map((f) => ({ ...f, href: f.tool.startsWith('/') ? f.tool : null })) })),
    ];
  } else if (tab === 'cadence') {
    const buckets = [['Daily', /daily|every session/i], ['Weekly', /weekly|monday|tuesday|wednesday|friday|after each/i], ['Monthly', /monthly|1st/i], ['Quarterly / once', /quarter|once/i]];
    tables = buckets.map(([label, re]) => ({ title: label, columns: [{ key: 'n', label: '#', align: 'right' }, { key: 'title', label: 'Step' }, { key: 'actions', label: 'Tools', kind: 'actions' }, { key: 'cadence', label: 'When' }, { key: 'actor', label: 'Who', kind: 'chip' }], rows: steps.filter((s) => re.test(s.cadence)).map((s) => ({ ...s, actions: toolLinks(s.tools) })) }));
  } else if (tab === 'rules') {
    tables = [{ title: 'Rules', columns: [{ key: 'id', label: 'Id' }, { key: 'rule', label: 'Rule' }], rows: pb.rules || [] }];
  } else if (tab === 'decisions') {
    tables = [{ title: 'Decision rules', note: 'Every threshold the loop uses. The opportunity score (D13) orders keyword work.', columns: [{ key: 'id', label: 'Id' }, { key: 'rule', label: 'Rule' }, { key: 'trigger', label: 'Trigger' }, { key: 'action', label: 'Action' }, { key: 'tool', label: 'Tool', link: 'tool' }], rows: pb.decision_rules || [] }];
  } else if (tab === 'gates') {
    tables = [{ title: 'Gates', note: 'Anything here waits for the named person. RankHub drafts; it never publishes, spends or edits a profile on its own.', columns: [{ key: 'action', label: 'Action' }, { key: 'approver', label: 'Who approves' }], rows: pb.gates || [] }];
  } else if (tab === 'intel') {
    const mi = pb.market_intel || { businesses: [] };
    const Q = { S: 'Strength', W: 'Weakness', O: 'Opportunity', T: 'Threat' };
    tables = mi.businesses.flatMap((b) => [
      { title: `${b.business}: baseline (${mi.as_of})`, note: b.note || `${mi.source}. ${mi.note}`, columns: [{ key: 'metric', label: 'Metric' }, { key: 'value', label: 'Value' }, { key: 'tool', label: 'Re-measure with', link: 'href' }], rows: b.baseline.map((m) => ({ ...m, href: m.tool.startsWith('/') ? m.tool : null })) },
      { title: `${b.business}: SWOT`, columns: [{ key: 'quadrant', label: 'Quadrant', kind: 'chip' }, { key: 'finding', label: 'Finding' }, { key: 'evidence', label: 'Evidence' }], rows: b.swot.map((x) => ({ ...x, quadrant: Q[x.q] })) },
      { title: `${b.business}: competitor recon`, columns: [{ key: 'name', label: 'Competitor' }, { key: 'where', label: 'Where' }, { key: 'numbers', label: 'Numbers' }, { key: 'response', label: 'Our response' }], rows: b.competitors },
    ]);
  }

  return {
    state: 'ok',
    tabs,
    kpis,
    tables,
    verdict: { label: 'Start here', tone: 'good', why: (pb.start_here || [])[2] || '' },
    source: { name: 'data/playbook.json', fetchedAt: new Date(fs.statSync(FILE).mtimeMs), cost: 0, cached: true },
    computed: `${pb.goal || ''}\n\nStart here: ${(pb.start_here || []).map((s, i) => `${i + 1}. ${s}`).join(' ')}\n\nThe workbook docs/project/RankHub-Agent-Playbook.xlsx and docs/project/RankHub-Agent-Playbook.md are generated from the same file by scripts/build-playbook.py; scripts/check-playbook.mjs checks every ia.js tool has an entry.`,
  };
});
