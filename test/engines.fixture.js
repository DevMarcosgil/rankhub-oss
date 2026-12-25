// Local fixture site for the crawler tests: a tiny http server with deliberate problems.
// Not a test file (no .test.js) so the runner never picks it up on its own.
import http from 'node:http';

const WORDS = 'roof repair richmond kentucky flat membrane shingle metal crew estimate warranty permit leak flashing gutter inspection storm hail commercial residential'.split(' ');
export function words(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(WORDS[i % WORDS.length]);
  return out.join(' ');
}

function page(base, { path, title = 'A Perfectly Fine Page Title', desc = 'A meta description that is long enough to be useful and short enough to fit in the result snippet.', h1 = ['Main heading'], body = '', wordsN = 250, noindex = false, canonical = true, viewport = true, lang = 'en', ldjson = true, extraHead = '' }) {
  return `<!doctype html><html${lang ? ` lang="${lang}"` : ''}><head><meta charset="utf-8">${title != null ? `<title>${title}</title>` : ''}${desc ? `<meta name="description" content="${desc}">` : ''}${viewport ? '<meta name="viewport" content="width=device-width, initial-scale=1">' : ''}${canonical ? `<link rel="canonical" href="${base}${path}">` : ''}${noindex ? '<meta name="robots" content="noindex, follow">' : ''}${ldjson ? '<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage"}</script>' : ''}${extraHead}</head><body>${h1.map((h) => `<h1>${h}</h1>`).join('')}<nav><a href="/">Home</a> <a href="/about">About</a></nav><main><p>${words(wordsN)}</p>${body}</main></body></html>`;
}

export async function startFixtureSite() {
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url, base);
    const p = url.pathname;
    const html = (body, status = 200) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(body); };
    switch (p) {
      // Keep the external link distinct from the loopback fixture host.
      // The reserved .localhost suffix makes the probe deterministic offline.
      case '/': return html(page(base, { path: '/', title: 'Fixture Home Page Title Here', h1: ['Welcome home'], body: `<ul>
        <li><a href="/services">Services</a></li><li><a href="/thin">Thin</a></li><li><a href="/noalt">No alt</a></li><li><a href="/notitle">No title</a></li>
        <li><a href="/dupe1">Dupe 1</a></li><li><a href="/dupe2">Dupe 2</a></li><li><a href="/redirect1">Redirect</a></li><li><a href="/missing">Missing</a></li>
        <li><a href="/multih1">Multi H1</a></li><li><a href="/noindex">Noindex</a></li><li><a href="/private/secret">Private</a></li><li><a href="/file.pdf">PDF</a></li>
        <li><a href="mailto:a@b.c">Mail</a></li><li><a href="http://example.org.localhost/">External</a></li><li><a href="/about#team">About team</a></li></ul>` }));
      case '/about': return html(page(base, { path: '/about', title: 'About the Fixture Company Team', h1: ['About us'], body: '<img src="/a.png" alt="team photo">' }));
      case '/services': return html(page(base, { path: '/services', title: 'Services We Offer In Town', h1: ['Services'], body: '<a href="/about">About</a>' }));
      case '/notitle': return html(page(base, { path: '/notitle', title: null, h1: ['No title here'] }));
      case '/dupe1': return html(page(base, { path: '/dupe1', title: 'Duplicate Title For Two Pages', desc: 'Same description on two pages, which is a warning in the audit rules set here.', h1: ['Dupe one'] }));
      case '/dupe2': return html(page(base, { path: '/dupe2', title: 'Duplicate Title For Two Pages', desc: 'Same description on two pages, which is a warning in the audit rules set here.', h1: ['Dupe two'] }));
      case '/thin': return html(page(base, { path: '/thin', title: 'A Thin Page With Few Words', h1: ['Thin'], wordsN: 40 }));
      case '/noalt': return html(page(base, { path: '/noalt', title: 'Images Without Alt Text Page', h1: ['Gallery'], body: '<img src="/1.png"><img src="/2.png" alt=""><img src="/3.png" alt="ok">' }));
      case '/noindex': return html(page(base, { path: '/noindex', title: 'A Noindex Utility Page Title', h1: ['Utility'], noindex: true }));
      case '/multih1': return html(page(base, { path: '/multih1', title: 'Two Headings On One Page', h1: ['First', 'Second'] }));
      case '/orphan': return html(page(base, { path: '/orphan', title: 'Orphan Page Only In Sitemap', h1: ['Orphan'] }));
      case '/private/secret': return html(page(base, { path: '/private/secret', title: 'Secret Page Must Not Be Crawled', h1: ['Secret'] }));
      case '/redirect1': res.writeHead(302, { Location: '/redirect2' }); return res.end();
      case '/redirect2': res.writeHead(301, { Location: `${base}/about` }); return res.end();
      case '/redirect-dead': res.writeHead(301, { Location: '/missing' }); return res.end();
      case '/missing': return html('<html><head><title>Not found</title></head><body>404</body></html>', 404);
      case '/file.pdf': res.writeHead(200, { 'Content-Type': 'application/pdf' }); return res.end('%PDF-1.4 fake');
      case '/robots.txt': res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(`User-agent: *\nDisallow: /private/\n\nUser-agent: RankHubBot\nDisallow: /private/\nAllow: /private/allowed\n\nSitemap: ${base}/sitemap.xml\n`);
      case '/sitemap.xml': res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end(`<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${base}/sitemap-pages.xml</loc></sitemap></sitemapindex>`);
      case '/sitemap-pages.xml': res.writeHead(200, { 'Content-Type': 'application/xml' }); return res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${base}/</loc></url><url><loc>${base}/about</loc></url><url><loc>${base}/orphan</loc></url><url><loc>${base}/private/other</loc></url><url><loc>${base}/redirect-dead</loc></url></urlset>`);
      default: return html('<html><head><title>Not found</title></head><body>404</body></html>', 404);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

// A realistic (invented) SERP result object in the shape of serp/google/organic/live/regular
// tasks[0].result[0]. Domains are placeholders, not a real dump.
export function serpFixture({ ours = 'ours-roofing.example', keyword = 'roof repair richmond ky', ourRank = 3, withAi = true } = {}) {
  const domains = ['bigroofer.example', 'localpros.example', ours, 'directory.example', 'competitor-five.example', 'news-site.example', 'reviews.example', 'another.example', 'yet-another.example', 'tenth.example'];
  const items = [
    { type: 'featured_snippet', rank_group: 1, rank_absolute: 1, domain: 'bigroofer.example', title: 'How much does roof repair cost', description: 'A snippet', url: 'https://bigroofer.example/cost' },
  ];
  let rank = 0;
  for (const d of domains) {
    rank++;
    const dom = rank === ourRank ? `www.${ours}` : d === ours ? 'filler.example' : d;
    items.push({ type: 'organic', rank_group: rank, rank_absolute: rank + 1, domain: dom, title: `${dom} title`, description: 'desc', url: `https://${dom}/page-${rank}`, breadcrumb: null });
  }
  return {
    keyword,
    type: 'organic',
    se_domain: 'google.com',
    location_code: 1017874,
    language_code: 'en',
    check_url: 'https://www.google.com/search?q=roof+repair+richmond+ky',
    datetime: '2026-09-29 12:00:00 +00:00',
    spell: null,
    item_types: ['featured_snippet', 'organic', 'people_also_ask', 'local_pack', 'video', ...(withAi ? ['ai_overview'] : [])],
    se_results_count: 12345,
    items_count: items.length,
    items,
  };
}
