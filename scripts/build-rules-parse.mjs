// Parser for the seo-checklist-optimization audit files. Used by scripts/build-rules.mjs.
// Reads markdown (never modifies it) and returns rules [{ id, block, blockTitle, text, how, pass, detail, severity }].
import fs from 'node:fs';

const SEV = (s) => (/🔴/u.test(s) ? 'blocker' : /🟢/u.test(s) ? 'info' : /🟡/u.test(s) ? 'note' : /⚠/u.test(s) ? 'risk' : null);
const clean = (s) => String(s).replace(/\*\*/g, '').replace(/[🔴🟢🟡🛑]/gu, '').replace(/\*portfolio-relevant\*/g, '').replace(/⚠\s*/gu, '').replace(/\s+/g, ' ').trim();

function grab(body, label) {
  const re = new RegExp('\\*\\*' + label + ':?\\*\\*:?\\s*([\\s\\S]*?)(?=\\n\\*\\*[A-Z][^*]{1,30}:?\\*\\*|\\n\\n|$)', 'i');
  const m = re.exec(body);
  return m ? clean(m[1]) : null;
}

export function parseAudit(file, { defaultSeverity = 'warning', blockSeverity = {} } = {}) {
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const rules = [];
  let block = null; let blockTitle = null; let cur = null; let inFence = false; let multi = null; let subsection = null;
  const flush = () => {
    if (!cur) return;
    const body = cur.lines.join('\n').trim();
    cur.how = grab(body, 'How'); cur.pass = grab(body, 'Pass'); cur.fix = grab(body, 'If not') || grab(body, 'Fix');
    cur.detail = clean(body).slice(0, 900);
    delete cur.lines;
    rules.push(cur);
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^```/.test(l)) { inFence = !inFence; if (cur) cur.lines.push(l); continue; }
    if (!inFence) {
      if (/^# SCORECARD/.test(l) || /^# AFTER PUBLISHING/.test(l)) { flush(); break; }
      let m = /^# BLOCK ([A-Z-]+[A-Z]?)\s+—\s+(.*?)\.\s*(\d+) checks/.exec(l);
      if (m) { flush(); multi = null; block = m[1]; blockTitle = clean(m[2]); subsection = null; continue; }
      if (/^# /.test(l)) { flush(); multi = null; continue; }
      if (/^## /.test(l)) { flush(); multi = null; subsection = clean(l.replace(/^##\s+/, '').replace(/\(\d+\)/, '')); continue; }
      m = /^### ((?:CI-[A-J]|R-[A-I]|[A-G])\d+[a-z]?)\s+[—-]\s+(.*)$/.exec(l);
      if (m && block) {
        flush(); multi = null;
        const raw = m[2];
        cur = { id: m[1], block, blockTitle, subsection, text: clean(raw), severity: SEV(raw) || blockSeverity[block] || defaultSeverity, lines: [] };
        continue;
      }
      m = /^### ([A-G])(\d+)[–-]([A-G]?)(\d+)\s+[—-]\s+(.*)$/.exec(l);
      if (m && block) { flush(); multi = { block, letter: m[1], group: clean(m[5]) }; continue; }
      if (/^### /.test(l)) { flush(); multi = null; continue; }
      if (multi) {
        const n = /^(\d+)\.\s+(.*)$/.exec(l);
        if (n) rules.push({ id: `${multi.letter}${n[1]}`, block: multi.block, blockTitle, subsection: multi.group, text: clean(n[2]), severity: blockSeverity[multi.block] || defaultSeverity, how: null, pass: null, fix: null, detail: clean(n[2]) });
        continue;
      }
    }
    if (cur) cur.lines.push(l);
  }
  flush();
  return rules;
}
