import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ejs from 'ejs';
import { ES, ES_BODIES } from '../src/i18n-es.js';

test('localized job slider retains project-specific photos, captions and accessible controls',()=>{
  const template=readFileSync(new URL('../views/ros/page-job.ejs',import.meta.url),'utf8');
  const view=template.slice(template.indexOf('<% if (photos && photos.length)'),template.indexOf('<% if ((jobView.proposals'));
  const photos=[{thumb_url:'/image/2?size=sm'},{thumb_url:'/image/3?project=6',label:'Roof <trim>'}];
  const render=photos=>ejs.render(view,{tr:key=>ES_BODIES[key]||ES[key]||key,photos,projectId:6});
  const page=render(photos);
  assert.match(page,/aria-label="Foto anterior"/);
  assert.match(page,/aria-label="Foto siguiente"/);
  assert.match(page,/alt="Foto del trabajo"/);
  assert.match(page,/size=sm&amp;project=6/);
  assert.doesNotMatch(page,/project=6&amp;project|<trim>/);
  assert.match(page,/Roof &lt;trim&gt;/);
  assert.doesNotMatch(render(photos.slice(0,1)),/ros-photo-next/);
  assert.equal(render([]).trim(),'');
});
