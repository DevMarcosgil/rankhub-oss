// The site menu as plain text, so a person can edit it in one box (GHL parity wave 2, lane 11, GHL-664). Pure.
//   Home | page:home
//   Services | page:services          a top-level item: "label | where it goes"
//     Roof repair | page:repair       two spaces = a sub-link under the item above
//   Resources                         an item with no address that only opens its sub-links
//     [Guides]                        "[Title]" starts a column of a mega menu
//       How to choose | https://example.com/choose
// navFromText() returns the structure cleanNav() (blocks.js) validates; navToText() is its inverse for the editor.
import { bad } from './rules.js';

export function navFromText(text) {
  const out = [];
  let top = null; let col = null;
  const rows = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  if (rows.length > 120) bad('The menu text is too long');
  rows.forEach((raw, i) => {
    if (!raw.trim()) return;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    const at = `Menu line ${i + 1}`;
    const colMatch = /^\[(.{1,40})\]$/.exec(line);
    if (indent === 0) {
      const [label, ...rest] = line.split('|');
      top = { label: label.trim(), href: rest.join('|').trim() };
      if (!top.label) bad(`${at} needs a label`);
      out.push(top); col = null;
    } else if (!top) {
      bad(`${at} is indented but there is no item above it`);
    } else if (colMatch && indent <= 3) {
      col = { title: colMatch[1].trim(), links: [] };
      (top.mega ||= { columns: [] }).columns.push(col);
    } else if (indent >= 4 && col) {
      const [label, ...rest] = line.split('|');
      if (!label.trim() || !rest.join('|').trim()) bad(`${at} needs "label | address"`);
      col.links.push({ label: label.trim(), href: rest.join('|').trim() });
    } else if (indent >= 2 && !col) {
      const [label, ...rest] = line.split('|');
      if (!label.trim() || !rest.join('|').trim()) bad(`${at} needs "label | address"`);
      (top.children ||= []).push({ label: label.trim(), href: rest.join('|').trim() });
    } else {
      bad(`${at} is not in a place the menu understands`);
    }
  });
  return out;
}

export function navToText(nav) {
  const lines = [];
  for (const n of Array.isArray(nav) ? nav : []) {
    lines.push(n.href ? `${n.label} | ${n.href}` : n.label);
    for (const c of n.children || []) lines.push(`  ${c.label} | ${c.href}`);
    for (const col of n.mega?.columns || []) {
      lines.push(`  [${col.title}]`);
      for (const l of col.links || []) lines.push(`    ${l.label} | ${l.href}`);
    }
  }
  return lines.join('\n');
}
