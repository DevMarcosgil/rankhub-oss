for (const bar of document.querySelectorAll('[data-email-format]')) {
  bar.addEventListener('click', event => {
    const button = event.target.closest('[data-marker]');
    if (!button) return;
    const box = bar.closest('form').elements.body;
    const start = box.selectionStart, end = box.selectionEnd;
    const marker = button.dataset.marker;
    box.setRangeText(marker + box.value.slice(start, end) + marker, start, end);
    box.focus();
    box.setSelectionRange(start + marker.length, end + marker.length);
    bar.querySelector('[name=body_style]').value = 'rich';
    box.dispatchEvent(new Event('input', {bubbles:true}));
  });
}
