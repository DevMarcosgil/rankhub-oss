#!/usr/bin/env node
// Headless CLI Runner for RankHub Flows (Zero-Dependency Node 22 ESM)
// Usage:
//   node bin/rankhub-flows-cli.mjs lint <workflow.json>
//   node bin/rankhub-flows-cli.mjs run <workflow.json> [input.json]
//   node bin/rankhub-flows-cli.mjs import-n8n <n8n.json>
//   node bin/rankhub-flows-cli.mjs openapi

import fs from 'node:fs/promises';
import { lintWorkflowGraph } from '../src/flows/linter.js';
import { executeWorkflow } from '../src/flows/engine.js';
import { importN8nWorkflowJson } from '../src/flows/n8n-interop.js';
import { buildRankHubFlowsOpenApiSpec } from '../src/flows/openapi.js';

async function main() {
  const [cmd, arg1, arg2] = process.argv.slice(2);

  if (cmd === 'openapi') {
    console.log(JSON.stringify(buildRankHubFlowsOpenApiSpec(), null, 2));
    return;
  }

  if (cmd === 'lint') {
    if (!arg1) throw new Error('Usage: lint <workflow.json>');
    const raw = JSON.parse(await fs.readFile(arg1, 'utf8'));
    const report = lintWorkflowGraph(raw.graph || raw);
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'run') {
    if (!arg1) throw new Error('Usage: run <workflow.json> [input.json]');
    const wf = JSON.parse(await fs.readFile(arg1, 'utf8'));
    const input = arg2 ? JSON.parse(await fs.readFile(arg2, 'utf8')) : {};
    const res = await executeWorkflow({
      workflow: wf.graph ? wf : { id: 1, name: 'CLI Run', graph: wf },
      input,
      scope: { workspaceId: 1, projectId: 22, userId: 0 },
    });
    console.log(JSON.stringify(res, null, 2));
    if (res.status === 'failed') process.exitCode = 1;
    return;
  }

  if (cmd === 'import-n8n') {
    if (!arg1) throw new Error('Usage: import-n8n <n8n.json>');
    const n8nJson = JSON.parse(await fs.readFile(arg1, 'utf8'));
    console.log(JSON.stringify(importN8nWorkflowJson(n8nJson), null, 2));
    return;
  }

  console.error('RankHub Flows CLI commands: lint | run | import-n8n | openapi');
  process.exitCode = 2;
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
