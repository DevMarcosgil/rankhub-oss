// public/field-history.js - the measure page's undo / redo stack, kept apart from the map code so it runs under plain node.
// `h` is any object with { history: [], future: [], last: '' }: `last` is the committed state as JSON, `history` the earlier
// commits (oldest first, at most 100), `future` what Redo can bring back. Every call returns the JSON to restore, or null.
export const MAX_HISTORY = 100;

// A new committed state: the old one becomes one undo step and Redo is cleared.
export function commitSnapshot(h, json) {
  h.history.push(h.last);
  if (h.history.length > MAX_HISTORY) h.history.shift();
  h.future = [];
  h.last = json;
}
// One step back: exactly the last commit is taken off.
export function undoSnapshot(h) {
  if (!h.history.length) return null;
  h.future.push(h.last);
  h.last = h.history.pop();
  return h.last;
}
export function redoSnapshot(h) {
  if (!h.future.length) return null;
  h.history.push(h.last);
  h.last = h.future.pop();
  return h.last;
}
