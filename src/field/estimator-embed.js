// src/field/estimator-embed.js — embedding the Instant Estimator on the owner's own website (lane 3). Pure strings, no database.
//   iframe snippet   <iframe src=".../estimate/<token>/embed" sandbox="allow-forms allow-same-origin allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox" ...>
//   script snippet   <script src=".../widgets/estimate.js" data-token="<token>"></script>  (builds the same sandboxed iframe)
// The embed page, its manual step and its PDF may be framed by other sites. The full-page routes stay frame-ancestors 'self'.
// Manual mode navigates the iframe itself (no target, so no allow-top-navigation). The PDF is a same-origin anchor with
// download= and Content-Disposition: attachment, which needs allow-downloads. allow-popups is for the financing and terms
// links that already use target="_blank"; allow-popups-to-escape-sandbox lets that new tab run as a normal page.
// The embed document's own CSP still has no script-src, so allow-scripts does not let the form run a script.
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
// What the embed page may load and do: its own styles and images, forms posted to itself, no scripts, no plug-ins, no base tag.
// Google Fonts stay off this list. The embed layout does not request them.
export const EMBED_CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors *";
// A downloaded PDF is not a document. No frame-ancestors here: frame-ancestors 'self' is what blocked the download
// when the iframe on another site navigated to the file (net::ERR_BLOCKED_BY_RESPONSE).
export const DOWNLOAD_CSP = "default-src 'none'";
// The full page (not embedded) may only be framed by itself.
export const PAGE_CSP = "frame-ancestors 'self'";
export const SANDBOX = 'allow-forms allow-same-origin allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox';

const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function iframeSnippet(origin, token) {
  if (!TOKEN_RE.test(token)) throw new Error('A valid estimator token is required');
  return `<iframe src="${attr(origin)}/estimate/${token}/embed" title="Get your roof estimate" width="100%" height="720" style="border:0;max-width:640px" sandbox="${SANDBOX}" loading="lazy" referrerpolicy="no-referrer"></iframe>`;
}
export function scriptSnippet(origin, token) {
  if (!TOKEN_RE.test(token)) throw new Error('A valid estimator token is required');
  return `<script src="${attr(origin)}/widgets/estimate.js" data-token="${token}" async></script>`;
}
// The loader: reads its own data-token, checks the shape, and puts the same sandboxed iframe where the script tag sits.
export function loaderJs() {
  return `(function(){try{var s=document.currentScript;var t=s&&s.getAttribute("data-token");if(!t||!/^[A-Za-z0-9_-]{43}$/.test(t))return;`
    + `var o=new URL(s.src).origin;var f=document.createElement("iframe");f.src=o+"/estimate/"+t+"/embed";f.title="Get your roof estimate";`
    + `f.setAttribute("sandbox",${JSON.stringify(SANDBOX)});f.setAttribute("loading","lazy");f.setAttribute("referrerpolicy","no-referrer");`
    + `f.style.cssText="border:0;width:100%;max-width:640px;height:720px";if(s.parentNode)s.parentNode.insertBefore(f,s.nextSibling)}catch(e){if(window.console)console.warn("RankHub estimator",e)}})();`;
}
