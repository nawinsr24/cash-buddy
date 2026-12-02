// The post box. Notes arrive locked with a key only the group's phones hold,
// wait until each other phone has them (at most 90 days) and are deleted.
import { nudge } from './push.js';

const DAY = 86400000;
const KEEP = 90 * DAY;
const INVITE = DAY;
const MAX_MEMBERS = 2;
const MAX_NOTE = 20000; // characters
const ID = /^[A-Za-z0-9_-]{8,64}$/;
const MEMBER = /^m[A-Za-z0-9_-]{6,32}$/;
const NOTE = /^m[A-Za-z0-9_-]{6,32}\.\d{1,6}:\d{1,9}$/;

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
});

/** Return only this signed-in account's opaque memberships for recovery. */
export async function mine(env, account) {
  const { results } = await env.DB.prepare(
    'SELECT group_id AS groupId, member_id AS memberId FROM members ' +
    'WHERE account_id = ? ORDER BY group_id, member_id',
  ).bind(account).all();
  return json({ homes: results });
}

const hex = (buf) => [...new Uint8Array(buf)]
  .map((b) => b.toString(16).padStart(2, '0')).join('');
const sha = async (s) => hex(
  await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));

/** who: the signed-in account, already checked and not blocked. */
export async function groups(request, env, url, who, ctx) {
  const now = Date.now();
  const body = request.method === 'POST'
    ? await request.json().catch(() => ({})) : {};
  const group = body.group ?? url.searchParams.get('group') ?? '';
  let member = body.member ?? url.searchParams.get('member') ?? '';
  if (!ID.test(group) || !MEMBER.test(member)) {
    return json({ error: 'bad request' }, 400);
  }
  const path = url.pathname.slice('/group/'.length);
  const db = env.DB;
  const q = (sql, ...args) => db.prepare(sql).bind(...args);
  let claimedNow = false;
  const claimAccount = async () => {
    const inserted = await q('INSERT OR IGNORE INTO account_home (account_id, group_id) VALUES (?, ?)', who, group).run();
    claimedNow = inserted.meta.changes > 0;
    const claim = await q('SELECT group_id FROM account_home WHERE account_id = ?', who).first();
    return claim?.group_id === group;
  };
  const undoClaim = async () => {
    if (claimedNow) await q('DELETE FROM account_home WHERE account_id = ? AND group_id = ?', who, group).run();
  };
  const notifyLater = async (message) => {
    const task = nudge(env, group, member, now, message);
    if (ctx?.waitUntil) ctx.waitUntil(task);
    else await task; // deterministic local tests and direct invocation
  };

  // The join token is derived from the group key; only its hash is kept.
  if (path === 'create' || path === 'join' || path === 'inspect' || path === 'invite') {
    if (typeof body.join !== 'string') return json({ error: 'bad request' }, 400);
    const hash = await sha(body.join);
    const found = await q('SELECT join_hash, join_until FROM groups WHERE id = ?', group).first();
    if (path === 'create' || path === 'join') {
      const elsewhere = await q('SELECT group_id FROM members WHERE account_id = ? AND group_id <> ? LIMIT 1', who, group).first();
      if (elsewhere) return json({ error: 'already in a home' }, 409);
    }
    if (path === 'create') {
      if (found) return json({ error: 'taken' }, 409);
      if (!await claimAccount()) return json({ error: 'already in a home' }, 409);
      try {
        await q('INSERT INTO groups (id, join_hash, join_until) VALUES (?, ?, ?)',
          group, hash, now + INVITE).run();
        await q('INSERT INTO group_state (group_id) VALUES (?)', group).run();
        await q('INSERT INTO group_slots (group_id, account_id, member_id) VALUES (?, ?, ?)', group, who, member).run();
      } catch (error) { await undoClaim(); throw error; }
    } else {
      if (!found || found.join_hash !== hash) return json({ error: 'no' }, 403);
      if (path === 'join' || path === 'inspect') {
        if (found.join_until < now) return json({ error: 'invite expired' }, 410);
        const ownSlot = await q('SELECT member_id FROM group_slots WHERE group_id = ? AND account_id = ?', group, who).first();
        if (ownSlot) member = ownSlot.member_id;
        else {
          const occupied = await q('SELECT account_id FROM group_slots WHERE group_id = ? AND member_id = ?', group, member).first();
          if (occupied && occupied.account_id !== `legacy:${member}`) return json({ error: 'member belongs to another account' }, 409);
          if (!occupied) {
            const n = await q('SELECT COUNT(*) AS n FROM group_slots WHERE group_id = ?', group).first();
            if (n.n >= MAX_MEMBERS) return json({ error: 'full' }, 409);
          }
        }
        if (path === 'join') {
          if (!await claimAccount()) return json({ error: 'already in a home' }, 409);
          if (!ownSlot) {
            const reclaimed = await q('UPDATE group_slots SET account_id = ? WHERE group_id = ? AND member_id = ? AND account_id = ?', who, group, member, `legacy:${member}`).run();
            if (!reclaimed.meta.changes) {
              const reserved = await q('INSERT OR IGNORE INTO group_slots (group_id, account_id, member_id) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM group_slots WHERE group_id = ?) < ?', group, who, member, group, MAX_MEMBERS).run();
              if (!reserved.meta.changes) { await undoClaim(); return json({ error: 'full' }, 409); }
            }
          }
        }
      }
    }
    if (path === 'inspect') return json({ ok: true, member });
    if (path !== 'invite') {
      await q('INSERT OR REPLACE INTO members (group_id, member_id, account_id) VALUES (?, ?, ?)',
        group, member, who).run();
      if (path === 'join') {
        const active = await q('SELECT COUNT(*) AS n FROM members WHERE group_id = ?', group).first();
        if (active.n === MAX_MEMBERS) {
          await q("UPDATE group_state SET had_pair = 1, solo_month = '' WHERE group_id = ?", group).run();
          await q('INSERT OR IGNORE INTO group_periods (group_id, started_at) SELECT ?, MAX(?, COALESCE((SELECT MAX(started_at) + 1 FROM group_periods WHERE group_id = ?), 0)) WHERE NOT EXISTS (SELECT 1 FROM group_periods WHERE group_id = ? AND ended_at IS NULL)', group, now, group, group).run();
        }
        await q('INSERT OR IGNORE INTO waiting (group_id, note_id, member_id) SELECT group_id, note_id, ? FROM notes WHERE group_id = ? AND expires >= ?', member, group, now).run();
      }
    }
  }

  const mine = await q('SELECT account_id FROM members WHERE group_id = ? AND member_id = ?',
    group, member).first();
  if (mine?.account_id !== who) return json({ error: 'not a member' }, 403);

  switch (path) {
    case 'create':
      return json({ ok: true });
    case 'join':
      await notifyLater('A member joined your shared home.');
      return json({ ok: true, member });
    case 'invite': // opens the invitation for another day
      await q('UPDATE groups SET join_until = ? WHERE id = ?', now + INVITE, group).run();
      return json({ ok: true });
    case 'leave':
      await notifyLater('A member left your shared home.');
      await q('DELETE FROM members WHERE group_id = ? AND member_id = ?', group, member).run();
      await q('DELETE FROM account_home WHERE account_id = ? AND group_id = ?', who, group).run();
      await q('UPDATE group_state SET solo_month = ? WHERE group_id = ? AND had_pair = 1', new Date(now).toISOString().slice(0, 7), group).run();
      await q('UPDATE group_periods SET ended_at = ? WHERE group_id = ? AND ended_at IS NULL', now, group).run();
      await q('DELETE FROM waiting WHERE group_id = ? AND member_id = ?', group, member).run();
      await q('DELETE FROM push WHERE group_id = ? AND member_id = ?', group, member).run();
      return json({ ok: true });
    case 'push': { // this phone's address for nudges
      if (typeof body.token !== 'string' || !body.token || body.token.length > 4096) {
        return json({ error: 'bad request' }, 400);
      }
      await q('INSERT INTO push (group_id, member_id, token) VALUES (?, ?, ?) ' +
        'ON CONFLICT(group_id, member_id) DO UPDATE SET token = excluded.token',
        group, member, body.token).run();
      return json({ ok: true });
    }
    case 'done': // the sender has finished uploading: tell the others now
      await notifyLater();
      return json({ ok: true });
    case 'news': { // the cheap "anything new for me?" check
      const waiting = await q('SELECT COUNT(*) AS n FROM waiting WHERE group_id = ? AND member_id = ?',
        group, member).first();
      const asked = await q('SELECT COUNT(*) AS n FROM requests WHERE group_id = ? AND member_id <> ? ' +
        "AND missing <> '{}'", group, member).first();
      return json({ news: waiting.n > 0 || asked.n > 0 });
    }
    case 'members': {
      const { results } = await q('SELECT member_id AS memberId FROM members WHERE group_id = ? ORDER BY member_id', group).all();
      const state = await q('SELECT had_pair, solo_month FROM group_state WHERE group_id = ?', group).first();
      const periods = await q('SELECT started_at AS startedAt, ended_at AS endedAt FROM group_periods WHERE group_id = ? ORDER BY started_at', group).all();
      return json({ members: results.map(row => row.memberId), hadPair: state?.had_pair === 1, soloMonth: state?.solo_month ?? '', periods: periods.results });
    }
    case 'upload': {
      const { id, sealed } = body;
      if (!NOTE.test(id ?? '') || typeof sealed !== 'string' || sealed.length > MAX_NOTE) {
        return json({ error: 'bad note' }, 400);
      }
      await q('DELETE FROM notes WHERE expires < ?', now).run();
      await q('INSERT INTO notes (group_id, note_id, sealed, expires) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(group_id, note_id) DO UPDATE SET expires = excluded.expires',
        group, id, sealed, now + KEEP).run();
      await q('INSERT OR IGNORE INTO waiting (group_id, note_id, member_id) ' +
        'SELECT group_id, ?, member_id FROM members WHERE group_id = ? AND member_id <> ?',
        id, group, member).run();
      const cut = id.lastIndexOf(':');
      await q('INSERT INTO highest (group_id, writer, seq) VALUES (?, ?, ?) ' +
        'ON CONFLICT(group_id, writer) DO UPDATE SET seq = MAX(seq, excluded.seq)',
        group, id.slice(0, cut), Number(id.slice(cut + 1))).run();
      return json({ ok: true });
    }
    case 'fetch': {
      const { results } = await q(
        'SELECT n.sealed FROM waiting w JOIN notes n ' +
        'ON n.group_id = w.group_id AND n.note_id = w.note_id ' +
        'WHERE w.group_id = ? AND w.member_id = ? AND n.expires >= ? LIMIT 200',
        group, member, now).all();
      return json(results.map((r) => r.sealed));
    }
    case 'ack': {
      await q('DELETE FROM waiting WHERE group_id = ? AND note_id = ? AND member_id = ?',
        group, body.id ?? '', member).run();
      await q('DELETE FROM notes WHERE group_id = ?1 AND note_id = ?2 AND NOT EXISTS ' +
        '(SELECT 1 FROM waiting WHERE group_id = ?1 AND note_id = ?2)',
        group, body.id ?? '').run();
      return json({ ok: true });
    }
    case 'highest': {
      const { results } = await q('SELECT writer, seq FROM highest WHERE group_id = ?', group).all();
      return json(Object.fromEntries(results.map((r) => [r.writer, r.seq])));
    }
    case 'request':
      await q('INSERT OR REPLACE INTO requests (group_id, member_id, missing) VALUES (?, ?, ?)',
        group, member, JSON.stringify(body.missing ?? {}).slice(0, MAX_NOTE)).run();
      return json({ ok: true });
    case 'requests': {
      const { results } = await q(
        'SELECT missing FROM requests WHERE group_id = ? AND member_id <> ?', group, member).all();
      return json(results.map((r) => JSON.parse(r.missing)));
    }
    default:
      return json({ error: 'not found' }, 404);
  }
}
