CREATE TABLE IF NOT EXISTS group_slots (
  group_id TEXT NOT NULL, account_id TEXT NOT NULL, member_id TEXT NOT NULL,
  PRIMARY KEY (group_id, account_id), UNIQUE (group_id, member_id));
CREATE TABLE IF NOT EXISTS group_state (
  group_id TEXT PRIMARY KEY, had_pair INTEGER NOT NULL DEFAULT 0,
  solo_month TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS group_periods (
  group_id TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
  PRIMARY KEY (group_id, started_at));
CREATE TABLE IF NOT EXISTS account_home (
  account_id TEXT PRIMARY KEY, group_id TEXT NOT NULL);
INSERT OR IGNORE INTO group_slots (group_id, account_id, member_id)
  SELECT group_id, account_id, member_id FROM members;
-- Older homes no longer have a membership row for someone who left. Their
-- note writer still records the opaque member ID. Reserve that slot so a new
-- person cannot inherit access to the old home's shared history.
INSERT OR IGNORE INTO group_slots (group_id, account_id, member_id)
  SELECT DISTINCT h.group_id,
    'legacy:' || substr(h.writer, 1, instr(h.writer, '.') - 1),
    substr(h.writer, 1, instr(h.writer, '.') - 1)
  FROM highest h
  WHERE instr(h.writer, '.') > 1
    AND (SELECT COUNT(DISTINCT substr(w.writer, 1, instr(w.writer, '.') - 1))
         FROM highest w WHERE w.group_id = h.group_id) <= 2;
INSERT OR IGNORE INTO group_state (group_id, had_pair, solo_month)
  SELECT g.id,
    CASE WHEN (SELECT COUNT(*) FROM group_slots s WHERE s.group_id = g.id) >= 2 THEN 1 ELSE 0 END,
    '' FROM groups g;
INSERT OR IGNORE INTO group_periods (group_id, started_at, ended_at)
  SELECT g.id, g.join_until - 86400000,
    CASE WHEN (SELECT COUNT(*) FROM members m WHERE m.group_id = g.id) = 2
      THEN NULL ELSE g.join_until END
  FROM groups g WHERE (SELECT had_pair FROM group_state s WHERE s.group_id = g.id) = 1;
INSERT OR IGNORE INTO account_home (account_id, group_id)
  SELECT account_id, MIN(group_id) FROM members GROUP BY account_id
  HAVING COUNT(DISTINCT group_id) = 1;
