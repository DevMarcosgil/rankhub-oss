// GoHighLevel parity lane C (2026-11-13), D-A2-067: call from my own phone, then log it. The Dialer tab shows a "Call from my phone"
// tel: link (CRM_SIM_CALL_LOG). Tapping it opens the phone's own dialer, so RankHub places nothing. When the person comes back to this
// page, the log form for that contact opens and takes focus. Without this script the same form is still on the page under
// "Log this call". Nothing is sent anywhere: the marker lives in this tab's sessionStorage only.
(function () {
  var KEY = 'rh_sim_call';
  function save(v) { try { sessionStorage.setItem(KEY, JSON.stringify(v)); } catch (e) { /* storage off: the form is still on the page */ } }
  function load() { try { return JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) { return null; } }
  function clear() { try { sessionStorage.removeItem(KEY); } catch (e) { /* nothing to clear */ } }
  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('[data-sim-call]') : null;
    if (a) save({ contact: String(a.getAttribute('data-sim-call') || '').replace(/[^0-9]/g, ''), at: Date.now() });
  });
  function promptLog() {
    var m = load();
    if (!m || !m.contact) return;
    if (Date.now() - Number(m.at || 0) < 2000) return; // the page is still handing over to the dialer
    clear();
    var el = document.querySelector('[data-sim-log="' + m.contact + '"]');
    if (!el) return;
    if (el.tagName === 'DETAILS') el.open = true;
    if (el.scrollIntoView) el.scrollIntoView({ block: 'center' });
    var field = el.querySelector('select, input:not([type=hidden])');
    if (field && field.focus) field.focus();
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') promptLog(); });
  window.addEventListener('focus', promptLog);
  window.addEventListener('pageshow', promptLog);
})();
