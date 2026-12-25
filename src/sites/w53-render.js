// GHL parity W5.3: drawing for the new elements, plus the stylesheet and script for animations, hide and show, counters, sliders and the
// cookie banner. Kept apart from public/skin-crm.css (this is the public site, not the CRM) and from blocks.js so each feature has one file.
// Every value reaching these functions was cleaned by cleanElement(); each is escaped again here.
import { esc } from './rules.js';
import { richBlocks, fillHtml, SOCIAL } from './w53-rules.js';

const wrapper = (e, inner, extra, cls = '') => (inner ? `<div class="el el-${e.type}${cls}${extra.cls}" data-el="${esc(e.id)}"${extra.style ? ` style="${esc(extra.style)}"` : ''}${extra.attrs ? ` ${extra.attrs}` : ''}>${inner}</div>` : '');

export function renderW53Element(e, ctx, x) {
  const { inline, extra, resolve } = x;
  const w = (inner, cls) => wrapper(e, inner, extra, cls);
  const q = ctx.query || {};
  switch (e.type) {
    case 'richtext': return w(`<div class="rt ta-${esc(e.align)}">${fillHtml(richBlocks(e.text, inline, e.highlight), q)}</div>`);
    case 'counter': {
      const to = Math.max(0, Math.min(1e9, Math.trunc(Number(e.value) || 0)));
      return w(`<div class="rh-counter ta-${esc(e.align)}"><span class="cn-num"><span class="cn-pre">${esc(e.prefix)}</span><b data-to="${to}" data-dur="${Number(e.duration) || 1500}">${to.toLocaleString('en-US')}</b><span class="cn-suf">${esc(e.suffix)}</span></span>${e.label ? `<span class="cn-label">${esc(e.label)}</span>` : ''}</div>`);
    }
    case 'progress': {
      const p = Math.max(0, Math.min(100, Math.trunc(Number(e.percent) || 0)));
      return w(`<div class="rh-progress">${e.label ? `<div class="pg-label"><span>${esc(e.label)}</span>${e.show_percent ? `<span>${p}%</span>` : ''}</div>` : ''}<div class="pg-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p}" aria-label="${esc(e.label || 'Progress')}"><div class="pg-bar" style="width:${p}%${e.color ? `;background:${esc(e.color)}` : ''}"></div></div></div>`);
    }
    case 'social': {
      const items = (e.items || []).filter((i) => SOCIAL.includes(i.network) && /^https:\/\//.test(i.url));
      if (!items.length) return '';
      return w(`<ul class="rh-social ta-${esc(e.align)}">${items.map((i) => `<li><a href="${esc(i.url)}" target="_blank" rel="noopener nofollow" aria-label="${esc(i.network)}" class="so so-${esc(i.network)}" style="width:${Number(e.size) || 40}px;height:${Number(e.size) || 40}px"><span aria-hidden="true">${esc(i.network === 'x' ? 'X' : i.network.slice(0, 2).toUpperCase())}</span></a></li>`).join('')}</ul>`);
    }
    case 'slider': {
      const slides = (e.images || []).map((i) => {
        const img = `<img src="${esc(i.src)}" alt="${esc(i.alt)}" loading="lazy">`;
        const link = i.link ? resolve(i.link) : '';
        const body = link ? `<a href="${esc(link)}"${/^https?:/i.test(link) ? ' target="_blank" rel="noopener nofollow"' : ''}>${img}</a>` : img;
        return `<figure class="sl-item">${body}${i.caption && e.mode !== 'logos' ? `<figcaption>${esc(i.caption)}</figcaption>` : ''}</figure>`;
      }).join('');
      if (!slides) return '';
      const per = e.mode === 'carousel' ? Math.min(4, Math.max(2, Number(e.per_view) || 3)) : e.mode === 'logos' ? 5 : 1;
      const ctl = e.mode === 'logos' ? '' : '<button type="button" class="sl-btn sl-prev" aria-label="Previous">&#8249;</button><button type="button" class="sl-btn sl-next" aria-label="Next">&#8250;</button>';
      return w(`<div class="rh-slider sl-${esc(e.mode)}" data-per="${per}" data-auto="${e.autoplay ? 1 : 0}"><div class="sl-track" tabindex="0" role="region" aria-label="${esc(e.label || 'Images')}">${slides}</div>${ctl}</div>`);
    }
    case 'testimonial': {
      const items = (e.items || []).filter((i) => i.quote);
      if (!items.length) return '';
      const card = (i) => `<figure class="ts-card"><blockquote><p>${esc(i.quote)}</p></blockquote>${Number(i.stars) > 0 ? `<div class="ts-stars" role="img" aria-label="${Number(i.stars)} out of 5 stars">${'&#9733;'.repeat(Math.min(5, Number(i.stars)))}</div>` : ''}<figcaption>${i.photo ? `<img src="${esc(i.photo)}" alt="" loading="lazy">` : ''}<span><b>${esc(i.name)}</b>${i.role ? ` <i>${esc(i.role)}</i>` : ''}</span></figcaption></figure>`;
      return w(`<div class="ts-wrap ts-${esc(e.layout)}">${items.map(card).join('')}</div>`);
    }
    default: return null;
  }
}

export const W53_CSS = `[hidden]{display:none!important}.rt blockquote{margin:0 0 1em;padding:.2em 1em;border-left:4px solid var(--primary);opacity:.9}.rt pre{background:#0000000d;padding:12px;border-radius:6px;overflow:auto;margin:0 0 1em}.rt code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:.92em}.rt ul,.rt ol{margin:0 0 1em;padding-left:1.4em}.rt mark{padding:0 .15em;border-radius:3px;background:#fde68a;color:inherit}
.rh-counter{display:flex;flex-direction:column}.rh-counter.ta-center{align-items:center}.rh-counter.ta-right{align-items:flex-end}.cn-num{font-size:2.6rem;font-weight:800;line-height:1.1}.cn-label{opacity:.8}
.pg-label{display:flex;justify-content:space-between;font-weight:600;margin-bottom:4px}.pg-track{background:#0000001a;border-radius:99px;overflow:hidden;height:14px}.pg-bar{background:var(--primary);height:100%;border-radius:99px}
.rh-social{list-style:none;display:flex;gap:10px;flex-wrap:wrap;margin:0;padding:0}.rh-social.ta-center{justify-content:center}.rh-social.ta-right{justify-content:flex-end}.so{display:inline-flex;align-items:center;justify-content:center;border-radius:50%;background:var(--primary);color:#fff;text-decoration:none;font-weight:700;font-size:.8rem}
.rh-slider{position:relative}.sl-track{display:flex;gap:12px;overflow-x:auto;scroll-snap-type:x mandatory;scroll-behavior:smooth;scrollbar-width:thin}.sl-item{margin:0;flex:0 0 100%;scroll-snap-align:start}.sl-item img{width:100%;height:auto;display:block;border-radius:var(--radius)}.sl-item figcaption{font-size:.9em;opacity:.8}
.sl-carousel .sl-item{flex-basis:calc((100% - 12px*2)/3)}.sl-logos .sl-track{align-items:center;overflow:hidden;scroll-snap-type:none;animation:none}.sl-logos .sl-item{flex:0 0 18%;opacity:.75}.sl-logos .sl-item img{max-height:64px;width:auto;margin:0 auto;object-fit:contain}
.sl-btn{position:absolute;top:50%;transform:translateY(-50%);width:40px;height:40px;border-radius:50%;border:0;background:#000a;color:#fff;font-size:1.6rem;cursor:pointer;line-height:1}.sl-prev{left:6px}.sl-next{right:6px}
.ts-wrap{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(240px,1fr))}.ts-single{grid-template-columns:1fr}.ts-card{margin:0;border:1px solid #0002;border-radius:var(--radius);padding:18px}.ts-card blockquote{margin:0 0 10px}.ts-stars{color:#e0a800;margin-bottom:8px}.ts-card figcaption{display:flex;align-items:center;gap:10px}.ts-card img{width:44px;height:44px;border-radius:50%;object-fit:cover}.ts-card i{opacity:.7;font-style:normal;font-size:.9em}
.sec-video{position:relative;overflow:hidden}.sec-video>video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:0}.sec-video>.sec-veil{position:absolute;inset:0;z-index:1}.sec-video>.wrap{position:relative;z-index:2}
html.rhjs [data-anim]:not(.in){opacity:0}[data-anim]{transition:opacity .6s ease,transform .6s ease}html.rhjs [data-anim=slide-up]:not(.in){transform:translateY(28px)}html.rhjs [data-anim=slide-left]:not(.in){transform:translateX(-36px)}html.rhjs [data-anim=slide-right]:not(.in){transform:translateX(36px)}html.rhjs [data-anim=zoom]:not(.in){transform:scale(.92)}
.hv-lift,.hv-grow,.hv-glow{transition:transform .2s ease,box-shadow .2s ease}.hv-lift:hover{transform:translateY(-4px)}.hv-grow:hover{transform:scale(1.05)}.hv-glow:hover{box-shadow:0 0 18px var(--primary)}
.rh-ck{position:fixed;left:0;right:0;z-index:1100;padding:12px;display:flex;justify-content:center}.rh-ck[hidden]{display:none!important}.rh-ck-bottom{bottom:0}.rh-ck-center{top:0;bottom:0;align-items:center;background:#0006}.rh-ck-box{background:var(--bg);color:var(--text);border:1px solid #0003;border-radius:12px;padding:16px 18px;max-width:560px;width:100%;max-height:90vh;overflow:auto;box-shadow:0 8px 30px #0004}.rh-ck-box h2{font-size:1.1rem;margin:0 0 6px}.rh-ck-btns{display:flex;gap:8px;flex-wrap:wrap}.rh-ck-choices{margin:8px 0}.rh-ck-opt{display:flex;gap:8px;align-items:center;margin:4px 0}.rh-ck table{width:100%;font-size:.85rem;border-collapse:collapse;margin:8px 0}.rh-ck th,.rh-ck td{border-bottom:1px solid #0002;text-align:left;padding:4px}
@media(min-width:721px) and (max-width:1024px){.ht{display:none!important}}
@media(max-width:720px){.sl-carousel .sl-item{flex-basis:80%}.sl-logos .sl-item{flex-basis:40%}.cn-num{font-size:2rem}}
@media(prefers-reduced-motion:reduce){html.rhjs [data-anim]:not(.in){opacity:1;transform:none}[data-anim],.hv-lift,.hv-grow,.hv-glow{transition:none}.sl-track{scroll-behavior:auto}}`;

export const W53_JS = `(function(){var d=document,H=d.documentElement;H.classList.add('rhjs');var RM=false;try{RM=matchMedia('(prefers-reduced-motion: reduce)').matches}catch(e){}
var an=d.querySelectorAll('[data-anim]');if(RM||!('IntersectionObserver' in window)){an.forEach(function(n){n.classList.add('in')})}else{var io=new IntersectionObserver(function(es){es.forEach(function(x){if(x.isIntersecting){var n=x.target,t=+n.getAttribute('data-delay')||0;setTimeout(function(){n.classList.add('in')},t);io.unobserve(n)}})},{threshold:.15});an.forEach(function(n){io.observe(n)})}
d.addEventListener('click',function(ev){var a=ev.target.closest&&ev.target.closest('[data-toggle]');if(!a)return;ev.preventDefault();var m=a.getAttribute('data-mode')||'toggle';a.getAttribute('data-toggle').split(' ').forEach(function(id){if(!/^[a-f0-9]{8}$/.test(id))return;var t=d.querySelector('[data-el="'+id+'"],[data-sec="'+id+'"]');if(!t)return;t.hidden=m==='hide'?true:m==='show'?false:!t.hidden;if(!t.hidden&&t.hasAttribute('data-anim'))t.classList.add('in')})});
function fmt(n){try{return n.toLocaleString('en-US')}catch(e){return String(n)}}
d.querySelectorAll('.rh-counter b[data-to]').forEach(function(b){var to=+b.getAttribute('data-to')||0,du=Math.min(5000,+b.getAttribute('data-dur')||1500);if(RM||!('IntersectionObserver' in window))return;b.textContent='0';var o=new IntersectionObserver(function(es){es.forEach(function(x){if(!x.isIntersecting)return;o.disconnect();var t0=Date.now();(function step(){var p=Math.min(1,(Date.now()-t0)/du);b.textContent=fmt(Math.round(to*p));if(p<1)requestAnimationFrame(step)})()})});o.observe(b)});
d.querySelectorAll('.rh-slider').forEach(function(s){var tr=s.querySelector('.sl-track'),go=function(dir){tr.scrollBy({left:dir*tr.clientWidth*.9,behavior:RM?'auto':'smooth'})};var p=s.querySelector('.sl-prev'),n=s.querySelector('.sl-next');if(p)p.addEventListener('click',function(){go(-1)});if(n)n.addEventListener('click',function(){go(1)});if(s.getAttribute('data-auto')==='1'&&!RM&&!s.classList.contains('sl-logos')){var hold=false;s.addEventListener('mouseenter',function(){hold=true});s.addEventListener('mouseleave',function(){hold=false});setInterval(function(){if(hold||d.hidden)return;if(tr.scrollLeft+tr.clientWidth>=tr.scrollWidth-4)tr.scrollTo({left:0});else go(1)},4500)}
if(s.classList.contains('sl-logos')&&!RM){var x=0;setInterval(function(){x+=1;if(x>=tr.scrollWidth-tr.clientWidth)x=0;tr.scrollLeft=x},30)}});
var ck=d.getElementById('rh-ck'),KEY='rh_consent_v1';function read(){try{var v=JSON.parse(localStorage.getItem(KEY)||'null');return v&&typeof v==='object'?v:null}catch(e){return window.__rhc||null}}function save(c){window.__rhc=c;try{localStorage.setItem(KEY,JSON.stringify(c))}catch(e){}}
function release(c){d.querySelectorAll('template[data-rh-consent]').forEach(function(t){var k=t.getAttribute('data-rh-consent');if(!((k==='analytics'&&c.a)||(k==='marketing'&&c.m)))return;Array.prototype.slice.call(t.content.childNodes).forEach(function(n){var r=n;if(n.nodeName==='SCRIPT'){r=d.createElement('script');for(var i=0;i<n.attributes.length;i++)r.setAttribute(n.attributes[i].name,n.attributes[i].value);r.text=n.text}else r=n.cloneNode(true);t.parentNode.insertBefore(r,t)});t.parentNode.removeChild(t)})}
if(ck){var c0=read();if(c0)release(c0);else ck.hidden=false;ck.addEventListener('click',function(ev){var b=ev.target.closest('[data-rh-ck-act]');if(!b)return;var a=b.getAttribute('data-rh-ck-act'),c=null;if(a==='accept')c={a:1,m:1};else if(a==='reject')c={a:0,m:0};else if(a==='choices'){var p=ck.querySelector('.rh-ck-choices');p.hidden=!p.hidden;return}else if(a==='save'){var ia=ck.querySelector('[data-rh-ck=a]'),im=ck.querySelector('[data-rh-ck=m]');c={a:ia&&ia.checked?1:0,m:im&&im.checked?1:0}}if(c){save(c);ck.hidden=true;release(c)}});d.addEventListener('click',function(ev){var o=ev.target.closest&&ev.target.closest('[data-rh-ck-open]');if(o){ev.preventDefault();ck.hidden=false}})}
})();`;
