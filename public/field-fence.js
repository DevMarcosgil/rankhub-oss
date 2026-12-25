import { Map as FenceMap, Marker } from './vendor/maplibre-gl.mjs';
import { edgeLengthFt } from './field-geometry.js';

const data = JSON.parse(document.getElementById('fence-data').textContent);
const el = key => document.getElementById('fence-' + key);
const status = message => { el('status').textContent = message; };
const runs = data.runs;
let drawing = -1;
let saved = JSON.stringify(runs);
let saving = false;
let stale = false;
const undo = [];
const markers = [];
const ft = run => run.slice(1).reduce((sum, point, i) => sum + edgeLengthFt(run[i], point), 0);
const geojson = () => ({ type: 'FeatureCollection', features: runs.filter(run => run.length >= 2).map(run => ({
  type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: run },
})) });
const source = data.imagery.id ? { tiles: [location.origin + data.imagery.tiles], attribution: data.imagery.attribution, minzoom: data.imagery.min_z, maxzoom: data.imagery.max_z }
  : { tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], attribution: '© OpenStreetMap contributors', maxzoom: 19 };
const map = new FenceMap({
  container: 'fence-map', center: [data.center.lng, data.center.lat], zoom: Math.min(20, data.center.zoom), maxZoom: 22,
  style: { version: 8, sources: { base: { type: 'raster', tileSize: 256, ...source }, fences: { type: 'geojson', data: geojson() } },
    layers: [{ id: 'base', type: 'raster', source: 'base' }, { id: 'fences', type: 'line', source: 'fences', paint: { 'line-color': '#f7ca4f', 'line-width': 4 } }] },
});
map.on('error', ev => { if (ev.sourceId === 'base') el('imagery-status').hidden = false; });
const points = runs.flat();
if (points.length > 1) {
  const lngs = points.map(p => p[0]), lats = points.map(p => p[1]);
  map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]], { padding: 45, maxZoom: 21, duration: 0 });
}
function remember() {
  undo.push(JSON.stringify({ runs, drawing }));
  if (undo.length > 30) undo.shift();
}
function controls() {
  if (!data.canEdit) return;
  el('save').disabled = saving || stale || runs.some(run => run.length < 2) || JSON.stringify(runs) === saved;
  el('undo').disabled = saving || !undo.length;
}
function redraw() {
  map.getSource('fences')?.setData(geojson());
  markers.splice(0).forEach(m => m.remove());
  runs.forEach((run, r) => run.forEach((point, i) => {
    const marker = new Marker({ color: '#1b5361', scale: 0.65, draggable: data.canEdit && !saving }).setLngLat(point).addTo(map);
    marker.getElement().setAttribute('aria-label', 'Run ' + (r + 1) + ', point ' + (i + 1));
    marker.getElement().addEventListener('click', ev => ev.stopPropagation());
    marker.on('dragstart', remember);
    marker.on('dragend', () => {
      const here = marker.getLngLat();
      run[i] = [here.lng, here.lat];
      redraw();
    });
    markers.push(marker);
  }));
  const list = el('runs');
  list.replaceChildren();
  runs.forEach((run, index) => {
    const li = document.createElement('li');
    li.textContent = 'Run ' + (index + 1) + ': ' + ft(run).toFixed(2) + ' ft ';
    if (data.canEdit) {
      const remove = document.createElement('button');
      remove.type = 'button'; remove.className = 'btn-ghost'; remove.textContent = 'Remove run'; remove.disabled = saving;
      remove.addEventListener('click', () => { remember(); runs.splice(index, 1); drawing = -1; redraw(); });
      li.append(remove);
    }
    list.append(li);
  });
  el('total').textContent = runs.reduce((n, run) => n + ft(run), 0).toFixed(2) + ' linear ft';
  controls();
}
redraw();
// Map tiles may finish loading while a finger is moving a marker. Only refresh the line source here.
map.on('load', () => map.getSource('fences')?.setData(geojson()));
if (data.canEdit) {
  function add(point) {
    if (saving) return;
    if (runs.flat().length >= 500 || (drawing < 0 && runs.length >= 50)) return status('The drawing limit is 50 runs and 500 points.');
    const run = runs[drawing];
    if (run?.length && edgeLengthFt(run[run.length - 1], point) < 0.01) return;
    remember();
    if (drawing < 0) { drawing = runs.length; runs.push([]); }
    runs[drawing].push(point);
    status('Editing run ' + (drawing + 1) + '.');
    redraw();
  }
  map.on('click', ev => add([ev.lngLat.lng, ev.lngLat.lat]));
  el('add').addEventListener('click', () => { const c = map.getCenter(); add([c.lng, c.lat]); });
  el('new').addEventListener('click', () => {
    if (saving) return;
    if (runs[drawing]?.length === 1) return status('Add a second point or undo the first.');
    drawing = -1; status('Tap the first point of the next run.');
  });
  el('undo').addEventListener('click', () => {
    if (!undo.length || saving) return;
    const old = JSON.parse(undo.pop());
    runs.splice(0, runs.length, ...old.runs); drawing = old.drawing; redraw();
  });
  el('save').addEventListener('click', async () => {
    if (saving || el('save').disabled) return;
    saving = true; redraw();
    const encoded = JSON.stringify(runs);
    try {
      const body = new URLSearchParams({ project: data.project, mode: 'fence', action: 'save-fence', job_id: data.job, revision: data.revision, runs: encoded });
      const reply = await fetch('/field/measure?format=json', { method: 'POST', headers: { 'X-CSRF-Token': document.querySelector('meta[name="csrf-token"]')?.content || '' }, body });
      const vm = await reply.json();
      if (!reply.ok || !vm.result) { stale = reply.status === 409; throw new Error(vm.error || vm.message || 'Could not save this fence.'); }
      data.revision = vm.result.revision; saved = encoded; drawing = -1;
      el('pdf').hidden = !runs.length;
      status('Fence drawing saved.');
    } catch (err) { status(err.message || 'Save failed. Your drawing is still here.'); }
    finally { saving = false; redraw(); }
  });
}
