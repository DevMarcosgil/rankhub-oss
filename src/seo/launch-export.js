import ejs from 'ejs';
const esc = ejs.escapeXML;
import { buildLaunchSite } from '../sites/launch-draft.js';
import { zipStore } from '../util/zip-store.js';

const file = slug => (slug === 'home' ? 'index' : slug) + '.html';
const contrast = hex => {
  const [r,g,b] = hex.slice(1).match(/../g).map(n=>parseInt(n,16)/255).map(x=>x<=0.04045 ? x/12.92 : ((x+.055)/1.055)**2.4);
  return 0.2126*r + 0.7152*g + 0.0722*b > 0.179 ? '#000' : '#fff';
};
export function brandKit(b) {
  const letters = b.name.match(/[\p{L}\p{N}]+/gu) || [];
  const initials = Array.from(letters.slice(0,2).map(w=>Array.from(w)[0]).join('').toUpperCase()).slice(0,2).join('') || '●';
  const ink=contrast(b.primary);
  // width/height give the mark an intrinsic 64x64 size: without them an inline
  // SVG has no intrinsic size and shells without sizing CSS (Classic Launch
  // Studio) lay it out at full container width. CSS-sized contexts (ROS
  // .studio-brand 72px, exported site header 50px) still override these.
  const logo = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 100 100" role="img" aria-label="${esc(b.name)}">
<rect width="100" height="100" rx="25" fill="${b.primary}"/>
<path fill="none" stroke="${ink}" stroke-width="3" d="M21 80H79"/>
<text x="50" y="65" fill="${ink}" font-family="system-ui,sans-serif" font-size="42" font-weight="800" text-anchor="middle">${esc(initials)}</text></svg>`;
  return {logo,primary:b.primary,ink,initials};
}

export function releaseHost(domain) {
  if (typeof domain!=='string' || domain.length>253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i.test(domain)
      || /\.(example|test|invalid|localhost|local|internal)$/i.test(domain)) return '';
  return 'https://'+domain.toLowerCase()+'/';
}

const address=(origin,slug)=>origin+(slug==='home'?'':file(slug));
function structuredData(b,p,origin) {
  const company={
    '@type':'Organization', name:b.name, areaServed:b.area,
    ...(b.email && {email:b.email}), ...(b.phone && {telephone:b.phone}),
    ...(origin && {url:origin,logo:origin+'logo.svg'}),
    hasOfferCatalog:{'@type':'OfferCatalog',name:'Services',itemListElement:b.services.map(name=>({
      '@type':'Offer',itemOffered:{'@type':'Service',name,areaServed:b.area},
    }))},
  };
  const schema={
    '@context':'https://schema.org','@type':({about:'AboutPage',contact:'ContactPage'})[p.slug] || 'WebPage',
    name:p.title,description:p.description,about:company,...(origin && {url:address(origin,p.slug)}),
  };
  return JSON.stringify(schema).replace(/</g,'\\u003c');
}
// No external scripts, platform branding, research notes, session tokens or private links in the ZIP.
export function websitePages(state, preview=false) {
  const b = {...state.brief,...state.site};
  const { pages, nav, settings } = buildLaunchSite(b);
  const origin = !preview && state.canonical ? releaseHost(state.project.domain) : '';
  const kit = brandKit(b);
  const href = target => {
    if (!target.startsWith('page:')) return /^(?:mailto|tel):/.test(target) ? target : '#';
    const slug = target.slice(5);
    return preview ? state.preview + '&page=' + slug : file(slug);
  };
  const link = (item,cls='')=>'<a class="'+cls+'" href="'+esc(href(item.href))+'">'+esc(item.label)+'</a>';
  const content = e => {
    if (e.type==='button') return link(e,'cta');
    if (e.type==='heading') return '<h'+e.level+'>'+esc(e.text)+'</h'+e.level+'>';
    return '<p>'+esc(e.text)+'</p>';
  };
  const out = {};
  for (const p of pages) {
    const sections=p.sections.map((s,i)=>{
      const request = p.slug==='contact' && i===0 && state.capture?.url
        ? '<a class="cta" rel="noreferrer" href="'+esc(state.capture.url)+'">Send a request</a>' : '';
      return '<section>'+s.columns.flatMap(c=>c.elements.map(content)).join('')+request+'</section>';
    }).join('');
    out[p.slug]=`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title)}</title><meta name="description" content="${esc(p.description)}">
<meta property="og:title" content="${esc(p.title)}"><meta property="og:description" content="${esc(p.description)}">
<meta name="theme-color" content="${b.primary}">
${origin?'<link rel="canonical" href="'+esc(address(origin,p.slug))+'"><meta property="og:url" content="'+esc(address(origin,p.slug))+'">':''}
${!preview?'<link rel="icon" type="image/svg+xml" href="logo.svg">':''}
<script type="application/ld+json">${structuredData(b,p,origin)}</script>
${preview?'<meta name="robots" content="noindex,nofollow">':''}
<style>*{box-sizing:border-box}body{margin:0;font:18px/1.55 system-ui,sans-serif;color:#112a33;overflow-wrap:anywhere}
header,section,footer,aside{padding:26px max(6vw,calc((100vw - 1080px)/2));display:flex;gap:18px;align-items:center;flex-wrap:wrap}
header,footer{justify-content:space-between}header strong{font-size:1.25em;display:flex;gap:12px;align-items:center}header svg{width:50px;flex:none}nav{display:flex;gap:18px;flex-wrap:wrap}a{color:inherit;text-underline-offset:5px}
aside{font-size:16px;padding-block:12px;background:#ffe8af}section{align-items:flex-start;flex-direction:column;padding-block:clamp(60px,9vw,120px)}
section:first-child{background:${b.primary};color:${contrast(b.primary)}}section:nth-child(2){background:#f1f6f5}
h1,h2,h3,p{margin:0}h1,h2{font-size:clamp(2.35rem,6vw,5.4rem);letter-spacing:-.045em;line-height:1.08;max-width:20ch;text-wrap:balance}
h2{font-size:clamp(1.75rem,4vw,3rem)}p{max-width:60ch;white-space:pre-line}.cta{border-radius:8px;background:#102b35;color:white;padding:14px 22px;text-decoration:none;font-weight:650}
section:first-child .cta{background:white;color:#102b35}footer{font-size:16px}</style></head><body>
${preview?'<aside>Private draft · '+esc(b.name)+' <a href="/ros/grow/launch?project='+state.project.id+'">Return to editor</a></aside>':''}
<header><strong>${kit.logo}${esc(b.name)}</strong><nav>${nav.map(n=>link(n)).join('')}</nav></header>
<main>${sections}</main><footer>${esc(settings.footer)}</footer></body></html>`;
  }
  return out;
}

export function websiteZip(state) {
  const entries=Object.entries(websitePages(state)).map(([slug,data])=>({name:file(slug),data}));
  entries.push({name:'logo.svg',data:brandKit(state.brief).logo});
  const origin=state.canonical && releaseHost(state.project.domain);
  if (origin) {
    const links=['home','services','about','contact'].map(slug=>'<url><loc>'+esc(address(origin,slug))+'</loc></url>');
    entries.push({name:'sitemap.xml',data:'<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'+links.join('')+'</urlset>'});
    entries.push({name:'robots.txt',data:'User-agent: *\nAllow: /\nSitemap: '+origin+'sitemap.xml\n'});
  }
  return zipStore(entries);
}
