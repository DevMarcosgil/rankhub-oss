// Form embed layouts and triggers (GHL parity wave 2, lane 11, GHL-703): inline, popup, slide-in and sticky bar, opened on
// load, after a delay, at a scroll depth, on exit intent, or when a visitor clicks something marked data-rankhub-open. The
// owner pastes ONE script tag on their own website; the form itself stays at /f/<token> inside an iframe, so nothing typed
// into it is readable by the page around it. Pure: embedJs(token, options) returns JavaScript, embedSnippet() the tag.
export const LAYOUTS = ['inline', 'popup', 'slide', 'bar'];
export const TRIGGERS = ['load', 'delay', 'scroll', 'exit', 'click'];
export const TOKEN = /^[a-f0-9]{64}$/;

export function cleanEmbedOptions(q = {}) {
  const layout = LAYOUTS.includes(q.layout) ? q.layout : 'inline';
  const trigger = layout === 'inline' ? 'load' : (TRIGGERS.includes(q.trigger) ? q.trigger : 'delay');
  const n = (v, min, max, def) => { const x = Number(v); return Number.isInteger(x) && x >= min && x <= max ? x : def; };
  return { layout, trigger, delay: n(q.delay, 0, 120, 5), scroll: n(q.scroll, 5, 100, 50), once: String(q.once) === '0' ? 0 : 1, height: n(q.height, 200, 1600, 640) };
}
export const embedPath = (token, o) => `/site/_embed/${token}.js?${new URLSearchParams(Object.entries(cleanEmbedOptions(o)).map(([k, v]) => [k, String(v)]))}`;
export function embedSnippet(origin, token, o) {
  if (!TOKEN.test(token)) throw new Error('A valid form token is required');
  return `<script src="${String(origin).replace(/[<>"']/g, '')}${embedPath(token, o)}" async></script>`;
}

export function embedJs(token, options) {
  if (!TOKEN.test(token)) throw new Error('A valid form token is required');
  const o = cleanEmbedOptions(options);
  return `(function(){try{var s=document.currentScript;if(!s)return;var origin=new URL(s.src).origin;var cfg=${JSON.stringify(o)};var key='rhform_${token.slice(0, 12)}';
function seen(){try{return localStorage.getItem(key)==='1'}catch(e){return false}}function mark(){try{if(cfg.once)localStorage.setItem(key,'1')}catch(e){}}
function frame(){var f=document.createElement('iframe');f.src=origin+'/f/${token}?embed=1';f.title='Form';f.setAttribute('sandbox','allow-forms allow-scripts allow-same-origin allow-popups');f.setAttribute('loading','lazy');f.style.cssText='border:0;width:100%;height:'+cfg.height+'px;max-width:640px;background:#fff';
window.addEventListener('message',function(e){if(e.origin!==origin||e.source!==f.contentWindow)return;var h=e.data&&e.data.rhFormHeight;if(typeof h==='number'&&h>100&&h<5000)f.style.height=Math.ceil(h)+'px'});return f}
if(cfg.layout==='inline'){s.parentNode.insertBefore(frame(),s.nextSibling);return}
var box=document.createElement('div');box.setAttribute('role','dialog');box.setAttribute('aria-modal',cfg.layout==='popup'?'true':'false');
var x=document.createElement('button');x.type='button';x.textContent='\\u00d7';x.setAttribute('aria-label','Close');x.style.cssText='position:absolute;right:8px;top:2px;font-size:26px;background:none;border:0;cursor:pointer;line-height:1';
var inner=document.createElement('div');inner.style.cssText='position:relative;background:#fff;border-radius:10px;padding:8px;box-shadow:0 8px 30px rgba(0,0,0,.3);max-width:660px;width:100%;max-height:92vh;overflow:auto';inner.appendChild(x);inner.appendChild(frame());box.appendChild(inner);
if(cfg.layout==='popup')box.style.cssText='position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;z-index:2147483000;padding:12px';
else if(cfg.layout==='slide')box.style.cssText='position:fixed;right:16px;bottom:16px;width:min(420px,calc(100vw - 32px));z-index:2147483000';
else box.style.cssText='position:fixed;left:0;right:0;bottom:0;z-index:2147483000;display:flex;justify-content:center;padding:8px;background:rgba(0,0,0,.35)';
var disp=cfg.layout==='slide'?'block':'flex';box.style.display='none';document.body.appendChild(box);
function isOpen(){return box.style.display!=='none'}
function show(){if(isOpen()||(cfg.once&&seen()))return;box.style.display=disp;mark()}
function hide(){box.style.display='none'}
x.addEventListener('click',hide);box.addEventListener('click',function(e){if(e.target===box&&cfg.layout==='popup')hide()});document.addEventListener('keydown',function(e){if(e.key==='Escape')hide()});
document.addEventListener('click',function(e){var t=e.target.closest&&e.target.closest('[data-rankhub-open]');if(t){e.preventDefault();box.style.display=disp}});
if(cfg.trigger==='load')show();else if(cfg.trigger==='delay')setTimeout(show,cfg.delay*1000);
else if(cfg.trigger==='scroll')window.addEventListener('scroll',function h(){var d=document.documentElement,p=(window.scrollY+window.innerHeight)/Math.max(1,d.scrollHeight)*100;if(p>=cfg.scroll){window.removeEventListener('scroll',h);show()}},{passive:true});
else if(cfg.trigger==='exit')document.addEventListener('mouseout',function h(e){if(!e.relatedTarget&&e.clientY<=0){document.removeEventListener('mouseout',h);show()}});
}catch(e){if(window.console)console.warn('RankHub form',e)}})();`;
}
