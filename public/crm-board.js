// Deals board: drag a card to another stage (GHLD-09). Native browser drag events, no library. Dropping a card on another
// column posts the board's own "move" (action=move with expected_stage_id, the same call as the card's Move dropdown), so
// permissions, history, status, job sync and the stage trigger are the server's, unchanged. If the server refuses or the
// network fails, the card goes back to where it was and the error shows above the board. The Move dropdown on every card
// stays for keyboard and phone users; touch drag is not attempted. Loaded only for a login that can write.
(() => {
  const board = document.querySelector('[data-board]');
  if (!board) return;
  const banner = document.querySelector('[data-board-error]');
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  let dragging = null; let busy = false;
  const say = (msg) => { if (!banner) return; banner.textContent = msg || ''; banner.hidden = !msg; };
  const columns = () => board.querySelectorAll('.kanban-col[data-stage]');
  const clearTargets = () => columns().forEach((c) => c.classList.remove('drop-target'));
  // A link inside a draggable card would start a link drag; make it drag the card instead.
  board.querySelectorAll('.kanban-card a').forEach((a) => { a.draggable = false; });

  board.addEventListener('dragstart', (e) => {
    const card = e.target.closest ? e.target.closest('.kanban-card[data-deal]') : null;
    if (!card || busy) { e.preventDefault(); return; }
    dragging = card; say('');
    card.classList.add('dragging');
    if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', card.dataset.deal); } catch (err) { /* some browsers refuse */ } }
  });
  board.addEventListener('dragend', () => { if (dragging) dragging.classList.remove('dragging'); dragging = null; clearTargets(); });
  board.addEventListener('dragover', (e) => {
    const col = dragging && e.target.closest ? e.target.closest('.kanban-col[data-stage]') : null;
    if (!col) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    clearTargets(); col.classList.add('drop-target');
  });
  board.addEventListener('dragleave', (e) => {
    const col = e.target.closest ? e.target.closest('.kanban-col[data-stage]') : null;
    if (col && !col.contains(e.relatedTarget)) col.classList.remove('drop-target');
  });
  board.addEventListener('drop', (e) => {
    const col = dragging && e.target.closest ? e.target.closest('.kanban-col[data-stage]') : null;
    if (!col) return;
    e.preventDefault(); clearTargets();
    const card = dragging; dragging = null; card.classList.remove('dragging');
    if (col.dataset.stage === card.dataset.col) return; // dropped where it already is: nothing to save
    save(card, col);
  });

  async function save(card, col) {
    const home = card.parentNode; const next = card.nextSibling;
    const back = () => { if (next && next.parentNode === home) home.insertBefore(card, next); else home.appendChild(card); };
    busy = true; say('');
    const head = col.querySelector('.kanban-col-head');
    if (head) head.after(card); else col.appendChild(card);
    const body = new URLSearchParams({ action: 'move', opportunity_id: card.dataset.deal, stage_id: col.dataset.stage, expected_stage_id: card.dataset.stage, _csrf: csrf() });
    try {
      const res = await fetch(board.dataset.boardUrl, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf() }, body });
      if (!res.ok) {
        let msg = '';
        try { msg = (await res.json()).error || ''; } catch (err) { /* not JSON */ }
        back(); say(msg || 'The move was not saved (' + res.status + '). The card is back where it was.');
      } else {
        location.reload(); // columns, totals and status chips come from the server, so show what it saved
        return;
      }
    } catch (err) {
      back(); say('The move was not saved: no connection. The card is back where it was.');
    }
    busy = false;
  }
})();
