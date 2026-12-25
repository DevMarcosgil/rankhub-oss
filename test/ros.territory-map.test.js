import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

const code = fs.readFileSync(new URL('../public/territory-map.js',import.meta.url),'utf8');
// Inspect the browser script's projection helpers without exposing any
// test-only globals on the actual page. No WebGL or external tiles needed.
const context = {window:{}};
vm.runInNewContext(code.replace('window.RankHubMap =', 'window.geometry={project,unproject,ring,frame,visibleTiles,valid,groups};window.RankHubMap ='),context);
const {project,unproject,ring,frame,visibleTiles,valid,groups} = context.window.geometry;
const near = (a,b,epsilon=0.000001) => assert.ok(Math.abs(a-b)<epsilon,a+' vs '+b);

test('real Mercator points and inverse map clicks agree across hemispheres and at zero',()=>{
  for (const point of [{lat:0,lon:0},{lat:40.72,lon:-73.98},{lat:-37.8,lon:144.9},{lat:79,lon:100}]) {
    const inverse=unproject(project(point));
    near(point.lat,inverse.lat);
    near(point.lon,inverse.lon);
  }
  assert.equal(valid({lat:null,lon:1}),false);
  assert.equal(valid({lat:91,lon:0}),false);
  assert.equal(valid({lat:0,lon:181}),false);
});

test('outlines are kilometre distances and fit includes the full radius',()=>{
  const center={lat:47,lon:-123,radiusKm:5};
  const polygon=ring(center);
  assert.ok(polygon.length>=32);
  const view=frame([center],[],400,430);
  for(const point of polygon) {
    const rad=Math.PI/180;
    const a=Math.sin((point.lat-center.lat)*rad/2)**2+Math.cos(point.lat*rad)*Math.cos(center.lat*rad)*Math.sin((point.lon-center.lon)*rad/2)**2;
    near(12742*Math.asin(Math.sqrt(a)),5,.01);
    const origin=project(view);
    const p=project(point);
    assert.ok(Math.abs(p.x-origin.x)*512*2**view.zoom<190);
    assert.ok(Math.abs(p.y-origin.y)*512*2**view.zoom<200);
  }
});

test('fit spans the short arc at the date line and handles a single measured point',()=>{
  const view=frame([], [{lat:5,lon:179.9},{lat:5,lon:-179.9}],460,360);
  assert.ok(Math.abs(view.lon)>179);
  assert.ok(view.zoom>8);
  assert.equal(frame([],[],460,360),null);
  assert.ok(Number.isFinite(frame([],[{lat:0,lon:0}],390,300).zoom));
});

test('only requested visible raster tiles intersect the viewport, including at the date line',()=>{
  const tiles=visibleTiles({lat:38,lon:179.99,zoom:11.25},420,400);
  assert.ok(tiles.length>=4 && tiles.length<=12);
  for(const tile of tiles) {
    assert.ok(tile.left<420 && tile.top<400 && tile.left+tile.size>0 && tile.top+tile.size>0);
    assert.ok(tile.x>=0 && tile.y>=0 && tile.x<2**tile.z && tile.y<2**tile.z);
  }
});

test('point grouping preserves every evidence row and separates distant observations',()=>{
  const rows=[{x:5,y:12},{x:7,y:15},{x:110,y:120}];
  const clusters=groups(rows);
  assert.equal(clusters.length,2);
  assert.equal(clusters[0].items.length,2);
  assert.equal(clusters[1].items[0],rows[2]);
});

test('classic browser entry point uses local MapLibre and origin-only raster referrers',()=>{
  assert.equal(typeof context.window.RankHubMap,'function');
  assert.match(code,/import\(['"]\/static\/vendor\/maplibre-gl\.mjs['"]\)/);
  assert.match(code,/strict-origin-when-cross-origin/);
  assert.doesNotMatch(code,/\.innerHTML|window\.open|localStorage|navigator\.geolocation/);
});
