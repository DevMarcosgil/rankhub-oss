// test/ghl-batch-c.db.test.js - GHL Batch C (19 Communities W8.2 rows) against MariaDB. Every Batch C flag defaults
// off; tests turn flags on by writing config.crm directly, like the other flag suites. Nothing here sends: no live
// provider is configured (the processor is the repo's own test fake) and every send-shaped path is asserted as a
// blocked draft in crm_messages, never queued or sent.
// Run one file at a time: TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import https from 'node:https';
import { EventEmitter } from 'node:events';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const courses = await import('../src/memberships/courses.js');
const members = await import('../src/memberships/members.js');
const access = await import('../src/memberships/access.js');
const community = await import('../src/memberships/community.js');
const portal = await import('../src/memberships/portal.js');
const purchase = await import('../src/memberships/purchase.js');
const sweeps = await import('../src/memberships/sweeps.js');
const memWf = await import('../src/memberships/workflow.js');
const orders = await import('../src/crm/pay-orders.js');
const online = await import('../src/crm/online-pay.js');
const proc = await import('../src/crm/processor/index.js');
const filters = await import('../src/crm/contact-filters.js');
const groupsCore = await import('../src/memberships/groups-core.js');

const FLAGS = ['membershipOfferPurchase', 'membershipResultEmails', 'membershipOfferCheckout', 'membershipOneClickUpsell',
  'membershipUnlockKinds', 'membershipCertExpiry', 'membershipLessonComments', 'membershipPlayerThemes',
  'communityGroupStyle', 'communityTags', 'communityLinkPreviews', 'communityGroupOwner', 'communityEvents',
  'communitySearch', 'communityJoinRequests', 'communityChannelTools', 'communityGroupFilter'];
before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const f of FLAGS) config.crm[f] = false; proc.useProcessorForTests(null); await closePool(); });
beforeEach(async () => { for (const f of FLAGS) config.crm[f] = false; proc.useProcessorForTests(null); await resetTables(); });
const on = (...fs) => { for (const f of fs) config.crm[f] = true; };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId, role: 'owner' } };
}
const contact = (t, name, email = '') => tx((db) => createContact(db, t.scope, { name, email }));
const count = async (sql, args = []) => Number((await one(sql, args)).n);
const msgsTo = async (t, destination) => q('SELECT status, subject FROM crm_messages WHERE workspace_id=? AND project_id=? AND destination=? ORDER BY id', [t.workspaceId, t.projectId, destination]);

async function priced(t, cents = 5000) {
  const prod = await q('INSERT INTO crm_products (workspace_id, project_id, name, price_cents) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Seat product', cents]);
  const price = await q('INSERT INTO crm_prices (workspace_id, project_id, product_id, label, amount_cents) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, prod.insertId, 'Seat', cents]);
  return { productId: Number(prod.insertId), priceId: Number(price.insertId) };
}
// A group with a General channel and the named members joined.
async function groupWith(t, names = ['Mia Member']) {
  const g = await community.saveGroup(t.scope, { title: 'Crew', access: 'open' });
  const chan = await one('SELECT id FROM mem_channels WHERE group_id=? AND workspace_id=? ORDER BY id', [g.id, t.workspaceId]);
  const ms = [];
  for (const name of names) {
    const m = await members.addMember(t.scope, { name, email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}-${t.projectId}@example.com` });
    await community.addMemberToGroup(t.scope, { group_id: g.id, member_id: m.id });
    ms.push(await members.readMember(t.scope, m.id));
  }
  return { groupId: Number(g.id), channelId: Number(chan.id), members: ms };
}
const actor = (member) => ({ kind: 'member', member });

// ---------- the flags themselves ----------
test('all Batch C flags default off', async () => {
  for (const f of FLAGS) assert.equal(config.crm[f], false, `${f} must default off`);
});

// ---------- GHL-204: a paid order grants the offers whose price was bought ----------
test('GHL-204: flag off grants nothing; on, orderPaid grants once and the buyer becomes a member', async () => {
  const t = await tenant('g204@example.com');
  const { priceId } = await priced(t);
  const course = await courses.saveCourse(t.scope, { title: 'Roofing 101' });
  const offer = await access.saveOffer(t.scope, { title: 'Seat offer', price_id: priceId, course_ids: [course.id] });
  const buyer = await contact(t, 'Buyer One', 'buyer204@example.com');
  const mkOrder = async () => {
    const o = await q('INSERT INTO crm_orders (workspace_id, project_id, number, contact_id, status, request_key) VALUES (?,?,?,?,?,?)',
      [t.workspaceId, t.projectId, `O-${crypto.randomUUID().slice(0, 8)}`, buyer.id, 'pending', crypto.randomUUID()]);
    await q('INSERT INTO crm_order_lines (workspace_id, project_id, order_id, price_id, description, quantity_milli, unit_price_cents, line_total_cents) VALUES (?,?,?,?,?,?,?,?)',
      [t.workspaceId, t.projectId, o.insertId, priceId, 'Seat', 1000, 5000, 5000]);
    return Number(o.insertId);
  };
  const o1 = await mkOrder();
  await tx((db) => orders.orderPaid(db, t.scope, { order_id: o1 }, null));
  assert.equal(await count('SELECT COUNT(*) AS n FROM mem_purchase_grants WHERE workspace_id=?', [t.workspaceId]), 0, 'flag off: no grant');
  on('membershipOfferPurchase');
  const o2 = await mkOrder();
  await tx((db) => orders.orderPaid(db, t.scope, { order_id: o2 }, null));
  assert.equal(await count('SELECT COUNT(*) AS n FROM mem_purchase_grants WHERE workspace_id=? AND offer_id=?', [t.workspaceId, offer.id]), 1);
  const member = await one('SELECT id FROM mem_members WHERE workspace_id=? AND contact_id=?', [t.workspaceId, buyer.id]);
  assert.ok(member, 'the buyer contact became a member');
  assert.equal(await count("SELECT COUNT(*) AS n FROM mem_access WHERE workspace_id=? AND member_id=? AND offer_id=? AND status='active'", [t.workspaceId, member.id, offer.id]), 1);
  // A replayed payment for the same order grants nothing twice (orderPaid itself is idempotent; a second order at
  // the same price is a new purchase and grants through its own claim row, still one active access row).
  const o3 = await mkOrder();
  await tx((db) => orders.orderPaid(db, t.scope, { order_id: o3 }, null));
  assert.equal(await count("SELECT COUNT(*) AS n FROM mem_access WHERE workspace_id=? AND member_id=? AND offer_id=? AND status='active'", [t.workspaceId, member.id, offer.id]), 1);
  // Sending stays off: every message this made is a blocked draft.
  const msgs = await q('SELECT status FROM crm_messages WHERE workspace_id=?', [t.workspaceId]);
  assert.ok(msgs.length > 0 && msgs.every((m) => m.status === 'blocked'), 'all messages are blocked drafts');
});

// ---------- D-A4-104 + GHL-217: the checkout link and the portal Buy button ----------
test('D-A4-104/GHL-217: a priced offer gets a checkout token only with the flag on; buying places a real order', async () => {
  const t = await tenant('g104@example.com');
  const { priceId } = await priced(t);
  const course = await courses.saveCourse(t.scope, { title: 'Roofing 101' });
  const plain = await access.saveOffer(t.scope, { title: 'Plain', price_id: priceId, course_ids: [course.id] });
  assert.equal((await one('SELECT checkout_token FROM mem_offers WHERE id=?', [plain.id])).checkout_token, null, 'flag off: no token');
  on('membershipOfferCheckout');
  const offer = await access.saveOffer(t.scope, { title: 'For sale', price_id: priceId, course_ids: [course.id] });
  const token = (await one('SELECT checkout_token FROM mem_offers WHERE id=?', [offer.id])).checkout_token;
  assert.match(token, /^[a-f0-9]{32}$/);
  const page = await purchase.checkoutFor(token);
  assert.equal(page.offer.title, 'For sale');
  assert.equal(page.price.amount_cents, 5000);
  assert.deepEqual(page.courses, ['Roofing 101']);
  assert.equal(await purchase.checkoutFor('f'.repeat(32)), null);
  // Placing an order goes through the store's own readiness check, so the project needs its (fake) processor account.
  proc.useProcessorForTests(proc.createFake());
  await online.saveAccount(t.scope, { secret_key: ['sk', 'test', 'abcdefghijklmnop1234'].join('_'), webhook_secret: ['whsec', 'fixture', 'secret', 'value1'].join('_'), online_enabled: '1', methods: ['card'] });
  const bought = await purchase.buyOffer(token, { name: 'New Buyer', email: 'new@rankhub-fixtures.com' });
  assert.ok(bought.order_id && bought.request_key);
  assert.match(bought.done_url, new RegExp(`/share/offer/${token}/done\\?order=${bought.order_id}&k=`));
  const order = await one('SELECT status, contact_id FROM crm_orders WHERE id=?', [bought.order_id]);
  assert.equal(order.status, 'pending');
  // GHL-217: a member whose course names this offer as its upsell sees a Buy link on the portal home.
  const base = await courses.saveCourse(t.scope, { title: 'Starter', upsell_offer_id: offer.id });
  const cat = await courses.saveCategory(t.scope, { course_id: base.id, title: 'Start' });
  await courses.saveLesson(t.scope, { course_id: base.id, category_id: cat.id, title: 'One', kind: 'text', body: 'x' });
  await courses.setCourseStatus(t.scope, { course_id: base.id, status: 'published' });
  const free = await access.saveOffer(t.scope, { title: 'Free starter', course_ids: [base.id] });
  const m = await members.addMember(t.scope, { name: 'Mia Member', email: 'mia217@example.com' });
  await tx((db) => access.grantOffer(db, t.scope, m.id, free.id, { source: 'staff', welcome: false }));
  const member = await members.readMember(t.scope, m.id);
  const home = await portal.homeView({ scope: t.scope, member, settings: await members.settings(t.scope) });
  const up = home.upsells.find((u) => u.id === Number(offer.id));
  assert.ok(up?.buy_url?.endsWith(token), 'the upsell carries its buy link');
  assert.equal(up.price_cents, 5000);
});

// ---------- GHL-218: the one-click upsell on a saved card (fake processor) ----------
test('GHL-218: after a paid purchase the upsell is offered, one confirm charges the saved card and grants it', async () => {
  const t = await tenant('g218@example.com');
  on('membershipOfferPurchase', 'membershipOfferCheckout', 'membershipOneClickUpsell');
  proc.useProcessorForTests(proc.createFake());
  await online.saveAccount(t.scope, { secret_key: ['sk', 'test', 'abcdefghijklmnop1234'].join('_'), webhook_secret: ['whsec', 'fixture', 'secret', 'value1'].join('_'), online_enabled: '1', methods: ['card'] });
  const basePrice = await priced(t, 5000);
  const upPrice = await priced(t, 3000);
  const upCourse = await courses.saveCourse(t.scope, { title: 'Advanced' });
  const upsell = await access.saveOffer(t.scope, { title: 'Advanced seat', price_id: upPrice.priceId, course_ids: [upCourse.id] });
  const course = await courses.saveCourse(t.scope, { title: 'Starter', upsell_offer_id: upsell.id });
  const offer = await access.saveOffer(t.scope, { title: 'Starter seat', price_id: basePrice.priceId, course_ids: [course.id] });
  const token = (await one('SELECT checkout_token FROM mem_offers WHERE id=?', [offer.id])).checkout_token;
  const bought = await purchase.buyOffer(token, { name: 'Card Buyer', email: 'card@rankhub-fixtures.com' });
  const order = await one('SELECT contact_id FROM crm_orders WHERE id=?', [bought.order_id]);
  await q('INSERT INTO crm_pay_customers (workspace_id, project_id, contact_id, provider, customer_ref) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, order.contact_id, 'stripe', 'cus_fixture1']);
  await q('INSERT INTO crm_pay_methods (workspace_id, project_id, contact_id, provider, method_ref, brand, last4, is_default) VALUES (?,?,?,?,?,?,?,1)', [t.workspaceId, t.projectId, order.contact_id, 'stripe', 'pm_fixture1', 'Visa', '4242']);
  // Before payment there is nothing to upsell against.
  assert.equal((await purchase.upsellState(token, bought.order_id, bought.request_key)).state, 'waiting');
  await tx((db) => orders.orderPaid(db, t.scope, { order_id: bought.order_id }, null));
  const st = await purchase.upsellState(token, bought.order_id, bought.request_key);
  assert.equal(st.state, 'ready');
  assert.equal(st.upsell.id, Number(upsell.id));
  assert.equal(st.cards[0].last4, '4242');
  const done = await purchase.confirmUpsell(token, { order_id: bought.order_id, request_key: bought.request_key, upsell_offer_id: upsell.id, method_id: st.cards[0].id });
  assert.equal(done.charged, true, JSON.stringify(done));
  const member = await one('SELECT id FROM mem_members WHERE workspace_id=? AND contact_id=?', [t.workspaceId, order.contact_id]);
  assert.equal(await count("SELECT COUNT(*) AS n FROM mem_access WHERE workspace_id=? AND member_id=? AND offer_id=? AND status='active'", [t.workspaceId, member.id, upsell.id]), 1, 'the upsell was granted by its own payment');
  // With the flag off the state reads off, and a confirm is refused.
  config.crm.membershipOneClickUpsell = false;
  assert.equal((await purchase.upsellState(token, bought.order_id, bought.request_key)).state, 'off');
  await assert.rejects(() => purchase.confirmUpsell(token, { order_id: bought.order_id, request_key: bought.request_key, upsell_offer_id: upsell.id }), /not turned on/);
});

// ---------- D-A4-105: the price on the course form ----------
test('D-A4-105: a course price keeps a hidden single-course offer; clearing it archives the offer', async () => {
  const t = await tenant('g105@example.com');
  const { priceId } = await priced(t, 7500);
  const plain = await courses.saveCourse(t.scope, { title: 'Unpriced', price_id: priceId });
  assert.equal((await purchase.courseCheckout(t.scope, plain.id)).price_id, null, 'flag off: the price is ignored');
  on('membershipOfferCheckout');
  const c = await courses.saveCourse(t.scope, { title: 'Priced course', price_id: priceId });
  const co = await purchase.courseCheckout(t.scope, c.id);
  assert.equal(co.price_id, priceId);
  assert.equal(co.amount_cents, 7500);
  assert.match(co.checkout_token, /^[a-f0-9]{32}$/);
  assert.equal(await count('SELECT COUNT(*) AS n FROM mem_offers WHERE workspace_id=? AND auto_course=1', [t.workspaceId]), 1);
  assert.equal((await access.listOffers(t.scope)).some((o) => o.title === 'Priced course'), false, 'the course offer stays out of the offers list');
  const page = await purchase.checkoutFor(co.checkout_token);
  assert.deepEqual(page.courses, ['Priced course']);
  await courses.saveCourse(t.scope, { id: c.id, title: 'Priced course', price_id: '' });
  assert.equal((await purchase.courseCheckout(t.scope, c.id)).price_id, null, 'cleared: no live checkout');
  assert.equal(await purchase.checkoutFor(co.checkout_token), null, 'the old link is dead');
});

// ---------- GHL-224: unlock kinds ----------
test('GHL-224: all / days / buy unlock rules beside the level kind', async () => {
  const t = await tenant('g224@example.com');
  const course = await courses.saveCourse(t.scope, { title: 'Unlocked course' });
  const offer = await access.saveOffer(t.scope, { title: 'Unlock offer', course_ids: [course.id] });
  const { groupId, members: [mia] } = await groupWith(t);
  // Flag off: a kind in the input is not stored; the rule stays a level rule.
  await community.saveUnlockRule(t.scope, { group_id: groupId, offer_id: offer.id, kind: 'all', min_level: 3 });
  assert.equal((await one('SELECT kind FROM mem_unlock_rules WHERE group_id=? AND offer_id=?', [groupId, offer.id])).kind, 'level');
  on('membershipUnlockKinds');
  await community.saveUnlockRule(t.scope, { group_id: groupId, offer_id: offer.id, kind: 'all' });
  const held = async () => count("SELECT COUNT(*) AS n FROM mem_access WHERE workspace_id=? AND member_id=? AND offer_id=? AND status='active'", [t.workspaceId, mia.id, offer.id]);
  assert.equal(await held(), 0, 'the level-3 rule has not fired for a level-1 member');
  // Re-running the group's unlocks (as a join does) applies the all rule.
  await tx((db) => groupsCore.applyUnlocks(db, t.scope, groupId, mia.id, 1));
  assert.equal(await held(), 1, 'the all rule granted the offer');
});

test('GHL-224: a days rule waits for the sweep; a buy rule never grants by itself and shows a Buy button', async () => {
  const t = await tenant('g224b@example.com');
  on('membershipUnlockKinds', 'membershipOfferCheckout');
  const { priceId } = await priced(t, 2000);
  const course = await courses.saveCourse(t.scope, { title: 'Later course' });
  const offer = await access.saveOffer(t.scope, { title: 'Later offer', price_id: priceId, course_ids: [course.id] });
  const { groupId, channelId, members: [mia] } = await groupWith(t);
  await community.saveUnlockRule(t.scope, { group_id: groupId, offer_id: offer.id, kind: 'days', days: 7 });
  const held = async () => count("SELECT COUNT(*) AS n FROM mem_access WHERE workspace_id=? AND member_id=? AND offer_id=? AND status='active'", [t.workspaceId, mia.id, offer.id]);
  assert.equal(await sweeps.daysUnlockGrants(), 0, 'not due yet');
  assert.equal(await held(), 0);
  await q('UPDATE mem_group_members SET joined_at = DATE_SUB(NOW(), INTERVAL 8 DAY) WHERE group_id=? AND member_id=?', [groupId, mia.id]);
  assert.equal(await sweeps.daysUnlockGrants(), 1, 'due after 8 days');
  assert.equal(await held(), 1);
  // Buy rule: a second offer, never granted by unlocks; the group page offers it for sale instead.
  const course2 = await courses.saveCourse(t.scope, { title: 'Buy course' });
  const offer2 = await access.saveOffer(t.scope, { title: 'Buy offer', price_id: priceId, course_ids: [course2.id] });
  await community.saveUnlockRule(t.scope, { group_id: groupId, offer_id: offer2.id, kind: 'buy' });
  await sweeps.daysUnlockGrants();
  assert.equal(await count("SELECT COUNT(*) AS n FROM mem_access WHERE workspace_id=? AND member_id=? AND offer_id=? AND status='active'", [t.workspaceId, mia.id, offer2.id]), 0);
  const view = await community.groupView(t.scope, actor(mia), groupId, { channelId });
  const bo = (view.buy_offers || []).find((b) => b.offer_id === Number(offer2.id));
  assert.ok(bo?.buy_url, 'the buy rule shows a Buy button');
  assert.equal(bo.price_cents, 2000);
});

// ---------- D-A4-109: certificate expiry ----------
test('D-A4-109: a design can say how long a credential stays valid; the sweep reminds once, as a blocked draft', async () => {
  const t = await tenant('g109@example.com');
  const course = await courses.saveCourse(t.scope, { title: 'Cert course' });
  const m = await members.addMember(t.scope, { name: 'Mia Member', email: 'mia109@example.com' });
  const member = await members.readMember(t.scope, m.id);
  const plain = await courses.saveTemplate(t.scope, { name: 'Plain', heading: 'Certificate', body_text: 'Done', valid_days: 30 });
  assert.equal((await one('SELECT valid_days FROM mem_cert_templates WHERE id=?', [plain.id])).valid_days, null, 'flag off: valid days are not stored');
  on('membershipCertExpiry');
  const tpl = await courses.saveTemplate(t.scope, { name: 'Timed', heading: 'Certificate', body_text: 'Done', valid_days: 30 });
  assert.equal(Number((await one('SELECT valid_days FROM mem_cert_templates WHERE id=?', [tpl.id])).valid_days), 30);
  await courses.saveCourse(t.scope, { id: course.id, title: 'Cert course', certificate_template_id: tpl.id });
  const issued = await courses.issueManual(t.scope, { member_id: member.id, course_id: course.id });
  const cred = await one('SELECT expires_at FROM mem_credentials WHERE id=?', [issued.id]);
  assert.ok(cred.expires_at, 'the credential carries an expiry');
  const listed = await courses.listCredentials(t.scope);
  assert.equal(listed.find((c) => Number(c.id) === Number(issued.id)).expired, false);
  // Six days left: the reminder goes out once, as a blocked draft, and is marked so it is not repeated.
  await q('UPDATE mem_credentials SET expires_at = DATE_ADD(NOW(), INTERVAL 6 DAY) WHERE id=?', [issued.id]);
  assert.equal(await sweeps.credentialReminders(), 1);
  const to = await msgsTo(t, 'mia109@example.com');
  assert.equal(to.length, 1);
  assert.equal(to[0].status, 'blocked');
  assert.match(to[0].subject, /expires on/);
  assert.equal(await sweeps.credentialReminders(), 0, 'no second reminder');
  // Past the date, the list says expired.
  await q('UPDATE mem_credentials SET expires_at = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE id=?', [issued.id]);
  assert.equal((await courses.listCredentials(t.scope)).find((c) => Number(c.id) === Number(issued.id)).expired, true);
});

// ---------- GHL-208: result emails through the guarded queue ----------
test('GHL-208: quiz results draft only with the flag off; on, learner + admin are queued as blocked drafts', async () => {
  const build = async (t) => {
    const c = await courses.saveCourse(t.scope, { title: 'Quiz course' });
    const cat = await courses.saveCategory(t.scope, { course_id: c.id, title: 'Start' });
    const lesson = await courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'Check', kind: 'quiz' });
    await courses.saveQuiz(t.scope, { lesson_id: lesson.id, title: 'Quick check', pass_pct: 60, email_learner: 1, questions: [{ key: 'q1', type: 'choice', label: 'Pick A', options: ['A', 'B'], correct: [0], points: 1 }] });
    await courses.setCourseStatus(t.scope, { course_id: c.id, status: 'published' });
    const offer = await access.saveOffer(t.scope, { title: 'All', course_ids: [c.id] });
    const m = await members.addMember(t.scope, { name: 'Mia Member', email: `mia208-${t.projectId}@example.com` });
    await tx((db) => access.grantOffer(db, t.scope, m.id, offer.id, { source: 'staff', welcome: false }));
    return { lesson, member: await members.readMember(t.scope, m.id) };
  };
  const t1 = await tenant('g208a@example.com');
  const a = await build(t1);
  await courses.submitQuiz(t1.scope, a.member, a.lesson.id, { q1: 0 });
  const offMsgs = await msgsTo(t1, a.member.email);
  assert.equal(offMsgs.length, 1, 'flag off: the old draft-only path writes one draft');
  assert.equal(offMsgs[0].status, 'blocked');
  const t2 = await tenant('g208b@example.com');
  on('membershipResultEmails');
  await members.saveSettings(t2.scope, { result_admin_email: 'admin208@example.com' });
  const b = await build(t2);
  await courses.submitQuiz(t2.scope, b.member, b.lesson.id, { q1: 0 });
  const learner = await msgsTo(t2, b.member.email);
  const admin = await msgsTo(t2, 'admin208@example.com');
  assert.equal(learner.length, 1);
  assert.equal(admin.length, 1, 'the admin address gets its copy');
  assert.ok([...learner, ...admin].every((m) => m.status === 'blocked'), 'sending stays off: blocked drafts only');
  // An assignment grade emails too, pass or fail.
  const c2 = await courses.saveCourse(t2.scope, { title: 'Work course' });
  const cat2 = await courses.saveCategory(t2.scope, { course_id: c2.id, title: 'Start' });
  const al = await courses.saveLesson(t2.scope, { course_id: c2.id, category_id: cat2.id, title: 'Do it', kind: 'assignment' });
  await courses.setCourseStatus(t2.scope, { course_id: c2.id, status: 'published' });
  const offer2 = await access.saveOffer(t2.scope, { title: 'All 2', course_ids: [c2.id] });
  await tx((db) => access.grantOffer(db, t2.scope, b.member.id, offer2.id, { source: 'staff', welcome: false }));
  const sub = await courses.submitAssignment(t2.scope, b.member, al.id, 'my answer');
  await courses.gradeSubmission(t2.scope, { submission_id: sub.id, status: 'passed' });
  assert.equal((await msgsTo(t2, b.member.email)).length, 2, 'the grade emailed the learner as well');
});

// ---------- D-A4-113: lesson comments ----------
test('D-A4-113: lesson comments follow the lesson mode, and staff can moderate', async () => {
  const t = await tenant('g113@example.com');
  const c = await courses.saveCourse(t.scope, { title: 'Talk course' });
  const cat = await courses.saveCategory(t.scope, { course_id: c.id, title: 'Start' });
  const lesson = await courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'One', kind: 'text', body: 'x' });
  await courses.setCourseStatus(t.scope, { course_id: c.id, status: 'published' });
  const offer = await access.saveOffer(t.scope, { title: 'All', course_ids: [c.id] });
  const m = await members.addMember(t.scope, { name: 'Mia Member', email: 'mia113@example.com' });
  await tx((db) => access.grantOffer(db, t.scope, m.id, offer.id, { source: 'staff', welcome: false }));
  const member = await members.readMember(t.scope, m.id);
  await assert.rejects(() => courses.postLessonComment(t.scope, member, lesson.id, 'hi'), /not turned on/, 'flag off refuses');
  on('membershipLessonComments');
  const posted = await courses.postLessonComment(t.scope, member, lesson.id, 'First thought');
  let list = await courses.listLessonComments(t.scope, member, lesson.id);
  assert.equal(list.mode, 'on');
  assert.deepEqual(list.comments.map((x) => x.body), ['First thought']);
  await courses.saveLesson(t.scope, { id: lesson.id, course_id: c.id, category_id: cat.id, title: 'One', kind: 'text', comments_mode: 'locked' });
  await assert.rejects(() => courses.postLessonComment(t.scope, member, lesson.id, 'second'), /locked/);
  list = await courses.listLessonComments(t.scope, member, lesson.id);
  assert.equal(list.comments.length, 1, 'locked still shows the thread');
  await courses.saveLesson(t.scope, { id: lesson.id, course_id: c.id, category_id: cat.id, title: 'One', kind: 'text', comments_mode: 'off' });
  await assert.rejects(() => courses.postLessonComment(t.scope, member, lesson.id, 'third'), /turned off/);
  list = await courses.listLessonComments(t.scope, member, lesson.id);
  assert.deepEqual(list, { mode: 'off', comments: [] });
  const staff = await courses.listLessonCommentsStaff(t.scope, lesson.id);
  assert.equal(staff.length, 1);
  await courses.moderateLessonComment(t.scope, { comment_id: posted.id, action: 'hide' });
  await courses.saveLesson(t.scope, { id: lesson.id, course_id: c.id, category_id: cat.id, title: 'One', kind: 'text', comments_mode: 'on' });
  list = await courses.listLessonComments(t.scope, member, lesson.id);
  assert.equal(list.comments.length, 0, 'a hidden comment leaves the member thread');
});

// ---------- D-A4-115: player themes ----------
test('D-A4-115: player settings persist only with the flag on, and the course page reads them', async () => {
  const t = await tenant('g115@example.com');
  await members.saveSettings(t.scope, { player_theme: 'dark', player_progress: 0 });
  let st = await members.settings(t.scope);
  assert.equal('player_theme' in st, false, 'flag off: the keys are not even read back');
  on('membershipPlayerThemes');
  await members.saveSettings(t.scope, { player_form: '1', player_theme: 'dark', player_progress: 0, player_outline: 1, player_instructor: 1 });
  st = await members.settings(t.scope);
  assert.equal(st.player_theme, 'dark');
  assert.equal(Number(st.player_progress), 0);
  const teacher = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'teach115@example.com', 'Tess Teacher', 'x', 'member']);
  const c = await courses.saveCourse(t.scope, { title: 'Player course' });
  await q('UPDATE mem_courses SET created_by=? WHERE id=?', [teacher.insertId, c.id]);
  const cat = await courses.saveCategory(t.scope, { course_id: c.id, title: 'Start' });
  await courses.saveLesson(t.scope, { course_id: c.id, category_id: cat.id, title: 'One', kind: 'text', body: 'x' });
  await courses.setCourseStatus(t.scope, { course_id: c.id, status: 'published' });
  const offer = await access.saveOffer(t.scope, { title: 'All', course_ids: [c.id] });
  const m = await members.addMember(t.scope, { name: 'Mia Member', email: 'mia115@example.com' });
  await tx((db) => access.grantOffer(db, t.scope, m.id, offer.id, { source: 'staff', welcome: false }));
  const member = await members.readMember(t.scope, m.id);
  const view = await portal.courseView({ scope: t.scope, member, settings: st }, c.id);
  assert.equal(view.player.theme, 'dark');
  assert.equal(view.player.progress, false);
  assert.equal(view.course.instructor, 'Tess Teacher');
});

// ---------- D-A4-124: group style ----------
test('D-A4-124: theme, tab labels, pinned and sanitised CSS on a group', async () => {
  const t = await tenant('g124@example.com');
  const plain = await community.saveGroup(t.scope, { title: 'Plain', theme: 'dark', pinned: 1 });
  const prow = await one('SELECT theme, pinned FROM mem_groups WHERE id=?', [plain.id]);
  assert.equal(prow.theme, null, 'flag off: style fields are not stored');
  assert.equal(Number(prow.pinned), 0);
  on('communityGroupStyle');
  const g = await community.saveGroup(t.scope, { title: 'Styled', theme: 'dark', pinned: 1, tab_labels: JSON.stringify({ posts: 'Chat' }), custom_css: 'h1 { color: red } a { background-image: url(https://evil.example) }' });
  const row = await one('SELECT theme, pinned, custom_css FROM mem_groups WHERE id=?', [g.id]);
  assert.equal(row.theme, 'dark');
  assert.equal(Number(row.pinned), 1);
  assert.doesNotMatch(row.custom_css, /url\(/);
  const { members: [mia] } = await groupWith(t);
  await community.addMemberToGroup(t.scope, { group_id: g.id, member_id: mia.id });
  const view = await community.groupView(t.scope, actor(mia), g.id, {});
  assert.equal(view.group.theme, 'dark');
  assert.equal(view.group.tabs.posts, 'Chat');
  assert.match(view.group.css, /^\.grp h1 \{ color: red \}$/);
  const mine = await community.groupsFor(t.scope, mia);
  assert.equal(mine.mine[0].id, Number(g.id), 'the pinned group sorts first');
});

// ---------- D-A4-128: channel privacy conversion (rides the channel-tools flag) ----------
test('D-A4-128: making a channel private grants its current members; opening it revokes them', async () => {
  const t = await tenant('g128@example.com');
  on('communityChannelTools');
  const { groupId, members: [mia, noah] } = await groupWith(t, ['Mia Member', 'Noah Member']);
  const chan = await community.saveChannel(t.scope, { group_id: groupId, name: 'Tips' });
  const grants = async () => count("SELECT COUNT(*) AS n FROM mem_channel_members WHERE workspace_id=? AND channel_id=? AND status='active'", [t.workspaceId, chan.id]);
  assert.equal(await grants(), 0);
  await community.saveChannel(t.scope, { id: chan.id, group_id: groupId, name: 'Tips', private: 1 });
  assert.equal(await grants(), 2, 'both current members were granted');
  await community.saveChannel(t.scope, { id: chan.id, group_id: groupId, name: 'Tips', private: 0 });
  assert.equal(await grants(), 0, 'opening the channel revoked the grants');
});

// ---------- D-A4-129 + D-A4-130: tags and link previews ----------
test('D-A4-129/D-A4-130: tags resolve to members and channels with a notice; a video link previews itself', async (ctx) => {
  const t = await tenant('g129@example.com');
  on('communityTags', 'communityLinkPreviews');
  const { groupId, channelId, members: [mia, noah] } = await groupWith(t, ['Mia Member', 'Noah Member']);
  const noticesBefore = await count('SELECT COUNT(*) AS n FROM mem_notifications WHERE workspace_id=? AND member_id=?', [t.workspaceId, mia.id]);
  const post = await community.createPost(t.scope, actor(noah), { group_id: groupId, channel_id: channelId, title: 'Hi', body: 'Hi @Mia Member, watch https://youtu.be/dQw4w9WgXcQ and see #general' });
  assert.equal(await count("SELECT COUNT(*) AS n FROM mem_post_tags WHERE workspace_id=? AND target_kind='post' AND target_id=?", [t.workspaceId, post.id]), 2);
  assert.equal(await count('SELECT COUNT(*) AS n FROM mem_notifications WHERE workspace_id=? AND member_id=?', [t.workspaceId, mia.id]), noticesBefore + 1, 'the tagged member was notified');
  const prev = await one("SELECT kind, provider, external_id, status FROM mem_post_previews WHERE workspace_id=? AND target_kind='post' AND target_id=?", [t.workspaceId, post.id]);
  assert.deepEqual([prev.kind, prev.provider, prev.external_id, prev.status], ['video', 'youtube', 'dQw4w9WgXcQ', 'ready']);
  const view = await community.groupView(t.scope, actor(mia), groupId, { channelId });
  const shown = view.posts.find((p) => Number(p.id) === Number(post.id));
  assert.ok(shown.body_parts.some((x) => x.t === 'link' && x.kind === 'member'), 'the member tag renders as a link part');
  assert.equal(shown.preview.provider, 'youtube');
  // Stub the actual after-commit request. Calling fetchPreview a second time with
  // a fake fetch leaves the first request free to reopen the DB pool after teardown.
  ctx.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }]);
  let finish;
  const request = ctx.mock.method(https, 'request', (url, options, respond) => {
    const req = new EventEmitter();
    req.destroy = err => { req.emit('error', err); req.emit('close'); };
    req.end = () => {
      finish = () => {
        const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {} });
        respond(res);
        res.emit('data', Buffer.from('<html><head><meta property="og:title" content="A Story"><meta property="og:description" content="Words"></head></html>'));
        res.emit('end');
        req.emit('close');
      };
    };
    return req;
  });
  const post2 = await community.createPost(t.scope, actor(noah), { group_id: groupId, channel_id: channelId, title: 'Link', body: 'Read https://example.com/story' });
  const preview = () => one("SELECT status, title FROM mem_post_previews WHERE workspace_id=? AND project_id=? AND target_kind='post' AND target_id=?",
    [t.workspaceId, t.projectId, post2.id]);
  const pending = await preview();
  assert.equal(request.mock.callCount(), 1);
  assert.equal(request.mock.calls[0].arguments[0].href, 'https://example.com/story');
  finish();
  assert.equal(pending.status, 'pending');
  // Wait for the real background UPDATE, even on a slow CI database.
  const deadline = Date.now() + 3000;
  let ready = await preview();
  while (ready.status === 'pending' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
    ready = await preview();
  }
  assert.deepEqual([ready.status, ready.title], ['ready', 'A Story']);
});

// ---------- D-A4-135: search grows a members section; staff search ----------
test('D-A4-135: member search finds members of shared groups only; staff search spans the project', async () => {
  const t = await tenant('g135@example.com');
  on('communitySearch');
  const { groupId, channelId, members: [mia, noah] } = await groupWith(t, ['Mia Member', 'Noah Member']);
  const outsider = await members.addMember(t.scope, { name: 'Mia Outsider', email: 'outsider135@example.com' });
  await community.createPost(t.scope, actor(noah), { group_id: groupId, channel_id: channelId, title: 'Roof day', body: 'We fixed the ridge' });
  const mine = await community.searchForMember(t.scope, mia, 'Mia');
  assert.deepEqual(mine.members.map((m) => m.display_name), ['Mia Member', 'Noah Member'].filter((n) => n.includes('Mia')), 'only the shared-group Mia appears');
  assert.equal(mine.members.length, 1);
  const staff = await community.searchForStaff(t.scope, 'ridge');
  assert.equal(staff.posts.length, 1);
  const staffMembers = await community.searchForStaff(t.scope, 'Mia');
  assert.equal(staffMembers.members.length, 2, 'staff see both Mias');
  config.crm.communitySearch = false;
  await assert.rejects(() => community.searchForMember(t.scope, mia, 'Mia'), /not available/);
});

// ---------- D-A4-136: group owner + profile required ----------
test('D-A4-136: the group owner moderates, and a profile-required group asks for a bio first', async () => {
  const t = await tenant('g136@example.com');
  on('communityGroupOwner');
  const { groupId, channelId, members: [mia, noah] } = await groupWith(t, ['Mia Member', 'Noah Member']);
  await community.saveGroup(t.scope, { id: groupId, title: 'Crew', owner_member_id: mia.id, profile_required: 1 });
  const view = await community.groupView(t.scope, actor(mia), groupId, { channelId });
  assert.equal(view.group.owner_name, 'Mia Member');
  assert.equal(view.moderator, true, 'the owner moderates without a moderator role');
  assert.equal(view.group.needs_profile, true);
  await members.saveBio(t.scope, mia.id, 'Roofing for ten years.');
  const view2 = await community.groupView(t.scope, actor(await members.readMember(t.scope, mia.id)), groupId, { channelId });
  assert.equal(view2.group.needs_profile, false);
  const post = await community.createPost(t.scope, actor(noah), { group_id: groupId, channel_id: channelId, title: 'Spammy', body: 'buy now' });
  await community.moderate(t.scope, actor(await members.readMember(t.scope, mia.id)), { kind: 'post', id: post.id, action: 'hide' });
  assert.equal((await one('SELECT status FROM mem_posts WHERE id=?', [post.id])).status, 'hidden', 'the owner hid a post');
});

// ---------- D-A4-137 + D-A4-103 triggers: events and the catalog ----------
test('D-A4-137: post and comment events fire only with the flag on; join events ride the join-requests flag', async () => {
  const t = await tenant('g137@example.com');
  // Events are recorded when a published workflow listens for them (the platform's rule for every trigger).
  for (const type of ['community_post_created', 'community_comment_created', 'group_join_requested', 'group_join_rejected']) {
    await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published',?,?)",
      [t.workspaceId, t.projectId, `On ${type}`, JSON.stringify({ trigger: { type, config: {} }, steps: [] }), type]);
  }
  const { groupId, channelId, members: [mia] } = await groupWith(t);
  const evCount = async (type) => count('SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=? AND event_type=?', [t.workspaceId, type]);
  const post = await community.createPost(t.scope, actor(mia), { group_id: groupId, channel_id: channelId, title: 'One', body: 'first' });
  await community.createComment(t.scope, actor(mia), { post_id: post.id, body: 'a note' });
  assert.equal(await evCount('community_post_created'), 0, 'flag off: no post event');
  on('communityEvents');
  const post2 = await community.createPost(t.scope, actor(mia), { group_id: groupId, channel_id: channelId, title: 'Two', body: 'second' });
  await community.createComment(t.scope, actor(mia), { post_id: post2.id, body: 'another note' });
  assert.equal(await evCount('community_post_created'), 1);
  assert.equal(await evCount('community_comment_created'), 1);
  const ev = await one("SELECT contact_id, payload FROM crm_workflow_events WHERE workspace_id=? AND event_type='community_post_created'", [t.workspaceId]);
  assert.equal(Number(ev.contact_id), Number(mia.contact_id));
  assert.equal(JSON.parse(ev.payload).group_id, groupId);
  // The catalog: post/comment triggers go live only with the events flag; join ones with the join flag.
  const catalogOf = () => new Map([...memWf.COMMUNITY_TRIGGERS, ...memWf.JOIN_TRIGGERS].map((k) => [k, { key: k, status: 'planned' }]));
  const cat = catalogOf();
  memWf.activateCatalog(cat, new Map());
  assert.equal(cat.get('community_post_created').status, 'live');
  assert.equal(cat.get('group_join_requested').status, 'planned');
  config.crm.communityEvents = false; on('communityJoinRequests');
  const cat2 = catalogOf();
  memWf.activateCatalog(cat2, new Map());
  assert.equal(cat2.get('community_post_created').status, 'planned');
  assert.equal(cat2.get('group_join_requested').status, 'live');
  // A request-to-join group: asking and being rejected both leave events.
  const rq = await community.saveGroup(t.scope, { title: 'Gated', access: 'request', join_questions: ['Why?'] });
  const asker = await members.addMember(t.scope, { name: 'Asker', email: 'asker137@example.com' });
  const reqOut = await community.requestJoin(t.scope, await members.readMember(t.scope, asker.id), rq.id, ['Because']);
  assert.equal(reqOut.requested, true);
  assert.equal(await evCount('group_join_requested'), 1);
  const reqRow = await one("SELECT id FROM mem_join_requests WHERE workspace_id=? AND group_id=? AND status='pending'", [t.workspaceId, rq.id]);
  await community.decideJoin(t.scope, { request_id: reqRow.id, decision: 'reject' });
  assert.equal(await evCount('group_join_rejected'), 1);
});

// ---------- D-A4-139: the community-group contact filter field ----------
test('D-A4-139: the filter field exists only with its flag on, and its SQL names the group', async () => {
  assert.equal('community_group' in filters.fieldsForUi(), false, 'flag off: no field');
  on('communityGroupFilter');
  const ui = filters.fieldsForUi();
  assert.equal(ui.community_group.kind, 'group');
  const t = await tenant('g139@example.com');
  const { groupId } = await groupWith(t);
  const groups = filters.normalizeAdv([[{ field: 'community_group', op: 'is', value: String(groupId) }]]);
  const sql = filters.advSql(groups, { workspaceId: t.workspaceId, projectId: t.projectId });
  assert.match(sql.sql, /mem_group_members/);
  assert.ok(sql.args.includes(groupId));
});
