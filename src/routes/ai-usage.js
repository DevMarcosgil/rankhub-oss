import { workspaceAiUsage, formatMicro } from '../ai/workspace-caps.js';

export default async function aiUsageRoutes(app) {
  app.get('/billing/ai-usage',async (req,reply) => {
    reply.header('Cache-Control','private, no-store');
    const auth = req.auth;
    if (!auth) return reply.redirect('/login?next=/billing/ai-usage');
    if (auth.kind !== 'session' || auth.internal || auth.support || auth.impersonator ||
        auth.user.role !== 'owner' || !auth.user.email_verified_at || req.headers.authorization ||
        req.query?.project || req.query?.workspace_id) {
      return reply.code(403).send('AI usage requires a verified workspace owner session.');
    }
    if (Object.keys(req.query || {}).length) return reply.code(400).send('This page takes no parameters.');
    const usage = await workspaceAiUsage(auth.workspace.id);
    return reply.page('billing/ai-usage.ejs',{title:'AI usage',auth,projects:[],project:null,embed:false,usage,usd:formatMicro});
  });
}
