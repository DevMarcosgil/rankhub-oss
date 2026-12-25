// Server-side SVG mind-map: the seed in the middle, clusters on a ring, top keywords as leaves.
// Pure string output, HTML-escaped, no client script, so it prints to PDF as-is.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

// clusters: [{ head, volume, keywords: [{ keyword, volume }] }]
export function mindMapSvg(seed, clusters, { maxClusters = 8, leaves = 3, width = 920, height = 560 } = {}) {
  const cx = width / 2; const cy = height / 2;
  const list = (clusters || []).slice(0, maxClusters);
  const parts = [`<svg class="mindmap" viewBox="0 0 ${width} ${height}" role="img" aria-label="Mind-map of ${esc(seed)}" xmlns="http://www.w3.org/2000/svg">`];
  const n = list.length || 1;
  const r1 = 150; const r2 = 250;
  list.forEach((c, i) => {
    const a = (Math.PI * 2 * i) / n - Math.PI / 2;
    const x = cx + Math.cos(a) * r1; const y = cy + Math.sin(a) * r1;
    parts.push(`<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" class="mm-edge"/>`);
    const ks = (c.keywords || []).slice(0, leaves);
    ks.forEach((k, j) => {
      const spread = ks.length > 1 ? (j - (ks.length - 1) / 2) * 0.32 : 0;
      const lx = cx + Math.cos(a + spread) * r2; const ly = cy + Math.sin(a + spread) * r2;
      parts.push(`<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${lx.toFixed(1)}" y2="${ly.toFixed(1)}" class="mm-edge mm-edge-leaf"/>`);
      const anchor = Math.cos(a) >= 0 ? 'start' : 'end';
      const tx = lx + (anchor === 'start' ? 6 : -6);
      parts.push(`<circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="3.5" class="mm-leaf"/><text x="${tx.toFixed(1)}" y="${(ly + 4).toFixed(1)}" text-anchor="${anchor}" class="mm-leaf-t">${esc(clip(k.keyword, 30))}</text>`);
    });
    parts.push(`<g class="mm-node"><rect x="${(x - 44).toFixed(1)}" y="${(y - 16).toFixed(1)}" width="88" height="32" rx="6"/><text x="${x.toFixed(1)}" y="${(y - 2).toFixed(1)}" text-anchor="middle" class="mm-node-t">${esc(clip(c.head, 14))}</text><text x="${x.toFixed(1)}" y="${(y + 11).toFixed(1)}" text-anchor="middle" class="mm-node-v">${esc(Number(c.volume || 0).toLocaleString('en-US'))}/mo</text></g>`);
  });
  parts.push(`<g class="mm-root"><rect x="${cx - 70}" y="${cy - 20}" width="140" height="40" rx="8"/><text x="${cx}" y="${cy + 5}" text-anchor="middle">${esc(clip(seed, 20))}</text></g>`);
  parts.push('</svg>');
  return parts.join('');
}
