// Single idempotent wire-in helper for all RankHub Big-Deploy packs.
// Call mountRankHubBigDeployPacks(app, deps) once during Fastify/Express startup.

import {
  CANVASSING_DISPOSITIONS,
  defaultCanvassingConfig,
  buildLeadPayloadFromPin,
  summarizeCanvassingSession,
} from '../field/canvassing-ui.js';
import {
  CLAY_FINAL_20_FLAG_KEY,
  groupClayFeaturesByHub,
} from '../ui/clay-final-20.js';
import {
  BEATTYVILLE_FACILITY,
  BEATTYVILLE_BACKLOG_JOBS,
  SUPPORT_DOCUMENT_TEMPLATES,
  computeBacklogTotals,
} from '../facility/beattyville-estimates-and-forms.js';
import * as fceMaintStore from '../field/maintenance.js';
import * as fceJobsOrg from '../field/jobs-org.js';
import { listProjectAssigneeContacts } from '../field/facility-card-editor.js';
import facilityCardEditorPlugin from '../routes/facility-card-editor-plugin.js';
import { q } from '../db.js';

export function mountRankHubBigDeployPacks(app, deps = {}) {
  const registered = [];

  const registerGet = (path, handler) => {
    if (app && typeof app.get === 'function') {
      app.get(path, handler);
    }
    registered.push({ method: 'GET', path });
  };

  const registerPost = (path, handler) => {
    if (app && typeof app.post === 'function') {
      app.post(path, handler);
    }
    registered.push({ method: 'POST', path });
  };

  registerGet('/field/canvassing', async (req, reply) => {
    const pins = deps.listCanvassingPins ? await deps.listCanvassingPins(req) : [];
    const payload = {
      config: defaultCanvassingConfig(),
      dispositions: CANVASSING_DISPOSITIONS,
      summary: summarizeCanvassingSession(pins),
    };
    return reply && typeof reply.view === 'function'
      ? reply.view('field/canvassing.ejs', payload)
      : payload;
  });

  registerPost('/field/canvassing/pin', async (req, reply) => {
    const pin = (req && req.body) || {};
    const leadPayload = buildLeadPayloadFromPin(pin);
    return reply && typeof reply.send === 'function'
      ? reply.send({ ok: true, leadPayload })
      : { ok: true, leadPayload };
  });

  registerGet('/ros/clay-20', async (_req, reply) => {
    const payload = {
      flagKey: CLAY_FINAL_20_FLAG_KEY,
      hubs: groupClayFeaturesByHub(),
    };
    return reply && typeof reply.view === 'function'
      ? reply.view('ros/clay-final-20-partial.ejs', payload)
      : payload;
  });

  // PR #786: Facility Maintenance Card Editor API (dark behind FACILITY_CARD_EDITOR=1; flag OFF = 404 on every endpoint).
  if (app && typeof app.register === 'function') {
    app.register(facilityCardEditorPlugin, {
      maintStore: fceMaintStore,
      templateStore: fceJobsOrg,
      queryContacts: (scope) => listProjectAssigneeContacts(scope, q),
    });
    registered.push({ method: 'PLUGIN', path: '/api/field/facility/cards' });
  }

  registerGet('/facility/beattyville/forms', async (_req, reply) => {
    const payload = {
      facility: BEATTYVILLE_FACILITY,
      jobs: BEATTYVILLE_BACKLOG_JOBS,
      totals: computeBacklogTotals(),
      supportDocs: SUPPORT_DOCUMENT_TEMPLATES,
    };
    return reply && typeof reply.view === 'function'
      ? reply.view('facility/beattyville-forms.ejs', payload)
      : payload;
  });

  return { registered };
}
