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
  assert.equal((await send(c, 'join', { ...mc, join: 't' })).status, 200);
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
  assert.equal((await create(alice, 'home-alice-02', 'malice02')).status, 200);
  assert.equal((await create(bob, 'home-bob--001', 'mbob0001')).status, 200);

  const mine = (who) => call('/group/mine', { headers: { 'x-session': who } });
  assert.equal((await mine('invalid')).status, 401);
  const response = await mine(alice);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    homes: [
      { groupId: 'home-alice-01', memberId: 'malice01' },
      { groupId: 'home-alice-02', memberId: 'malice02' },
    ],
  });
  assert.equal((await mine(bob)).status, 200);
  assert.deepEqual(await (await mine(bob)).json(), {
    homes: [{ groupId: 'home-bob--001', memberId: 'mbob0001' }],
  });
  assert.equal((await call('/group/mine', { method: 'POST', headers: { 'x-session': alice } })).status, 405);
});

test('leaving one of multiple homes preserves the remaining members and their older entries', async () => {
  const owner = await session('71', 'in_multiowner071');
  const partner = await session('72', 'in_multipartner72');
  const first = { group: 'home-multi-001', member: 'mowner071' };
  const second = { group: 'home-multi-002', member: 'mowner072' };
  const other = { group: first.group, member: 'mpartner72' };
  assert.equal((await send(owner, 'create', { ...first, join: 'proof-1' })).status, 200);
  assert.equal((await send(owner, 'create', { ...second, join: 'proof-2' })).status, 200);
  assert.equal((await send(partner, 'join', { ...other, join: 'proof-1' })).status, 200);
  const mine = async (who) => (await (await call('/group/mine', { headers: { 'x-session': who } })).json()).homes;
  assert.equal((await mine(owner)).length, 2);
  const note = { ...first, id: 'mowner071.0:1', sealed: 'OLDER_SHARED_ENTRY' };
  assert.equal((await send(owner, 'upload', note)).status, 200);
  assert.equal((await send(owner, 'leave', first)).status, 200);
  assert.deepEqual(await mine(owner), [{ groupId: second.group, memberId: second.member }]);
  assert.deepEqual(await (await call(`/group/members?group=${first.group}&member=${other.member}`, { headers: { 'x-session': partner } })).json(), { members: [other.member] });
  assert.equal((await call(`/group/members?group=${first.group}&member=${first.member}`, { headers: { 'x-session': owner } })).status, 403);
  assert.deepEqual(await (await call(`/group/fetch?group=${first.group}&member=${other.member}`, { headers: { 'x-session': partner } })).json(), ['OLDER_SHARED_ENTRY']);
  assert.equal((await send(partner, 'ack', { ...other, id: note.id })).status, 200);
  assert.equal((await send(partner, 'upload', { ...other, id: 'mpartner72.0:1', sealed: 'NEW_SHARED_ENTRY' })).status, 200);
  assert.deepEqual(await (await call(`/group/members?group=${second.group}&member=${second.member}`, { headers: { 'x-session': owner } })).json(), { members: [second.member] });
});

test('restoring a known member reuses its seat even when the home is full', async () => {
  const owner = await session('31', 'in_owner000031');
  const group = 'home-restore-001';
  const join = 'restore-key-proof';
  assert.equal((await send(owner, 'create', { group, member: 'mowner01', join })).status, 200);
  let restoredAccount;
  let restoredMember;
  for (let i = 1; i <= 5; i++) {
    const account = await session(String(31 + i), `in_restore${String(i).padStart(4, '0')}`);
    const member = `mrestore${i}`;
    assert.equal((await send(account, 'join', { group, member, join })).status, 200);
    if (i === 5) { restoredAccount = account; restoredMember = member; }
  }
  const newAccount = await session('99', 'in_newmember099');
  assert.equal((await send(newAccount, 'inspect', { group, member: 'mnewmember', join })).status, 409);
  assert.equal((await send(restoredAccount, 'inspect', { group, member: restoredMember, join })).status, 200);
  assert.equal((await send(restoredAccount, 'join', { group, member: restoredMember, join })).status, 200);
  const homes = await (await call('/group/mine', { headers: { 'x-session': restoredAccount } })).json();
  assert.deepEqual(homes.homes, [{ groupId: group, memberId: restoredMember }]);
});
