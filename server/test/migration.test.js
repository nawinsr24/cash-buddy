import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

test('older paired homes reserve the departed identity without restoring an active membership', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE groups(id TEXT PRIMARY KEY,join_hash TEXT,join_until INTEGER);
    CREATE TABLE members(group_id TEXT,member_id TEXT,account_id TEXT);
    CREATE TABLE highest(group_id TEXT,writer TEXT,seq INTEGER);
    INSERT INTO groups VALUES('legacy-home','hash',1795900000000);
    INSERT INTO members VALUES('legacy-home','mowner001','owner');
    INSERT INTO highest VALUES('legacy-home','mowner001.0',2);
    INSERT INTO highest VALUES('legacy-home','mformer01.0',3);`);
  db.exec(readFileSync(new URL('../migrations/001_two_person_home.sql', import.meta.url), 'utf8'));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM group_slots WHERE group_id=?').get('legacy-home').n, 2);
  assert.equal(db.prepare('SELECT account_id FROM group_slots WHERE member_id=?').get('mformer01').account_id, 'legacy:mformer01');
  assert.equal(db.prepare('SELECT had_pair FROM group_state WHERE group_id=?').get('legacy-home').had_pair, 1);
  assert.equal(db.prepare('SELECT ended_at FROM group_periods WHERE group_id=?').get('legacy-home').ended_at, 1795900000000);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM account_home WHERE group_id=?').get('legacy-home').n, 1);
});
