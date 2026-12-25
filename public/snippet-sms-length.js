(() => {
  'use strict';

  // GSM 03.38 default alphabet and extension table. The escape is not text.
  const basic = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà');
  const extended = new Set('\f^{}\\[~]|€');
  const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

  function measure(text) {
    const points = Array.from(text);
    const gsm = points.every(point => basic.has(point) || extended.has(point));
    const sizes = points.map(point => gsm ? (extended.has(point) ? 2 : 1) : point.length);
    const units = sizes.reduce((total, n) => total + n, 0);
    let segments = units ? 1 : 0;

    if (units > (gsm ? 160 : 70)) {
      const limit = gsm ? 153 : 67;
      let used = 0;
      for (const size of sizes) {
        // Keep escape pairs and UTF-16 surrogate pairs in the same segment.
        if (used + size > limit) {
          segments += 1;
          used = 0;
        }
        used += size;
      }
    }

    const count = graphemes ? Array.from(graphemes.segment(text)).length : points.length;
    return `${count} ${count === 1 ? 'character' : 'characters'} · estimated ${segments} SMS ${segments === 1 ? 'segment' : 'segments'} (${gsm ? 'GSM-7' : 'Unicode'})`;
  }

  for (const form of document.querySelectorAll('[data-sms-snippet-editor]')) {
    const { channel, body } = form.elements;
    const panel = form.querySelector('[data-sms-length]');
    const result = form.querySelector('[data-sms-length-result]');
    const refresh = () => {
      const isSms = channel.value === 'sms';
      panel.hidden = !isSms;
      if (isSms) {
        body.setAttribute('aria-describedby', 'snippet-sms-length-note');
        const summary = measure(body.value);
        if (result.textContent !== summary) result.textContent = summary;
      } else {
        body.removeAttribute('aria-describedby');
        result.textContent = '';
      }
    };
    body.addEventListener('input', refresh);
    channel.addEventListener('change', refresh);
    refresh();
  }
})();
