// Standard HTML forms also work without JS. With JS, retain the owner's notes
// on validation errors and always read the committed record back after a save.
(() => {
  const board = document.querySelector('.br-board');
  if (!board) return;
  const print = board.querySelector('[data-board-print]');
  print.hidden = false;
  print.addEventListener('click', () => window.print());
  board.addEventListener('click', event => {
    const link = event.target.closest('[data-board-topic]');
    if (!link) return;
    const form = document.getElementById('board-assign');
    form.open = true;
    form.querySelector('select[name=topic]').value = link.dataset.boardTopic;
    form.querySelector('input[name=lead]').focus();
  });
  board.addEventListener('submit', async event => {
    const form = event.target.closest('form[data-board-save]');
    if (!form) return;
    event.preventDefault();
    const button = form.querySelector('button[type=submit]');
    if (button.disabled) return;
    const message = form.querySelector('[role=alert]');
    message.hidden = true;
    button.disabled = true;
    const url = new URL(form.action);
    url.searchParams.set('format', 'json');
    try {
      const response = await fetch(url, {
        method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': document.querySelector('meta[name=csrf-token]').content },
        body: JSON.stringify(Object.fromEntries(new FormData(form))),
      });
      const result = await response.json();
      if (!response.ok || !result.location) {
        message.textContent = result.message || result.error || 'The board could not confirm this change.';
      } else {
        history.replaceState(null, '', result.location);
        window.location.reload();
        return;
      }
    } catch {
      message.textContent = 'No confirmation received. Check the record before retrying. Your notes are still here.';
    }
    message.hidden = false;
    button.disabled = false;
  });
})();
