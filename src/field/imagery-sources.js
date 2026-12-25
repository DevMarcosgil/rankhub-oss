// src/field/imagery-sources.js — which public aerial imagery covers a point (2026-10-30). The measure map, its tile proxy
// (src/routes/measure.js), the page descriptor (src/tools/field-roofr.js) and the PDF credit (src/field/pdf.js) all pick from
// this table so a roof is never drawn on a blank tile without the page saying so.
//   ky  KyFromAbove Phase 3, 3-inch, statewide Kentucky (kyraster.ky.gov exportImage per tile). Footprint = the state's own
//       point-cloud grid (src/field/lidar.js tileFor), not the service's bounding rectangle: that rectangle reaches into
//       Ohio, Indiana and West Virginia, where the server answers a solid black JPEG. Marcos hit that on a Crown City job.
//   oh  Ohio Statewide Imagery Program "most current" (2017–2024, 3-inch to 1-foot, public at no cost per OGRIP), read
//       from the state's cached Web Mercator tile service on maps.ohio.gov (/tile/{z}/{y}/{x}, 0.4 s a tile; the dynamic
//       exportImage took up to 50 s). The cache stops at z20 over Crown City (z21 → 404), so maxZ 20 and MapLibre overzooms.
//       Routed by the state's bounding box; the server decides inside it.
// Anywhere else: null (the proxy answers 502 and the page shows "Imagery unavailable"). Google tiles never appear here.
import { tileFor } from './lidar.js';

export const SOURCES = Object.freeze({
  ky: Object.freeze({
    key: 'ky', id: 'kyraster:Ky_KYAPED_Phase3_3IN_WGS84WM',
    exportImage: 'https://kyraster.ky.gov/arcgis/rest/services/ImageServices/Ky_KYAPED_Phase3_3IN_WGS84WM/ImageServer/exportImage',
    tile: null, maxZ: 21, // z21 ≈ 7.5 cm/px, the native 3-inch resolution
    attribution: 'Imagery: KyFromAbove', label: 'KyFromAbove Phase 3 3-inch (kyraster.ky.gov)', vintage: 'Phase 3 (2022–2024)',
    sharpen: true, // exportImage at quality 90 with the server's sharpening kernel (src/routes/measure.js exportUrl, 2026-10-31)
    cacheDir: 'ky2', lidar: true, // ky2: the sharpened tiles; the soft ones under imagery/z/x/y.jpg age out of the LRU cache
  }),
  oh: Object.freeze({
    key: 'oh', id: 'ohio:osip_most_current',
    exportImage: 'https://maps.ohio.gov/image/rest/services/osip_most_current/ImageServer/exportImage',
    tile: 'https://maps.ohio.gov/image/rest/services/osip_most_current_cache/MapServer/tile', maxZ: 20,
    attribution: 'Imagery: Ohio OSIP (OGRIP)', label: 'Ohio OSIP most current, cached tiles (maps.ohio.gov)', vintage: 'most current (2017–2024)',
    cacheDir: 'oh', lidar: false,
  }),
});

// Ohio's extent in WGS84 (west, south, east, north), generous to the lake; Kentucky is tested first by its real footprint.
export const OHIO_BBOX = Object.freeze([-84.82, 38.40, -80.52, 42.00]);

export function sourceFor(lng, lat) {
  const x = Number(lng), y = Number(lat);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (tileFor(x, y)) return SOURCES.ky;
  if (x >= OHIO_BBOX[0] && x <= OHIO_BBOX[2] && y >= OHIO_BBOX[1] && y <= OHIO_BBOX[3]) return SOURCES.oh;
  return null;
}

// The upstream request for one tile: a cached tile service when the source has one (ArcGIS order z/y/x), else exportImage
// over the tile's EPSG:3857 bbox. `exportUrl` is the proxy's own bbox → URL helper.
export function upstreamUrl(source, t, bbox, exportUrl) {
  return source.tile ? `${source.tile}/${t.z}/${t.y}/${t.x}` : exportUrl(bbox, source);
}

export const NO_SOURCE_ATTRIBUTION = 'No aerial imagery for this location (Kentucky and Ohio only)';
