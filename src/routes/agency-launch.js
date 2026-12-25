import { wantsJson } from '../security.js';
import { toCsv } from '../util/csv.js';
import { AgencyError } from '../agency/util.js';
import { changeDocument, DOCUMENTS, publicDocuments, directAgency } from '../agency/trust.js';
import { DEFAULT_TERMS_BODY, DEFAULT_TERMS_PUBLISHED_AT } from '../agency/default-terms.js';
import { config } from '../config.js';
import { PRODUCT_NAME } from '../marketing/product.js';
import { inviteFirstOwner, accessTrail, launchModel, provisionClient, setIntake } from '../agency/launch.js';

const admin = { config: { permission: 'admin' } };
const privatePage = (fn) => async (req, reply) => {
  reply.header('Cache-Control', 'private, no-store');
  try { return await fn(req, reply); }
  catch (error) {
    if (!(error instanceof AgencyError)) throw error;
    if (wantsJson(req)) return reply.code(error.status).send({ error: error.code, message: error.message });
    if (req.method === 'POST') return reply.redirect('/agency/launch?' + new URLSearchParams({ error: error.message }), 303);
    return reply.code(error.status).type('text/plain').send(error.message);
  }
};

const page = (req, reply, view, title, model) => reply.page(view, {
  title, auth: req.auth, project: null, projects: [], embed: false, page: { slug: 'agency', title }, ...model,
});

function result(req, reply, data, message, fragment = '') {
  if (wantsJson(req)) return reply.send(data);
  return reply.redirect('/agency/launch?' + new URLSearchParams({ message }) + fragment, 303);
}

export const provisionHandler = privatePage(async (req, reply) => {
  const data = await provisionClient(req.auth, req.body || {});
  if (wantsJson(req)) return reply.code(data.replayed ? 200 : 201).send(data);
  const text = data.replayed ? 'This account already exists. Check snapshot history before retrying any setup.' :
    data.snapshot === 'needs_review' ? 'Client created. The setup snapshot needs review in Snapshots.' :
      'Client created. No invitation was sent and no payment was collected.';
  return result(req, reply, data, text, '#clients');
});

export function mountAgencyLaunch(app) {
  app.get('/agency/launch', admin, privatePage(async (req, reply) => {
    const model = await launchModel(req.auth, req.query);
    if (wantsJson(req)) return model;
    return page(req, reply, 'agency/launch.ejs', 'Agency setup', {
      ...model, message: String(req.query.message || ''), error: String(req.query.error || ''),
    });
  }));
  app.post('/agency/launch/clients', admin, provisionHandler);
  app.post('/agency/launch/clients/:id/invite', admin, privatePage(async (req, reply) => {
    const data = await inviteFirstOwner(req.auth, req.params.id, req.body || {});
    return result(req, reply, data, 'Owner invitation submitted for delivery.', '#clients');
  }));
  app.post('/agency/launch/intake', admin, privatePage(async (req, reply) => {
    const data = await setIntake(req.auth, req.body || {});
    return result(req, reply, data, data.paused ? 'New client accounts paused.' : 'New client accounts reopened.', '#clients');
  }));
  app.post('/agency/trust/:kind/:operation', admin, privatePage(async (req, reply) => {
    const { kind, operation } = req.params;
    const data = await changeDocument(req.auth, kind, operation, req.body || {});
    const message = { draft: 'Draft saved privately.', approve: 'Revision approved for publication. No public changes yet.',
      publish: 'Revision released on the selected domain.', withdraw: 'Public revision withdrawn.' }[operation];
    return result(req, reply, data, message, '#' + kind);
  }));
  app.get('/account/trust-audit', admin, privatePage(async (req, reply) => {
    const audit = await accessTrail(req.auth, req.query);
    if (wantsJson(req)) return audit;
    return page(req, reply, 'agency/audit.ejs', 'Workspace audit', { audit });
  }));
  app.get('/agency/audit.csv', admin, privatePage(async (req, reply) => {
    await directAgency(req.auth);
    const { events } = await accessTrail(req.auth, req.query);
    const columns = ['id', 'at', 'event', 'actor', 'reference'].map(key => ({ key }));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="agency-audit.csv"').send(toCsv(columns, events));
  }));

  for (const kind of ['terms', 'dpa']) {
    app.get(DOCUMENTS[kind].path, async (req, reply) => {
      const data = await publicDocuments(req.headers.host);
      let document = data.documents[kind] || null;
      // Dec 20, 2026: the platform's own /terms never falls back to the empty
      // shell — a published revision wins, otherwise the built-in terms serve.
      if (!document && kind === 'terms') {
        document = { title: DOCUMENTS[kind].title, body: DEFAULT_TERMS_BODY, name: data.name, published_at: DEFAULT_TERMS_PUBLISHED_AT };
      }
      const model = { title: DOCUMENTS[kind].title, name: document?.name || data.name, document };
      if (wantsJson(req)) return model;
      // Public chrome flip (Dec 23, 2026): the eyebrow shows the launched
      // product name when the resolved name is still the internal default
      // (config.appName); a publisher's own brand_name passes through.
      const displayName = model.name === config.appName ? PRODUCT_NAME : model.name;
      return reply.view('agency/public-policy.ejs', { ...model, name: displayName, appName: model.name, brandStyle: '', customerDoc: true }, { layout: 'layout-public.ejs' });
    });
  }
}
