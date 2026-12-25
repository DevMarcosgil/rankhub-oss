# RankHub conventions — how code is written here

The patterns below are not aspirations. They are what the codebase already does, written down so
the next module (human- or agent-written) lands in the same shape as the last one. `AGENTS.md`
holds the hard rules (git, migrations, tests, gates); this file holds the code conventions those
rules assume. Where a new module and this file disagree, the file loses only with a reason in the PR.

## The shape of a feature

Most features are a **tool**: a page that is also a REST/MCP tool. A tool is two files, never one:

| Layer | File | Job |
| --- | --- | --- |
| Engine | `src/<toolkit>/<name>.js` | Rules and storage. Scope-first functions, SQL, typed errors. No HTTP, no rendering. |
| Adapter | `src/tools/<toolkit>-<name>.js` | The page: `registerTool('<toolkit>/<slug>', handler, { cost })`, POST actions, the view model. No business rules of its own. |

Supporting shapes:

- **Pure leaf modules** (`src/crm/pay-math.js`, `src/crm/tax-w63.js`, `public/field-estimating-math.js`):
  no imports beyond other pure leaves, no database, no network. Money math lives here whenever it
  can, so it is unit-testable alone and covered by the type ratchet (below).
- **Routes** (`src/routes/<name>.js`): a Fastify plugin, `export default async function routes(app)`,
  registered in `src/app.js` with `await app.register((await import('./routes/<name>.js')).default)`.
  Routes exist for public pages, webhooks and redirects; signed-in app screens are tools.
- **Views**: the generic tool page renders the view model; a custom view goes in
  `views/tools/<toolkit>-<slug>.ejs` and is named by `view:` in the view model.

**Canonical template: `src/crm/project-lists.js` + `src/tools/crm-project-lists.js`.** It shows the
whole pattern in 42 + ~200 lines: header comment, scope object, action table with done-strings,
the `e.crm` catch, privacy in the engine (a private row is a 404, never a leak), and a pure
`listOut` shaper. Copy it. `node scripts/new-tool.mjs <toolkit> <slug>` stamps the three files
(engine, adapter, pure test) in this shape.

## Module header

Every module opens with a comment that says, in this order: what it is; what it **never** does
("sends nothing", "money never appears", "no AI") when that is true; and what gates it (feature
flag, migration numbers). One or two sentences each. The header is how the next reader — and the
gates' human — knows the module's contract before its code.

## Data access

- Only through `src/db.js`: `q(sql, params)` (rows), `one(sql, params)` (first row or null),
  `getPool()` when a connection must be held. CRM transactions go through `tx(fn)` /
  `txRetry(fn)` in `src/crm/store.js`, whose `db` handle is `{ all, get, run, after }`;
  after-commit work is registered with `db.after(cb)`, never awaited inside the transaction.
- **Parameterized SQL, always.** Values are `?` placeholders, never string-built. Identifiers
  (sort columns, table names) come from a fixed allow-list in code, never from request input.
- **Every query is scoped** by `workspace_id` and `project_id` (AGENTS rule 14). Engine functions
  take one scope object, built once by the caller:

  ```js
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role };
  ```

  No engine function accepts a tenant id from request input; the scope is resolved from the
  signed-in session and an owned project, then threaded through.
- Rows are shaped on the way out by a small pure function (`listOut` in the template) that
  converts ids/flags to numbers/booleans, instead of leaking raw row types to views.

## Auth and permissions

- Sessions are `src/auth.js` (`currentUser(req)`, the `rh_session` cookie); by the time a tool
  handler runs, `ctx.user`, `ctx.workspace` and `ctx.project` are resolved and `req.auth` exists.
- A whole app is gated by entitlement: routes use `preHandler: [auth, requireApp('books')]`
  (`src/entitlements.js`). Inside a tool, fine-grained checks use `can(req.auth, '<perm>')`
  from `src/security.js`, or the role strings on the scope (`['owner', 'admin']`,
  `['owner', 'admin', 'member']`) — pick whichever the neighbouring code uses, and say in the
  header which actions are owner-only.
- New surface ships dark behind a `config` flag (`config.crm.<thing>`, an env-backed boolean in
  `src/config.js`) and a conditional import in `src/tools/index.js`, exactly like
  `CRM_PROJECT_LISTS`. Off means the page and the tool do not exist.

## Errors

- Domain code **throws**; it never returns error strings. The error is a typed object carrying
  `{ statusCode, crm: true }` (and `message`): CRM code uses `fail(status, message)` /
  `CrmError` from `src/crm/store.js`; a pure leaf module defines its own subclass with the same
  shape (`PayRuleError` in `src/crm/pay-math.js`). The shape is the contract, not the class.
- The tool adapter is the one place errors are caught:

  ```js
  try { ... } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode; vm.error = vm.flash = e.message; }
  ```

  A `crm` error becomes the page's flash at its status code; anything else is a bug and rethrows.
- A tool with no data returns an honest state — `state: 'empty' | 'needs' | 'collecting'` with a
  message naming the source it will read — never an invented number. This is the registry
  `placeholder()` rule and it applies to hand-written handlers too. Every figure carries its
  source: `source: { name, fetchedAt, cost }` in the view model.

## Money

AGENTS rule 13, expanded: money is **integer cents**, percentages are **basis points**, and the
math is **BigInt** with half-up rounding (`roundDiv` — copy it from `src/crm/pay-math.js`).
Quantities that need fractions are stored scaled integers (`quantity_milli`, `quantity_centi`).
The order engine and the invoice engine must agree to the cent (`src/crm/order-math.js` refuses
to build an invoice whose total differs from the order's). Posted Books entries are immutable:
corrections are reversals, never UPDATE or DELETE.

## Build a tool (the CRUD walkthrough)

1. **Engine first** (`src/<toolkit>/<name>.js`): constants, pure rules, then data functions in
   scope-first form. If a rule can be pure, it goes in a pure section or a leaf module.
2. **Migration** if a table is new: next free number (AGENTS rule 11), additive and idempotent,
   stated in the PR.
3. **Adapter** (`src/tools/<toolkit>-<name>.js`): build `s` from `ctx`, a POST action table
   (`{ 'save-x': fn }`) with a `DONE` flash string per action, the `e.crm` catch, then the read
   path into the view model (`head`, `kpis`, `extra`, `source`).
4. **Register it**: one line in `src/ia.js` (navigation is the source of truth) and the adapter's
   module name in the list in `src/tools/index.js` — the main list, or a flag-gated block if it
   ships dark.
5. **View** only if the generic page cannot carry it: `views/tools/<toolkit>-<slug>.ejs`.
6. **Tests**: `test/<toolkit>.<name>.pure.test.js` for the rules (no DB), plus a `.db.test.js`
   when storage behaviour matters. Write the failing test first (AGENTS rule 12).
7. **Map and changelog**: `npm run map`, and one `[Unreleased]` line in `CHANGELOG.md` tagged
   with your author type (AGENTS rules 8 and 17). If the tool is an operator tool, the playbook
   entry too (CLAUDE.md, read order 5).

`node scripts/new-tool.mjs <toolkit> <slug> [--title "..."]` stamps steps 1, 3 and the pure test
of step 6, and prints the rest.

## Tests

- Files are `test/<area>.<feature>[.pure|.db].test.js`, run with `node --test`, **one file at a
  time** against your own `TEST_DATABASE_URL` (AGENTS rule 12). `.pure` means no database is
  touched and the file must pass anywhere; `.db` means it owns its rows and cleans up by scope.
- A test that cannot fail is not a test: fixtures carry the figures in comments, and rounding
  cases (the half-cent, the inclusive-tax split) are asserted to the cent, as in
  `test/crm.tax-w63.pure.test.js`.

## Type ratchet

`tsconfig.json` type-checks a named set of money-path files with `allowJs` + `checkJs`
(`npm run typecheck`; the `types` rule in `scripts/gates.mjs` runs it in the gates and, like
the map check, it is never baselined). Stage 1 covers the estimating math and the payments
rules — the modules whose import graph is self-contained. The rules of the ratchet:

- **Green on arrival, always.** A red type gate that everyone ignores is worse than none.
- Widen by adding a path to `files` in `tsconfig.json` and adding the JSDoc types its errors
  ask for (`@param`/`@type` typedefs at the exact spot, as in `public/field-sketch-math.js`).
- Never widen by silencing: no `@ts-nocheck`, no `any` cast on a money result, no loosening a
  compiler flag to make an error go away. If a file's import graph is the blocker, that is a
  stage of its own — the measured stage-2 list lives in the header of `tsconfig.json`.
- Strict flags arrive one at a time in later stages, each kept green. Nothing is converted to
  `.ts` by this ratchet; the runtime stays JavaScript.
