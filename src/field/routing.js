// Route planning for Field calendar visits. This is a free, local estimate: Haversine distances between
// geocoded jobs, with a nearest-neighbour seed and 2-opt improvement. It does not model roads or traffic.
const EARTH_METERS = 6_371_000;
const validCoord = (lat, lng) => lat !== null && lat !== undefined && lat !== '' && lng !== null && lng !== undefined && lng !== ''
  && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))
  && Number(lat) >= -90 && Number(lat) <= 90 && Number(lng) >= -180 && Number(lng) <= 180;

export function haversineMeters(a, b) {
  const rad = n => Number(n) * Math.PI / 180;
  const dLat = rad(b.lat - a.lat); const dLng = rad(b.lng - a.lng);
  const lat1 = rad(a.lat); const lat2 = rad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

const pathMeters = points => points.slice(1).reduce((sum, p, i) => sum + haversineMeters(points[i], p), 0);
const pointOf = s => ({ lat: Number(s.lat), lng: Number(s.lng) });
const locationText = s => String(s.address || `${Number(s.lat)},${Number(s.lng)}`).trim();

function bestOrder(stops) {
  if (stops.length < 3) return [...stops];
  const center = stops.reduce((c, s) => ({ lat: c.lat + Number(s.lat) / stops.length, lng: c.lng + Number(s.lng) / stops.length }), { lat: 0, lng: 0 });
  const seed = [...stops].sort((a, b) => haversineMeters(center, pointOf(a)) - haversineMeters(center, pointOf(b)) || String(a.job_id).localeCompare(String(b.job_id)));
  const route = [seed.shift()];
  while (seed.length) {
    const last = route.at(-1);
    seed.sort((a, b) => haversineMeters(pointOf(last), pointOf(a)) - haversineMeters(pointOf(last), pointOf(b)) || String(a.job_id).localeCompare(String(b.job_id)));
    route.push(seed.shift());
  }
  // Improve an open route without adding a depot assumption.
  let changed = true; let passes = 0;
  while (changed && passes++ < 20) {
    changed = false;
    for (let i = 1; i < route.length - 1; i++) for (let k = i + 1; k < route.length; k++) {
      const before = haversineMeters(pointOf(route[i - 1]), pointOf(route[i]))
        + (k + 1 < route.length ? haversineMeters(pointOf(route[k]), pointOf(route[k + 1])) : 0);
      const after = haversineMeters(pointOf(route[i - 1]), pointOf(route[k]))
        + (k + 1 < route.length ? haversineMeters(pointOf(route[i]), pointOf(route[k + 1])) : 0);
      if (after + 0.01 < before) {
        route.splice(i, k - i + 1, ...route.slice(i, k + 1).reverse()); changed = true;
      }
    }
  }
  return route;
}

export function optimizeRoute(events = []) {
  const fixed = []; const unique = new Map(); const unroutable = []; const byJob = new Map();
  for (const event of events) {
    if (!event?.job_id) continue;
    const id = String(event.job_id);
    byJob.set(id, [...(byJob.get(id) || []), event]);
  }
  for (const [id, eventsForJob] of byJob) {
    // If any job visit has a fixed time, keep it out of the anytime route. Otherwise use the first geocoded event.
    const timed = eventsForJob.filter(event => event.time).sort((a, b) => String(a.time).localeCompare(String(b.time)));
    const event = timed[0] || eventsForJob.find(x => validCoord(x.lat, x.lng)) || eventsForJob[0];
    const stop = { ...event, job_id: Number(event.job_id) || event.job_id };
    if (timed.length) { fixed.push(...timed); continue; }
    if (!validCoord(event.lat, event.lng)) { unroutable.push({ ...stop, reason: event.address ? 'Needs map coordinates' : 'Needs an address and map coordinates' }); continue; }
    unique.set(id, { ...stop, lat: Number(event.lat), lng: Number(event.lng) });
  }
  const stops = bestOrder([...unique.values()]);
  const original = [...unique.values()];
  const distanceMeters = pathMeters(stops.map(pointOf));
  const originalDistanceMeters = pathMeters(original.map(pointOf));
  let directionsUrl = null;
  if (stops.length) {
    const last = locationText(stops.at(-1));
    const params = new URLSearchParams({ api: '1', destination: last });
    if (stops.length > 1) params.set('origin', locationText(stops[0]));
    if (stops.length > 2) params.set('waypoints', stops.slice(1, -1).map(locationText).join('|'));
    directionsUrl = `https://www.google.com/maps/dir/?${params.toString()}`;
  }
  return { stops, fixed: fixed.sort((a, b) => String(a.time).localeCompare(String(b.time))), unroutable,
    distanceMeters: Math.round(distanceMeters), originalDistanceMeters: Math.round(originalDistanceMeters), directionsUrl,
    estimateNote: 'Straight-line distance between stops; road distance, traffic and the trip from your shop are not included.' };
}
