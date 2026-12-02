import assert from 'node:assert/strict';
import test from 'node:test';

import { call, session, env } from './harness.js';

const send = (who, path, body) => call(`/group/${path}`, {
  method: 'POST', headers: { 'x-session': who }, body: JSON.stringify(body),
});
const read = async (who, path, member) => (await call(
  `/group/${path}?group=group-123456&member=${member}`,
  { headers: { 'x-session': who } })).json();

test('invite, deliver, delete; strangers stay out', async () => {
  const a = await session('1', 'in_alice001');
  const b = await session('2', 'in_bob00001');
  const c = await session('3', 'in_carol001');
  const g = { group: 'group-123456' };
  const ma = { ...g, member: 'malice01' };
  const mb = { ...g, member: 'mbob0001' };

  assert.equal((await send('junk', 'create', { ...ma, join: 't' })).status, 401);
  assert.equal((await send(a, 'create', { ...ma, join: 't' })).status, 200);
  assert.equal((await send(b, 'join', { ...mb, join: 'wrong' })).status, 403);
  assert.equal((await send(b, 'inspect', { ...mb, join: 'wrong' })).status, 403);
  assert.equal((await send(b, 'inspect', { ...mb, join: 't' })).status, 200);
  assert.equal(env.count('members'), 1);
  assert.equal((await send(b, 'join', { ...mb, join: 't' })).status, 200);
  assert.equal((await send(c, 'join', { ...mb, join: 't' })).status, 409);
  assert.equal((await send(c, 'inspect', { ...mb, join: 't' })).status, 409);
  assert.equal((await send(c, 'join', { ...g, member: 'mcarol01', join: 't' })).status, 409);
  assert.equal((await send(b, 'done', mb)).status, 200);
  // knowing a member's ID is not enough to act as them
  assert.equal((await send(c, 'ack', { ...mb, id: 'x' })).status, 403);

  const id = 'malice01.0:1';
  assert.equal((await send(a, 'upload', { ...ma, id, sealed: 'LOCKED' })).status, 200);
  assert.deepEqual(await read(a, 'fetch', 'malice01'), []);
  assert.deepEqual(await read(b, 'fetch', 'mbob0001'), ['LOCKED']);
  assert.deepEqual(await read(b, 'highest', 'mbob0001'), { 'malice01.0': 1 });
  await send(b, 'ack', { ...mb, id });
  assert.deepEqual(await read(b, 'fetch', 'mbob0001'), []);
  assert.equal(env.count('notes'), 0);

  // an invitation lasts a day
  env.expireInvites();
  const mc = { ...g, member: 'mcarol01' };
  assert.equal((await send(c, 'join', { ...mc, join: 't' })).status, 410);
  assert.equal((await send(c, 'inspect', { ...mc, join: 't' })).status, 410);
  assert.equal((await send(a, 'invite', { ...ma, join: 't' })).status, 200);
  assert.equal((await send(c, 'join', { ...mc, join: 't' })).status, 409);
});

test('a good sign-in can be renewed, a bad one cannot', async () => {
  const header = await session('9', 'in_renew0001');
  const value = JSON.parse(Buffer.from(header, 'base64').toString());
  const renew = (s) => call('/renew', { method: 'POST', body: JSON.stringify({ session: s }) });
  const ok = await renew(value);
  assert.equal(ok.status, 200);
  assert.ok((await ok.json()).session.payload);
  assert.equal((await renew({ ...value, signature: 'AAAA' })).status, 401);
});

test('home recovery lists only the signed-in account opaque memberships', async () => {
  const alice = await session('10', 'in_alice00010');
  const bob = await session('11', 'in_bob0000011');
  const create = async (who, group, member) => send(who, 'create', {
    group, member, join: 'key-proof',
  });
  assert.equal((await create(alice, 'home-alice-01', 'malice01')).status, 200);
  assert.equal((await create(alice, 'home-alice-02', 'malice02')).status, 409);
  assert.equal((await create(bob, 'home-bob--001', 'mbob0001')).status, 200);

  const mine = (who) => call('/group/mine', { headers: { 'x-session': who } });
  assert.equal((await mine('invalid')).status, 401);
  const response = await mine(alice);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    homes: [
      { groupId: 'home-alice-01', memberId: 'malice01' },
    ],
  });
  assert.equal((await mine(bob)).status, 200);
  assert.deepEqual(await (await mine(bob)).json(), {
    homes: [{ groupId: 'home-bob--001', memberId: 'mbob0001' }],
  });
  assert.equal((await call('/group/mine', { method: 'POST', headers: { 'x-session': alice } })).status, 405);
});

test('leaving preserves shared entries and allows a new home without admitting a third person to the old home', async () => {
  const owner = await session('71', 'in_multiowner071');
  const partner = await session('72', 'in_multipartner72');
  const first = { group: 'home-multi-001', member: 'mowner071' };
  const second = { group: 'home-multi-002', member: 'mowner072' };
  const other = { group: first.group, member: 'mpartner72' };
  assert.equal((await send(owner, 'create', { ...first, join: 'proof-1' })).status, 200);
  assert.equal((await send(partner, 'join', { ...other, join: 'proof-1' })).status, 200);
  const mine = async (who) => (await (await call('/group/mine', { headers: { 'x-session': who } })).json()).homes;
  assert.equal((await mine(owner)).length, 1);
  const note = { ...first, id: 'mowner071.0:1', sealed: 'OLDER_SHARED_ENTRY' };
  assert.equal((await send(owner, 'upload', note)).status, 200);
  assert.equal((await send(owner, 'leave', first)).status, 200);
  assert.deepEqual(await mine(owner), []);
  const solo = await (await call(`/group/members?group=${first.group}&member=${other.member}`, { headers: { 'x-session': partner } })).json();
  assert.deepEqual(solo.members, [other.member]);
  assert.equal(solo.hadPair, true);
  assert.equal(solo.soloMonth, new Date().toISOString().slice(0, 7));
  assert.equal(solo.periods.length, 1);
  assert.ok(solo.periods[0].endedAt);
  assert.equal((await call(`/group/members?group=${first.group}&member=${first.member}`, { headers: { 'x-session': owner } })).status, 403);
  assert.deepEqual(await (await call(`/group/fetch?group=${first.group}&member=${other.member}`, { headers: { 'x-session': partner } })).json(), ['OLDER_SHARED_ENTRY']);
  assert.equal((await send(partner, 'ack', { ...other, id: note.id })).status, 200);
  assert.equal((await send(partner, 'upload', { ...other, id: 'mpartner72.0:1', sealed: 'NEW_SHARED_ENTRY' })).status, 200);
  assert.equal((await send(owner, 'create', { ...second, join: 'proof-2' })).status, 200);
  const pending = await (await call(`/group/members?group=${second.group}&member=${second.member}`, { headers: { 'x-session': owner } })).json();
  assert.deepEqual(pending.members, [second.member]);
  assert.equal(pending.hadPair, false);
  assert.deepEqual(pending.periods, []);
});

test('the same person reclaims their reserved slot after leaving', async () => {
  const owner = await session('31', 'in_owner000031');
  const group = 'home-restore-001';
  const join = 'restore-key-proof';
  assert.equal((await send(owner, 'create', { group, member: 'mowner01', join })).status, 200);
  const restoredAccount = await session('32', 'in_restore0001');
  const restoredMember = 'mrestore1';
  assert.equal((await send(restoredAccount, 'join', { group, member: restoredMember, join })).status, 200);
  assert.equal((await send(restoredAccount, 'leave', { group, member: restoredMember })).status, 200);
  assert.equal((await send(owner, 'upload', { group, member: 'mowner01', id: 'mowner01.0:1', sealed: 'WHILE_AWAY' })).status, 200);
  const newAccount = await session('99', 'in_newmember099');
  assert.equal((await send(newAccount, 'inspect', { group, member: 'mnewmember', join })).status, 409);
  assert.equal((await send(restoredAccount, 'inspect', { group, member: 'mnewid001', join })).status, 200);
  const rejoin = await send(restoredAccount, 'join', { group, member: 'mnewid001', join });
  assert.equal(rejoin.status, 200);
  assert.equal((await rejoin.json()).member, restoredMember);
  assert.deepEqual(await (await call(`/group/fetch?group=${group}&member=${restoredMember}`, { headers: { 'x-session': restoredAccount } })).json(), ['WHILE_AWAY']);
  const membership = await (await call(`/group/members?group=${group}&member=${restoredMember}`, { headers: { 'x-session': restoredAccount } })).json();
  assert.equal(membership.periods.length, 2);
  assert.ok(membership.periods[0].endedAt);
  assert.equal(membership.periods[1].endedAt, null);
  const homes = await (await call('/group/mine', { headers: { 'x-session': restoredAccount } })).json();
  assert.deepEqual(homes.homes, [{ groupId: group, memberId: restoredMember }]);
});

test('concurrent requests cannot link one account to two homes or admit a third member', async () => {
  const owner = await session('181', 'in_owner000181');
  const partner = await session('182', 'in_partner00182');
  const third = await session('183', 'in_third000183');
  const [first, second] = await Promise.all([
    send(owner, 'create', { group:'home-race-001', member:'mowner181', join:'proof-a' }),
    send(owner, 'create', { group:'home-race-002', member:'mowner182', join:'proof-b' }),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  const chosen = first.status === 200 ? { group:'home-race-001', join:'proof-a' } : { group:'home-race-002', join:'proof-b' };
  const [joinOne, joinTwo] = await Promise.all([
    send(partner, 'join', { ...chosen, member:'mpartner182' }),
    send(third, 'join', { ...chosen, member:'mthird183' }),
  ]);
  assert.deepEqual([joinOne.status, joinTwo.status].sort(), [200, 409]);
});

test('a departed person can reclaim a migrated slot but a new account cannot take it', async () => {
  const owner = await session('191', 'in_owner00191');
  const former = await session('192', 'in_former0192');
  const newcomer = await session('193', 'in_newcomer193');
  const home = { group: 'home-legacy-001', join: 'legacy-proof' };
  assert.equal((await send(owner, 'create', { ...home, member: 'mowner191' })).status, 200);
  assert.equal((await send(former, 'join', { ...home, member: 'mformer192' })).status, 200);
  assert.equal((await send(former, 'leave', { ...home, member: 'mformer192' })).status, 200);
  await env.DB.prepare('UPDATE group_slots SET account_id=? WHERE group_id=? AND member_id=?')
    .bind('legacy:mformer192', home.group, 'mformer192').run();
  assert.equal((await send(newcomer, 'join', { ...home, member: 'mnewcomer193' })).status, 409);
  assert.equal((await send(former, 'inspect', { ...home, member: 'mformer192' })).status, 200);
  assert.equal((await send(former, 'join', { ...home, member: 'mformer192' })).status, 200);
  assert.equal((await env.DB.prepare('SELECT account_id FROM group_slots WHERE group_id=? AND member_id=?').bind(home.group, 'mformer192').first()).account_id, '192');
});

test('lifecycle matrix keeps old notes in their home through leave, rejoin, and replacement', async () => {
  const a = await session('301', 'in_matrix301');
  const b = await session('302', 'in_matrix302');
  const c = await session('303', 'in_matrix303');
  const old = { group:'matrix-old-home', join:'old-proof' };
  const fresh = { group:'matrix-new-home', join:'new-proof' };
  const ma = 'm_matrixa301', mb = 'm_matrixb302', mc = 'm_matrixc303';
  const members = async (who, group, member) => (await call(`/group/members?group=${group}&member=${member}`, { headers:{'x-session':who} })).json();
  const fetchNotes = async (who, group, member) => (await call(`/group/fetch?group=${group}&member=${member}`, { headers:{'x-session':who} })).json();
  assert.equal((await send(a,'create',{...old,member:ma})).status,200);
  assert.deepEqual((await members(a,old.group,ma)).periods,[]);
  assert.equal((await send(b,'join',{...old,member:mb})).status,200);
  assert.equal((await members(a,old.group,ma)).periods.length,1);
  assert.equal((await send(a,'upload',{...old,member:ma,id:`${ma}.0:1`,sealed:'OLD_ENTRY'})).status,200);
  assert.equal((await send(b,'leave',{...old,member:mb})).status,200);
  const solo = await members(a,old.group,ma);
  assert.equal(solo.members.length,1);
  assert.ok(solo.periods[0].endedAt);
  assert.equal((await send(c,'join',{...old,member:mc})).status,409);
  assert.equal((await send(a,'upload',{...old,member:ma,id:`${ma}.0:2`,sealed:'WHILE_AWAY'})).status,200);
  const back = await send(b,'join',{...old,member:'m_newdevice302'});
  assert.equal(back.status,200);
  assert.equal((await back.json()).member,mb);
  assert.deepEqual(await fetchNotes(b,old.group,mb),['OLD_ENTRY','WHILE_AWAY']);
  assert.equal((await members(a,old.group,ma)).periods.length,2);
  assert.equal((await send(b,'ack',{...old,member:mb,id:`${ma}.0:1`})).status,200);
  assert.equal((await send(b,'ack',{...old,member:mb,id:`${ma}.0:2`})).status,200);
  assert.equal((await send(a,'leave',{...old,member:ma})).status,200);
  assert.equal((await send(a,'create',{...fresh,member:'m_matrixa304'})).status,200);
  assert.equal((await send(c,'join',{...fresh,member:mc})).status,200);
  assert.deepEqual(await fetchNotes(c,fresh.group,mc),[]);
  assert.equal((await send(a,'upload',{...fresh,member:'m_matrixa304',id:'m_matrixa304.0:1',sealed:'NEW_ENTRY'})).status,200);
  assert.deepEqual(await fetchNotes(c,fresh.group,mc),['NEW_ENTRY']);
  assert.equal((await send(a,'join',{...old,member:ma})).status,409);
  assert.equal((await send(c,'join',{...old,member:mc})).status,409);
  assert.deepEqual((await members(b,old.group,mb)).members,[mb]);
});
