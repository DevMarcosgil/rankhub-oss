// Embedding a form, survey or quiz on the owner's own website. Pure strings, no database.
//   iframe snippet   <iframe src=".../f/<token>?embed=1" ...>
//   script snippet   <script src=".../f/<token>/embed.js" async></script>  (builds the same iframe and keeps its height in step with the form)
// The page inside posts only its own height ({ rhFormHeight: n }) to the parent; no answers ever leave through postMessage.
export const FORM_TOKEN_RE = /^[a-f0-9]{64}$/;
export const FORM_SANDBOX = 'allow-forms allow-scripts allow-same-origin allow-popups';
const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function formIframeSnippet(origin, token, title = 'Form') {
  if (!FORM_TOKEN_RE.test(token)) throw new Error('A valid form token is required');
  return `<iframe src="${attr(origin)}/f/${token}?embed=1" title="${attr(String(title).slice(0, 80))}" width="100%" height="640" style="border:0;max-width:640px" sandbox="${FORM_SANDBOX}" loading="lazy"></iframe>`;
}
export function formScriptSnippet(origin, token) {
  if (!FORM_TOKEN_RE.test(token)) throw new Error('A valid form token is required');
  return `<script src="${attr(origin)}/f/${token}/embed.js" async></script>`;
}
// The loader for one form. The token is baked in and checked again here, so the script URL cannot be bent to frame anything else.
export function formLoaderJs(token) {
  if (!FORM_TOKEN_RE.test(token)) throw new Error('A valid form token is required');
  return `(function(){try{var s=document.currentScript;if(!s)return;var o=new URL(s.src).origin;var f=document.createElement("iframe");`
    + `f.src=o+"/f/${token}?embed=1";f.title="Form";f.setAttribute("sandbox",${JSON.stringify(FORM_SANDBOX)});f.setAttribute("loading","lazy");`
    + `f.style.cssText="border:0;width:100%;max-width:640px;height:640px";`
    + `window.addEventListener("message",function(e){if(e.origin!==o||e.source!==f.contentWindow)return;var h=e.data&&e.data.rhFormHeight;`
    + `if(typeof h==="number"&&h>100&&h<5000)f.style.height=Math.ceil(h)+"px"});`
    + `if(s.parentNode)s.parentNode.insertBefore(f,s.nextSibling)}catch(e){if(window.console)console.warn("RankHub form",e)}})();`;
}
