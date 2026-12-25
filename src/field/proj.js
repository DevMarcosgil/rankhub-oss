// src/field/proj.js — forward Lambert Conformal Conic (2SP) from WGS84/NAD83 lng,lat to NAD83 / Kentucky Single Zone (ftUS),
// EPSG:3089 — the CRS of the KyFromAbove COPC point clouds (header WKT of N113E313, read 2026-10-04). Formulas: EPSG Guidance
// Note 7-2 §3.1.1. NAD83 and WGS84 differ by about a metre here (towgs84 = 0 in the registry definition); a roof's point
// spacing is ~0.5 m, so the ring is projected as if the datums were identical — the plane fit does not depend on the ~1 m shift.
// Definition fetched from https://epsg.io/3089.proj4 on 2026-10-04 (verbatim):
export const EPSG_3089_PROJ4 = '+proj=lcc +lat_0=36.3333333333333 +lon_0=-85.75 +lat_1=37.0833333333333 +lat_2=38.6666666666667 +x_0=1500000 +y_0=999999.999898399 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=us-ft +no_defs +type=crs';
// GRS 1980
const A = 6378137, INV_F = 298.257222101, F = 1 / INV_F, E = Math.sqrt(F * (2 - F));
const RAD = Math.PI / 180;
// Latitude of origin 36°20'N, central meridian 85°45'W, standard parallels 37°05'N and 38°40'N.
const LAT0 = (36 + 20 / 60) * RAD, LON0 = -(85 + 45 / 60) * RAD, SP1 = (37 + 5 / 60) * RAD, SP2 = (38 + 40 / 60) * RAD;
// False origin in US survey feet exactly as the registry WKT states it (4,921,250 ftUS = 1,500,000 m; 3,280,833.333 ftUS = 1,000,000 m).
export const FE_FT = 4921250, FN_FT = 3280833.333;
export const US_FT_PER_M = 3937 / 1200;

const m = phi => Math.cos(phi) / Math.sqrt(1 - E * E * Math.sin(phi) ** 2);
const t = phi => Math.tan(Math.PI / 4 - phi / 2) / Math.pow((1 - E * Math.sin(phi)) / (1 + E * Math.sin(phi)), E / 2);
const m1 = m(SP1), m2 = m(SP2), t1 = t(SP1), t2 = t(SP2), t0 = t(LAT0);
const n = (Math.log(m1) - Math.log(m2)) / (Math.log(t1) - Math.log(t2));
const Fc = m1 / (n * Math.pow(t1, n));
const r0 = A * Fc * Math.pow(t0, n);

export function toKySingleZoneFt(lng, lat) {
  const phi = Number(lat) * RAD, lam = Number(lng) * RAD;
  const r = A * Fc * Math.pow(t(phi), n);
  const theta = n * (lam - LON0);
  const eastM = r * Math.sin(theta);
  const northM = r0 - r * Math.cos(theta);
  return [FE_FT + eastM * US_FT_PER_M, FN_FT + northM * US_FT_PER_M];
}
// Inverse: EPSG:3089 east/north (ftUS) → lng/lat (EPSG Guidance Note 7-2 §3.1.1 reverse formulas, iterated for latitude).
// Used by the auto measure to bring facet rings traced in the point cloud's frame back to the lng/lat the editor draws in.
export function fromKySingleZoneFt(east, north) {
  const eastM = (Number(east) - FE_FT) / US_FT_PER_M, northM = (Number(north) - FN_FT) / US_FT_PER_M;
  const rp = Math.sign(n) * Math.sqrt(eastM * eastM + (r0 - northM) ** 2);
  const tp = Math.pow(rp / (A * Fc), 1 / n);
  const thetap = Math.atan2(eastM, r0 - northM);
  let phi = Math.PI / 2 - 2 * Math.atan(tp);
  for (let i = 0; i < 8; i++) phi = Math.PI / 2 - 2 * Math.atan(tp * Math.pow((1 - E * Math.sin(phi)) / (1 + E * Math.sin(phi)), E / 2));
  const lam = thetap / n + LON0;
  return [lam / RAD, phi / RAD];
}
// The only CRS this lane fits planes in. Anything else makes the job mark the facets unverified (reason crs_unsupported).
export function crsOf(wkt) {
  const w = String(wkt || '');
  if (/AUTHORITY\["EPSG",\s*"3089"\]/.test(w) || /Kentucky Single Zone \(ftUS\)/.test(w)) return 'EPSG:3089';
  return null;
}
