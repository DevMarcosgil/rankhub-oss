// Routes for the paid public signup lane (src/signup-billing.js). The /signup GET/POST
// branching itself lives in src/app.js next to the legacy signup handlers; this module
// carries the post-checkout landing page. Importing it also loads signup-billing.js,
// which registers the rental handler into the Stripe webhook (src/stripe-billing.js).
import '../signup-billing.js';

export default async function paidSignupRoutes(app) {
  // Information only -- deliberately. Stripe's signed webhook is the sole provisioning
  // trigger; this page tells the buyer what happens next and activates nothing, so a
  // buyer who lands here before the webhook lands is told to wait for the email, and a
  // buyer who lands here without paying gets nothing.
  app.get('/signup/complete', async (req, reply) => {
    if (req.auth) return reply.redirect('/overview');
    return reply.view('public/paid-signup-complete.ejs', { title: 'Payment received' }, { layout: 'layout-public.ejs' });
  });
}
