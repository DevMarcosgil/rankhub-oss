/* CompanyCam completion (2026-11-29): Map This Photo — the per-photo map on the photo detail page.
   Same construction as the Photos page map (public/field-photos.js, BQ-31): MapLibre is vendored at
   /static/vendor and loaded only when the Location panel opens; imagery is KyFromAbove through the
   app's own tile proxy (/field/imagery, z15..z21). Outside Kentucky the imagery is blank but the pin
   still shows. Coordinates come from the photo-map-data JSON blob the page renders (the photo's
   stored GPS — client-sent, or filled from EXIF by the ingest since PR #610). */
(function () {
  'use strict';
  var panel = document.querySelector('[data-pd-map-panel]');
  var mapEl = document.getElementById('pd-map');
  if (!panel || !mapEl) return;
  var started = false;
  function token(name, fallback) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback; }
  function start() {
    if (started) return; started = true;
    var data = {};
    try { data = JSON.parse(document.getElementById('photo-map-data').textContent || '{}'); } catch (e) { /* no data */ }
    if (!Number.isFinite(data.lat) || !Number.isFinite(data.lng)) return;
    if (!document.querySelector('link[href="/static/vendor/maplibre-gl.css"]')) {
      var css = document.createElement('link'); css.rel = 'stylesheet'; css.href = '/static/vendor/maplibre-gl.css'; document.head.appendChild(css);
    }
    import('/static/vendor/maplibre-gl.mjs').then(function (mod) {
      var map = new mod.Map({
        container: mapEl, center: [data.lng, data.lat], zoom: 18, minZoom: 3, maxZoom: 21, attributionControl: { compact: true },
        style: { version: 8, sources: { kyfromabove: { type: 'raster', tiles: [location.origin + '/field/imagery/{z}/{x}/{y}.jpg'], tileSize: 256, minzoom: 15, maxzoom: 21, attribution: 'Imagery: KyFromAbove' } },
          layers: [{ id: 'bg', type: 'background', paint: { 'background-color': token('--paper', '#f4f5f7') } }, { id: 'kyfromabove', type: 'raster', source: 'kyfromabove' }] },
      });
      map.on('load', function () {
        new mod.Marker({ color: token('--accent', '#0f6b5c') }).setLngLat([data.lng, data.lat])
          .setPopup(new mod.Popup({ closeButton: true }).setText(data.caption || 'Photo'))
          .addTo(map);
      });
    }).catch(function () { started = false; });
  }
  if (panel.open) start();
  panel.addEventListener('toggle', function () { if (panel.open) start(); });
})();
