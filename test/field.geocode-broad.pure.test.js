// A typed address the geocoder cannot place comes back as the middle of the state or the country (live 2026-11-02: gibberish
// landed in Colorado). That is a miss, not an area to open the measure map on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { geocodeAddress, clearGeocodeCache } from '../src/field/jobs-org.js';

const answer = body => async () => ({ ok: true, status: 200, json: async () => body });
const google = types => answer({ status: 'OK', results: [{ types, geometry: { location: { lat: 37.8, lng: -84.2 }, location_type: 'APPROXIMATE' } }] });

test('Google: a state or country answer is broad; a town or street is not', async () => {
  const keep = process.env.GOOGLE_MAPS_API_KEY;
  process.env.GOOGLE_MAPS_API_KEY = 'fake-key-for-tests';
  try {
    assert.equal((await geocodeAddress('x', { fetcher: google(['administrative_area_level_1', 'political']) })).broad, true);
    assert.equal((await geocodeAddress('x', { fetcher: google(['country', 'political']) })).broad, true);
    assert.equal((await geocodeAddress('x', { fetcher: google(['locality', 'political']) })).broad, undefined);
    assert.equal((await geocodeAddress('x', { fetcher: google(['route']) })).broad, undefined);
  } finally { if (keep === undefined) delete process.env.GOOGLE_MAPS_API_KEY; else process.env.GOOGLE_MAPS_API_KEY = keep; }
});

test('Nominatim: a state-level rank is broad; a town is not', async () => {
  const keep = process.env.GOOGLE_MAPS_API_KEY;
  delete process.env.GOOGLE_MAPS_API_KEY;
  const opts = { now: () => 0, sleep: async () => {} };
  try {
    clearGeocodeCache();
    assert.equal((await geocodeAddress('state', { ...opts, fetcher: answer([{ lat: '37.8', lon: '-84.2', place_rank: 8, type: 'administrative' }]) })).broad, true);
    assert.equal((await geocodeAddress('town', { ...opts, fetcher: answer([{ lat: '37.7', lon: '-84.3', place_rank: 16, type: 'city' }]) })).broad, undefined);
  } finally { clearGeocodeCache(); if (keep !== undefined) process.env.GOOGLE_MAPS_API_KEY = keep; }
});
