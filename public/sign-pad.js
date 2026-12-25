// Shared signature canvas for every signing surface: /sign/<token> and in-app "Sign as me" (views/public/sign.ejs),
// proposals /p/<token> and change orders /c/<token> (views/public/_signpad.ejs). Built on signature_pad 5.1.4
// (MIT, vendored: public/vendor/signature_pad.umd.min.js), which gives smooth, pressure-aware strokes on phones and
// keeps the stroke data. The server stores that data beside the PNG (field_signatures.strokes, migration 117) for the
// audit trail. window.rhSignPad(canvas, { color }) → { isEmpty(), png(), strokes(), clear() }.
(function () {
  if (window.rhSignPad) return;
  window.rhSignPad = function (canvas, opts) {
    if (typeof window.SignaturePad !== 'function') throw new Error('The signature pad did not load. Reload the page.');
    var color = (opts && opts.color) || '#111';
    var pad = new window.SignaturePad(canvas, { penColor: color, minWidth: 0.8, maxWidth: 2.6, throttle: 8 });
    // signature_pad draws in CSS pixels: size the backing store to the displayed size times the device pixel ratio,
    // or strokes land offset and blurry on a phone. Redraw what was there after a resize (rotation, keyboard).
    function fit() {
      var ratio = Math.max(window.devicePixelRatio || 1, 1);
      var w = canvas.offsetWidth; var h = canvas.offsetHeight;
      if (!w || !h) return;
      var data = pad.toData();
      canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
      canvas.getContext('2d').scale(ratio, ratio);
      pad.clear();
      if (data.length) pad.fromData(data);
    }
    fit();
    window.addEventListener('resize', fit);
    return {
      isEmpty: function () { return pad.isEmpty(); },
      png: function () { return pad.toDataURL('image/png'); },
      strokes: function () { return JSON.stringify(pad.toData()); },
      clear: function () { pad.clear(); },
    };
  };
})();
