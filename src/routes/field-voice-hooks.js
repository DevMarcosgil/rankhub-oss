// Public carrier webhooks for the AI Receptionist (RX-w7-03, migration 525): POST /hooks/voice/<token>/<kind>.
// Same shape as the Phone System's /hooks/phone (lane 16): no session and no CSRF (security.js allow-lists the
// path), the 32-hex token in the URL selects the project's settings, and the carrier's signature — checked
// against the project's own sealed Twilio auth token — is the credential. Unsigned, badly signed,
// unknown-token and not-ready requests all answer the same plain 404 and do nothing. Kinds:
//   voice         an inbound call arrived -> answer with the receptionist TwiML (greeting + transfer/record)
//   status        call status / dial outcome / recording action -> update the call-log row, create the lead
//   recording     a recording finished -> store its reference on the call-log row
//   transcription a transcription finished -> store it, summarize it, create the lead
// Nothing here places a call; the receptionist only ever answers.
import { consumeRateLimit } from '../security.js';
import { config } from '../config.js';
import { providerFor } from '../crm/phone/provider.js';
import { signedUrl } from '../crm/phone/webhooks.js';
import { response, say, hangup } from '../crm/phone/twiml.js';
import * as receptionist from '../field/receptionist.js';

const TOKEN = /^[a-f0-9]{32}$/;
const KINDS = new Set(['voice', 'status', 'recording', 'transcription']);
const MAX_BODY = 65536;
const base = () => String(config.appUrl || '').replace(/\/+$/, '');

export default async function voiceHookRoutes(app) {
  app.post('/hooks/voice/:token/:kind', { bodyLimit: MAX_BODY }, async (req, reply) => {
    const token = String(req.params.token || ''); const kind = String(req.params.kind || '');
    if (!TOKEN.test(token) || !KINDS.has(kind)) return reply.code(404).send({ error: 'not_found' });
    if (!await consumeRateLimit(`hook-voice:${token}`, { limit: 600, seconds: 60 }) || !await consumeRateLimit(`hook-voice-ip:${req.ip}`, { limit: 1200, seconds: 60 })) {
      return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    }
    const settings = await receptionist.settingsByToken(token);
    if (!settings) return reply.code(404).send({ error: 'not_found' });
    const scope = { workspaceId: settings.workspace_id, projectId: settings.project_id };
    const provider = await providerFor(scope.workspaceId, scope.projectId).catch(() => null);
    if (!provider) return reply.code(404).send({ error: 'not_found' });
    const params = req.body && typeof req.body === 'object' ? Object.fromEntries(Object.entries(req.body).filter(([k, v]) => k !== '_csrf' && typeof v === 'string')) : {};
    const signature = String(req.headers['x-twilio-signature'] || '');
    if (!provider.validateWebhook({ url: signedUrl(req.raw.url), params, signature })) return reply.code(403).send({ error: 'bad_signature' });
    try {
      if (kind === 'voice') {
        // Not ready (no trial/plan, trial over) is an honest refusal, never a simulated answer.
        const status = await receptionist.receptionistStatus(scope);
        if (!status.ready) return reply.code(200).type('text/xml; charset=utf-8').send(response(say('Sorry, this number is not in service right now. Please try again later.'), hangup()));
        const hook = `${base()}/hooks/voice/${token}`;
        const xml = receptionist.answerTwiml(settings, { statusUrl: `${hook}/status`, recordingUrl: `${hook}/recording`, transcriptionUrl: `${hook}/transcription` });
        await receptionist.ingestEvent(settings, 'status', { ...params, CallStatus: 'in-progress' }).catch(() => {});
        return reply.code(200).type('text/xml; charset=utf-8').send(xml);
      }
      await receptionist.ingestEvent(settings, kind, params);
      return reply.code(200).send({ ok: true });
    } catch (e) {
      req.log.error({ err: e }, 'voice webhook failed');
      if (kind === 'voice') return reply.code(200).type('text/xml; charset=utf-8').send(response(say('Sorry, something went wrong. Please try again later.'), hangup()));
      return reply.code(200).send({ ok: true }); // an event is already saved or lost; a carrier retry would only duplicate it
    }
  });
}
