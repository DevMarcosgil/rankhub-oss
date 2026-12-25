// Location codes verified against DataForSEO serp/google/locations on 2026-09-29.
// Never guess a code: 1019628 is Troy, Michigan, not Lexington KY. The Kentucky codes below were re-checked against
// keywords_data/google_ads/locations/us on 2026-10-02 (same codes there: local search volume uses them).
export const LOCATIONS = [
  { code: 2840, name: 'United States', type: 'Country', short: 'US' },
  { code: 21150, name: 'Kentucky, United States', type: 'State', short: 'Kentucky' },
  { code: 1017818, name: 'Lexington, Kentucky, United States', type: 'City', short: 'Lexington KY' },
  { code: 1017874, name: 'Richmond, Kentucky, United States', type: 'City', short: 'Richmond KY' },
  { code: 1017825, name: 'Louisville, Kentucky, United States', type: 'City', short: 'Louisville KY' },
  { code: 9057944, name: 'Fayette County, Kentucky, United States', type: 'County', short: 'Fayette County KY' },
  { code: 9057982, name: 'Madison County, Kentucky, United States', type: 'County', short: 'Madison County KY' },
];

// Named Kentucky towns and counties around Madison / Fayette County and the Gorge (lane S2, 2026-10-17). Every code was
// read from DataForSEO's published locations CSVs (cdn.dataforseo.com/v3/locations/locations_serp_google_2026_09_01.csv,
// and the Bing file of the same date: the codes are identical in both) by exact location_name match; none was typed from
// memory. They resolve names (locationByCode, Position Tracking, the location picker) but are NOT in LOCATIONS, so the
// project location list, the Local Search Volume markets and the starter keyword rules do not change. Any other
// location (ZIPs, neighborhoods, other states) comes from the cached full list: src/data/location-list.js.
export const TOWN_LOCATIONS = [
  { code: 1017698, name: 'Berea,Kentucky,United States', type: 'City', short: 'Berea KY' },
  { code: 1017920, name: 'Winchester,Kentucky,United States', type: 'City', short: 'Winchester KY' },
  { code: 1017852, name: 'Nicholasville,Kentucky,United States', type: 'City', short: 'Nicholasville KY' },
  { code: 1017772, name: 'Georgetown,Kentucky,United States', type: 'City', short: 'Georgetown KY' },
  { code: 1017843, name: 'Mount Sterling,Kentucky,United States', type: 'City', short: 'Mount Sterling KY' },
  { code: 1017905, name: 'Versailles,Kentucky,United States', type: 'City', short: 'Versailles KY' },
  { code: 1017861, name: 'Paris,Kentucky,United States', type: 'City', short: 'Paris KY' },
  { code: 1017739, name: 'Danville,Kentucky,United States', type: 'City', short: 'Danville KY' },
  { code: 1017763, name: 'Frankfort,Kentucky,United States', type: 'City', short: 'Frankfort KY' },
  { code: 1017812, name: 'Lancaster,Kentucky,United States', type: 'City', short: 'Lancaster KY' },
  { code: 1017801, name: 'Irvine,Kentucky,United States', type: 'City', short: 'Irvine KY' },
  { code: 1017893, name: 'Stanford,Kentucky,United States', type: 'City', short: 'Stanford KY' },
  { code: 1017786, name: 'Harrodsburg,Kentucky,United States', type: 'City', short: 'Harrodsburg KY' },
  { code: 1017738, name: 'Cynthiana,Kentucky,United States', type: 'City', short: 'Cynthiana KY' },
  { code: 1017814, name: 'Lawrenceburg,Kentucky,United States', type: 'City', short: 'Lawrenceburg KY' },
  { code: 1017886, name: 'Shelbyville,Kentucky,United States', type: 'City', short: 'Shelbyville KY' },
  { code: 1017890, name: 'Somerset,Kentucky,United States', type: 'City', short: 'Somerset KY' },
  { code: 1017821, name: 'London,Kentucky,United States', type: 'City', short: 'London KY' },
  { code: 1017731, name: 'Corbin,Kentucky,United States', type: 'City', short: 'Corbin KY' },
  { code: 1017718, name: 'Campton,Kentucky,United States', type: 'City', short: 'Campton KY' },
  { code: 1017894, name: 'Stanton,Kentucky,United States', type: 'City', short: 'Stanton KY' },
  { code: 1017691, name: 'Beattyville,Kentucky,United States', type: 'City', short: 'Beattyville KY' },
  { code: 1017844, name: 'Mount Vernon,Kentucky,United States', type: 'City', short: 'Mount Vernon KY' },
  { code: 1017919, name: 'Wilmore,Kentucky,United States', type: 'City', short: 'Wilmore KY' },
  { code: 1017836, name: 'Midway,Kentucky,United States', type: 'City', short: 'Midway KY' },
  { code: 1017832, name: 'Maysville,Kentucky,United States', type: 'City', short: 'Maysville KY' },
  { code: 1017858, name: 'Owingsville,Kentucky,United States', type: 'City', short: 'Owingsville KY' },
  { code: 1017804, name: 'Jackson,Kentucky,United States', type: 'City', short: 'Jackson KY' },
  { code: 1017789, name: 'Hazard,Kentucky,United States', type: 'City', short: 'Hazard KY' },
  { code: 1017864, name: 'Pikeville,Kentucky,United States', type: 'City', short: 'Pikeville KY' },
  { code: 1017702, name: 'Bowling Green,Kentucky,United States', type: 'City', short: 'Bowling Green KY' },
  { code: 1017856, name: 'Owensboro,Kentucky,United States', type: 'City', short: 'Owensboro KY' },
  { code: 1017733, name: 'Covington,Kentucky,United States', type: 'City', short: 'Covington KY' },
  { code: 1017760, name: 'Florence,Kentucky,United States', type: 'City', short: 'Florence KY' },
  { code: 1017748, name: 'Elizabethtown,Kentucky,United States', type: 'City', short: 'Elizabethtown KY' },
  { code: 9057935, name: 'Clark County,Kentucky,United States', type: 'County', short: 'Clark County KY' },
  { code: 9057966, name: 'Jessamine County,Kentucky,United States', type: 'County', short: 'Jessamine County KY' },
  { code: 9058014, name: 'Scott County,Kentucky,United States', type: 'County', short: 'Scott County KY' },
  { code: 9058029, name: 'Woodford County,Kentucky,United States', type: 'County', short: 'Woodford County KY' },
  { code: 9057919, name: 'Bourbon County,Kentucky,United States', type: 'County', short: 'Bourbon County KY' },
  { code: 9057950, name: 'Garrard County,Kentucky,United States', type: 'County', short: 'Garrard County KY' },
  { code: 9057943, name: 'Estill County,Kentucky,United States', type: 'County', short: 'Estill County KY' },
  { code: 9058008, name: 'Powell County,Kentucky,United States', type: 'County', short: 'Powell County KY' },
  { code: 9058028, name: 'Wolfe County,Kentucky,United States', type: 'County', short: 'Wolfe County KY' },
  { code: 9057992, name: 'Menifee County,Kentucky,United States', type: 'County', short: 'Menifee County KY' },
  { code: 9057996, name: 'Montgomery County,Kentucky,United States', type: 'County', short: 'Montgomery County KY' },
  { code: 9058011, name: 'Rockcastle County,Kentucky,United States', type: 'County', short: 'Rockcastle County KY' },
  { code: 9057965, name: 'Jackson County,Kentucky,United States', type: 'County', short: 'Jackson County KY' },
  { code: 9057921, name: 'Boyle County,Kentucky,United States', type: 'County', short: 'Boyle County KY' },
  { code: 9057947, name: 'Franklin County,Kentucky,United States', type: 'County', short: 'Franklin County KY' },
  { code: 9057913, name: 'Anderson County,Kentucky,United States', type: 'County', short: 'Anderson County KY' },
  { code: 9057993, name: 'Mercer County,Kentucky,United States', type: 'County', short: 'Mercer County KY' },
  { code: 9057974, name: 'Lee County,Kentucky,United States', type: 'County', short: 'Lee County KY' },
  { code: 9057978, name: 'Lincoln County,Kentucky,United States', type: 'County', short: 'Lincoln County KY' },
  { code: 9058009, name: 'Pulaski County,Kentucky,United States', type: 'County', short: 'Pulaski County KY' },
  { code: 9057972, name: 'Laurel County,Kentucky,United States', type: 'County', short: 'Laurel County KY' },
  { code: 1017806, name: 'Jefferson County,Kentucky,United States', type: 'County', short: 'Jefferson County KY' },
];

export const DEFAULT_LOCATION = 2840;
export const LANGUAGE = 'en';

export function locationByCode(code) {
  const n = Number(code);
  return LOCATIONS.find((l) => l.code === n) || TOWN_LOCATIONS.find((l) => l.code === n) || null;
}

export function locationName(code) {
  return locationByCode(code)?.short || `location ${code}`;
}

// Lat/lon used for Maps grids (city centres). Source: our own project settings; override per project.
export const CITY_CENTERS = {
  1017818: { lat: 38.0406, lon: -84.5037 },
  1017874: { lat: 37.7479, lon: -84.2947 },
  1017825: { lat: 38.2527, lon: -85.7585 },
};
