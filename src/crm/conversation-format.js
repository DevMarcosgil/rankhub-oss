import { parseInline } from '../field/rich-text.js';
import { escapeHtml } from './email-builder.js';

// Inbox email supports only bold, italic and underline. Treat the rest of the rich grammar as literal text.
export function formattedEmail(body) {
  const nodes = parseInline(String(body).replace(/[\\[\](){}|]/g, c => '\\' + c));
  const tags = { b:'strong', i:'em', u:'u' };
  function format(items) {
    let text = '', html = '';
    for (const node of items) {
      if (node.t === 'text') { text += node.s; html += escapeHtml(node.s); }
      else if (node.t === 'br') { text += '\n'; html += '<br>'; }
      else if (tags[node.t]) {
        const child = format(node.c), tag = tags[node.t];
        text += child.text;
        html += '<' + tag + '>' + child.html + '</' + tag + '>';
      }
    }
    return {text, html};
  }
  return format(nodes);
}
