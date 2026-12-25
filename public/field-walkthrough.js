// The walkthrough runs only when the user submits the form. Dictation just fills the editable transcript.
(() => {
  const panel = document.querySelector('[data-walkthrough]');
  if (!panel) return;
  const button = panel.querySelector('[data-walkthrough-dictate]');
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  const label = button.textContent.trim();
  const transcript = panel.querySelector('[name="transcript"]');
  const status = panel.querySelector('[data-walkthrough-status]');
  const picker = panel.hasAttribute('data-project') ? document.querySelector('[data-cam="job"]') : null;
  const review = panel.querySelector('[data-review-walkthrough]');
  let active = null;
  let key;
  let afterDictation = null;
  let stopTimer;
  function cancelPendingAction() {
    clearTimeout(stopTimer);
    afterDictation = null;
  }
  function finishBeforeLeaving(event, next) {
    if (!navigator.onLine) {
      event.preventDefault();
      status.textContent = 'Reconnect to continue. Your notes stay on this device.';
      return;
    }
    if (!active) return;
    event.preventDefault();
    if (afterDictation) return;
    const speech = active;
    afterDictation = next;
    // Final results can arrive after stop(). A silent engine must not block navigation forever.
    stopTimer = setTimeout(() => {
      if (active !== speech) return;
      speech.onend();
      try { speech.abort(); } catch {}
    }, 2500);
    try { speech.stop(); } catch { speech.onend(); }
  }

  function selectJob() {
    const job = picker ? picker.value : panel.dataset.job;
    const next = job && panel.dataset.scope ? 'rankhub.' + (panel.dataset.noteKind || 'walkthrough') + '.' + panel.dataset.scope + '.' + job : null;
    if (next === key && key !== null) return;
    if (next !== key) cancelPendingAction();
    if (active && next !== key) { const previous = active; active = null; previous.abort(); }
    key = next;
    transcript.disabled = !!picker && !job;
    button.hidden = !Recognition || transcript.disabled;
    button.textContent = label;
    button.setAttribute('aria-pressed', 'false');
    status.textContent = transcript.disabled ? 'Choose a job on the camera first.' : '';
    try {
      if (key && panel.dataset.complete === '1') { localStorage.removeItem(key); delete panel.dataset.complete; }
      transcript.value = key ? localStorage.getItem(key) || '' : '';
    } catch { transcript.value = ''; }
    if (review) {
      review.hidden = !job;
      if (job) review.href = '/field/photo-ai?project=' + encodeURIComponent(panel.dataset.project) + '&job_id=' + encodeURIComponent(job) + '#walkthrough-review';
      else review.removeAttribute('href');
    }
  }
  if (picker) {
    picker.addEventListener('change', selectJob);
    picker.addEventListener('camera-job-selected', selectJob);
    function openWalkthrough() {
      if (location.hash === '#walkthrough-notes') panel.open = true;
    }
    openWalkthrough();
    window.addEventListener('hashchange', openWalkthrough);
    document.querySelector('[data-open-walkthrough]')?.addEventListener('click', () => { panel.open = true; });
  }
  selectJob();
  transcript.addEventListener('input', () => {
    if (!key) return;
    try {
      if (transcript.value) localStorage.setItem(key, transcript.value);
      else localStorage.removeItem(key);
    } catch { status.textContent = 'Device storage is unavailable. Keep this page open to retain your notes.'; }
  });
  button.addEventListener('click', () => {
    if (active) { active.stop(); return; }
    const speech = new Recognition();
    speech.continuous = true;
    speech.interimResults = false;
    if (!navigator.onLine && 'processLocally' in speech) speech.processLocally = true;
    const lang = document.documentElement.lang;
    speech.lang = !lang || lang === 'en' ? 'en-US' : lang;
    speech.onresult = event => {
      if (active !== speech) return;
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (!event.results[i].isFinal) continue;
        const words = event.results[i][0].transcript.trim();
        transcript.value = (transcript.value + ' ' + words).trim().slice(0, transcript.maxLength);
        transcript.dispatchEvent(new Event('input', { bubbles: true }));
      }
    };
    speech.onend = () => {
      if (active !== speech) return;
      active = null;
      button.textContent = label;
      button.setAttribute('aria-pressed', 'false');
      if (status.textContent === 'Listening…') status.textContent = 'Dictation stopped.';
      const next = afterDictation;
      cancelPendingAction();
      if (next) next();
    };
    speech.onerror = () => {
      if (active !== speech) return;
      status.textContent = navigator.onLine ? 'Dictation is unavailable. You can type or edit your notes here.'
        : 'Offline dictation is unavailable. Type or use your keyboard microphone.';
    };
    try {
      active = speech;
      button.textContent = 'Stop dictation';
      button.setAttribute('aria-pressed', 'true');
      status.textContent = 'Listening…';
      speech.start();
    } catch { speech.onerror(); speech.onend(); }
  });
  review?.addEventListener('click', event => {
    if (event.button || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    finishBeforeLeaving(event, () => location.assign(review.href));
  });
  if (panel instanceof HTMLFormElement) {
    // A required transcript may remain empty until the recognition engine emits its last words.
    panel.addEventListener('click', event => {
      const submitter = event.target.closest('button[type="submit"], input[type="submit"]');
      if (submitter) finishBeforeLeaving(event, () => panel.requestSubmit(submitter));
    });
    panel.addEventListener('submit', event => {
      finishBeforeLeaving(event, () => event.submitter ? panel.requestSubmit(event.submitter) : panel.requestSubmit());
    });
  }
  window.addEventListener('pagehide', () => {
    cancelPendingAction();
    active?.abort();
  });
})();
