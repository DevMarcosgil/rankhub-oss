// Website Builder WB-2 — the renderer: snapshot JSON -> static HTML.
// Published output is one self-contained HTML document per page (inline CSS
// generated from the design tokens, Gutenberg theme.json-style): no builder
// JS on the public page, fluid type via clamp(), 1200px container — the
// performance budget from spec §2 (<120KB/page, this lands far under).
export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function cssFor(tokens = {}) {
  const t = { primary: '#0b1f3a', accent: '#f5a623', bg: '#ffffff', surface: '#f4f4f2', text: '#17202a', muted: '#5c6a76', fontDisplay: 'Georgia, serif', fontBody: 'system-ui, sans-serif', radius: '14px', ...tokens };
  return `:root{--rh-primary:${t.primary};--rh-accent:${t.accent};--rh-bg:${t.bg};--rh-surface:${t.surface};--rh-text:${t.text};--rh-muted:${t.muted};--rh-radius:${t.radius}}
*{box-sizing:border-box}body{margin:0;font-family:${t.fontBody};background:var(--rh-bg);color:var(--rh-text);line-height:1.55}
.wrap{max-width:1200px;margin:0 auto;padding:0 24px}
header.site{padding:18px 0;border-bottom:1px solid color-mix(in srgb,var(--rh-text) 12%,transparent)}
header.site .wrap{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap}
.brand{font-family:${t.fontDisplay};font-size:22px;font-weight:700}
nav.pages a{color:var(--rh-text);text-decoration:none;margin-left:18px;font-size:15px}
nav.pages a[aria-current]{color:var(--rh-accent);font-weight:600}
section.blk{padding:clamp(48px,8vw,104px) 0}
section.alt{background:var(--rh-surface)}
h1{font-family:${t.fontDisplay};font-size:clamp(2rem,5vw,3.4rem);line-height:1.1;margin:0 0 16px}
h2{font-family:${t.fontDisplay};font-size:clamp(1.5rem,3.4vw,2.3rem);margin:0 0 14px}
.sub{color:var(--rh-muted);font-size:clamp(1rem,1.6vw,1.2rem);max-width:640px}
.btn{display:inline-block;background:var(--rh-accent);color:#141414;font-weight:700;padding:13px 26px;border-radius:var(--rh-radius);text-decoration:none;border:0;cursor:pointer;font-size:16px}
.btn:hover{transform:translateY(-2px)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:18px;margin-top:26px}
.card{background:var(--rh-surface);border-radius:var(--rh-radius);padding:22px;box-shadow:0 20px 40px rgba(0,0,0,.07)}
.alt .card{background:var(--rh-bg)}
.card h3{margin:0 0 8px;font-size:18px}.card p{margin:0;color:var(--rh-muted)}
.hero{background:var(--rh-primary);color:#fff}
.hero .sub{color:rgba(255,255,255,.82)}
.hero h1{color:#fff}
form.lead{display:grid;gap:10px;max-width:460px;margin-top:22px}
form.lead input,form.lead textarea{padding:12px 14px;border-radius:10px;border:1px solid rgba(0,0,0,.18);font:inherit;width:100%}
.hero form.lead input,.hero form.lead textarea{border:0}
.hp{position:absolute!important;left:-9999px;top:auto;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none}
blockquote{margin:0}.stars{color:var(--rh-accent);letter-spacing:2px}
footer.site{padding:28px 0;border-top:1px solid color-mix(in srgb,var(--rh-text) 12%,transparent);color:var(--rh-muted);font-size:14px}
@media(max-width:640px){nav.pages a{margin-left:12px}}`;
}

function leadForm(base, compact = false) {
  return `<form class="lead" method="post" action="${esc(base)}/lead">
<div class="hp" aria-hidden="true"><label>Leave empty<input type="text" name="company_website" tabindex="-1" autocomplete="off"></label></div>
<input type="text" name="name" placeholder="Your name" required>
<input type="tel" name="phone" placeholder="Phone" required>
<input type="email" name="email" placeholder="Email (optional)">
${compact ? '' : '<textarea name="message" rows="3" placeholder="What do you need?"></textarea>'}
<button class="btn" type="submit">Request a callback</button></form>`;
}

function sectionHtml(s, ctx, idx) {
  const p = s.props || {};
  const alt = idx % 2 === 1 ? ' alt' : '';
  const items = Array.isArray(p.items) ? p.items : [];
  const cards = items.map((it) => `<div class="card"><h3>${esc(it.title || '')}</h3><p>${esc(it.text || '')}</p></div>`).join('');
  switch (s.type) {
    case 'hero':
      return `<section class="blk hero"><div class="wrap"><h1>${esc(p.heading || '')}</h1>${p.subtext ? `<p class="sub">${esc(p.subtext)}</p>` : ''}${p.cta_text ? `<p style="margin-top:22px"><a class="btn" href="${esc(p.cta_href || '#contact')}">${esc(p.cta_text)}</a></p>` : ''}${p.form ? leadForm(ctx.base, true) : ''}</div></section>`;
    case 'services': case 'features': case 'stats':
      return `<section class="blk${alt}"><div class="wrap"><h2>${esc(p.heading || '')}</h2><div class="grid">${cards}</div></div></section>`;
    case 'gallery':
      return `<section class="blk${alt}"><div class="wrap"><h2>${esc(p.heading || 'Gallery')}</h2>${items.length ? `<div class="grid">${cards}</div>` : '<p class="sub">Photos from recent jobs will appear here.</p>'}</div></section>`;
    case 'testimonials': {
      const rev = items.filter((it) => it && (it.text || it.title));
      return `<section class="blk${alt}"><div class="wrap"><h2>${esc(p.heading || 'Reviews')}</h2>${rev.length ? `<div class="grid">${rev.map((r) => `<blockquote class="card"><div class="stars" aria-hidden="true">★★★★★</div><p style="color:var(--rh-text)">${esc(r.text || '')}</p><p>— ${esc(r.title || 'Customer')}</p></blockquote>`).join('')}</div>` : '<p class="sub">Reviews from real customers will appear here.</p>'}</div></section>`;
    }
    case 'faq':
      return `<section class="blk${alt}"><div class="wrap"><h2>${esc(p.heading || 'FAQ')}</h2>${items.map((it) => `<div style="margin:14px 0"><h3 style="margin:0 0 4px">${esc(it.title || '')}</h3><p class="sub" style="margin:0">${esc(it.text || '')}</p></div>`).join('')}</div></section>`;
    case 'about':
      return `<section class="blk${alt}"><div class="wrap"><h2>${esc(p.heading || '')}</h2><p class="sub" style="max-width:760px">${esc(p.body || '')}</p></div></section>`;
    case 'links':
      return `<section class="blk${alt}"><div class="wrap"><h2>${esc(p.heading || '')}</h2><div class="grid">${cards}</div></div></section>`;
    case 'cta':
      return `<section class="blk hero"><div class="wrap"><h2 style="color:#fff">${esc(p.heading || '')}</h2>${p.subtext ? `<p class="sub">${esc(p.subtext)}</p>` : ''}${p.cta_text ? `<p style="margin-top:18px"><a class="btn" href="${esc(p.cta_href || '#contact')}">${esc(p.cta_text)}</a></p>` : ''}</div></section>`;
    case 'contact':
      return `<section class="blk${alt}" id="contact"><div class="wrap"><h2>${esc(p.heading || 'Contact')}</h2>${p.subtext ? `<p class="sub">${esc(p.subtext)}</p>` : ''}${leadForm(ctx.base)}</div></section>`;
    default:
      return `<section class="blk${alt}"><div class="wrap"><h2>${esc(p.heading || '')}</h2><p class="sub">${esc(p.body || p.subtext || '')}</p></div></section>`;
  }
}

// Render one page of a snapshot. ctx: { base } — the public base path the
// page's nav/forms point at (e.g. /site/my-slug). Nav links are base/page.
export function renderPage(snapshot, pageSlug, ctx = {}) {
  const base = ctx.base || '';
  const pages = Array.isArray(snapshot?.pages) ? snapshot.pages : [];
  const pg = pages.find((x) => x.slug === pageSlug) || pages[0];
  if (!pg) return '<!doctype html><html><body><p>No pages yet.</p></body></html>';
  const name = snapshot.businessName || 'Our Business';
  const nav = pages.map((x) => `<a href="${esc(base)}/${esc(x.slug)}"${x.slug === pg.slug ? ' aria-current="page"' : ''}>${esc(x.title)}</a>`).join('');
  const body = (pg.sections || []).map((s, i) => sectionHtml(s, { base }, i)).join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(pg.title)} — ${esc(name)}</title><meta name="description" content="${esc(name)} — ${esc(pg.title)}">
<style>${cssFor(snapshot.tokens)}</style></head><body>
<header class="site"><div class="wrap"><div class="brand">${esc(name)}</div><nav class="pages">${nav}</nav></div></header>
${body}
<footer class="site"><div class="wrap">${esc(name)} · Site built with RankHub Sites</div></footer>
</body></html>`;
}

export function renderSite(snapshot, ctx = {}) {
  const out = {};
  for (const pg of snapshot?.pages || []) out[pg.slug] = renderPage(snapshot, pg.slug, ctx);
  return out;
}
