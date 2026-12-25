import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import mysql from 'mysql2/promise';

test('migration 457 repeats the nullable BIGINT from 343 without changing existing contacts', async () => {
 const url=process.env.TEST_DATABASE_URL;
 assert.ok(url && /^\/rankhub_test(?:_[a-zA-Z0-9_]+)?$/.test(new URL(url).pathname), 'private test database required');
 const db=await mysql.createConnection(url);
 try {
  // A connection-local table shadows the application table; no application rows are changed.
  await db.query('CREATE TEMPORARY TABLE crm_tasks (id BIGINT PRIMARY KEY, contact_id BIGINT NOT NULL)');
  await db.query('INSERT INTO crm_tasks (id, contact_id) VALUES (1,42)');
  const earlier=await fs.readFile(new URL('../migrations/343_crm_w1_2.sql',import.meta.url),'utf8');
  const prior=earlier.match(/ALTER TABLE crm_tasks MODIFY contact_id BIGINT NULL;/)?.[0];
  assert.ok(prior);
  await db.query(prior);
  const sql=await fs.readFile(new URL('../migrations/457_crm_task_contact_optional.sql',import.meta.url),'utf8');
  await db.query(sql); await db.query(sql);
  const [columns]=await db.query('SHOW COLUMNS FROM crm_tasks');
  const contact=columns.find(c=>c.Field==='contact_id');
  assert.match(contact.Type,/^bigint(?:\(20\))?$/);
  assert.equal(contact.Null,'YES');
  const [rows]=await db.query('SELECT contact_id FROM crm_tasks WHERE id=1');
  assert.equal(Number(rows[0].contact_id),42);
  await db.query('INSERT INTO crm_tasks (id, contact_id) VALUES (2,NULL)');
 } finally {await db.end();}
});
