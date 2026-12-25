const printSelection = document.querySelector('[data-health-print]');
if (printSelection) {
  printSelection.hidden = false;
  printSelection.addEventListener('click', () => window.print());
}
