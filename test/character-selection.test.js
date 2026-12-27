'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {io} = require('socket.io-client');
const {createCampus} = require('../server');
const {bindCharacterSelection} = require('../character-selection');

const first = 'char_nailong', second = 'char_thanos';
const request = characterId => ({type: 'select_character', characterId});
const choose = (client, message) => client.timeout(1500).emitWithAck('select_character', message);
const enter = (client, action, code) => client.timeout(1500).emitWithAck('room:enter', {action, code});

async function setup(t, fixture = false) {
  let time = Date.now();
  const app = createCampus(undefined, {now: () => time});
  const clients = [];
  t.after(async () => {
    clients.forEach(c => c.disconnect());
    await app.close();
  });
  // Only the alternate no-duplicates policy uses this fixture.
  const rules = {allowDuplicates: false, started: false, ready: false};
  if (fixture) app.io.on('connection', socket => {
    socket.removeAllListeners('select_character');
    bindCharacterSelection(app.io, socket, () => rules);
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  async function connect() {
    const c = io('http://127.0.0.1:' + app.server.address().port,
      {forceNew: true, transports: ['websocket'], reconnection: false});
    clients.push(c);
    await once(c, 'connect');
    return c;
  }
  const [a, b, c] = await Promise.all([connect(), connect(), connect()]);
  return {a, b, c, rules, connect, advance: ms => { time += ms; }, app};
}

test('selection is scoped to the current room and survives a late join snapshot', {timeout: 10000}, async t => {
  const {a, b, c, connect} = await setup(t);
  const owner = await enter(a, 'create');
  const peer = await enter(b, 'join', owner.code);
  const other = await enter(c, 'create');
  const events = [[], [], []];
  [a, b, c].forEach((client, i) => client.on('player_character_changed', e => events[i].push(e)));
  const broadcast = once(b, 'player_character_changed');
  assert.equal(owner.players[0].characterId, first);
  assert.equal((await choose(a, request(second))).ok, true);
  await broadcast;
  assert.equal((await choose(a, request(second))).ok, true);
  const late = await enter(await connect(), 'join', owner.code);
  assert.equal(late.players.find(p => p.id === owner.id).characterId, second);
  assert.ok(late.players.every(p => p.characterId && !('resumeToken' in p) && !('game' in p)));
  const changed = {type: 'player_character_changed', playerId: owner.playerId, characterId: second};
  assert.equal((await enter(b, 'join', other.code)).ok, true);
  const next = once(c, 'player_character_changed');
  const result = await choose(b, request(second));
  assert.equal(result.ok, true);
  const [event] = await next;
  assert.notEqual(event.playerId, peer.playerId);
  assert.deepEqual(events, [[changed], [changed, event], [event]]);
});

test('invalid IDs, spoofed identity, missing membership and lock states cannot change a selection',
  {timeout: 10000}, async t => {
    const {a, b, c} = await setup(t);
    assert.equal((await choose(a, request(first))).ok, false);
    const owner = await enter(a, 'create');
    const guest = await enter(b, 'join', owner.code);
    const received = [];
    a.on('player_character_changed', event => received.push(event));
    assert.equal((await choose(a, request(second))).ok, true);
    for (const bad of [
      null, [], 'char_thanos', request(null), request(['char_thanos']), request('unknown'),
      request('__proto__'), {characterId: second}, {...request(second), type: 'player_character_changed'},
      {...request(second), playerId: guest.id}, {...request(second), model: 'model.glb'},
      {...request(second), ready: false}
    ]) assert.equal((await choose(a, bad)).ok, false);
    assert.equal((await b.emitWithAck('room:start', {})).ok, false);
    assert.equal((await b.emitWithAck('room:ready', {ready: true, playerId: owner.id})).ok, false);
    assert.equal((await a.emitWithAck('room:ready', {ready: true})).ok, true);
    assert.equal((await choose(a, request(first))).ok, false);
    assert.equal((await choose(b, request(second))).ok, true);
    assert.equal((await a.emitWithAck('room:ready', {ready: false})).ok, true);
    assert.equal((await a.emitWithAck('room:start', {})).ok, true);
    assert.equal((await choose(a, request(first))).ok, false);
    assert.equal((await choose(b, request(first))).ok, false);
    assert.equal((await b.emitWithAck('room:ready', {ready: false})).ok, false);
    const snapshot = await enter(c, 'join', owner.code);
    assert.equal(snapshot.started, true);
    assert.equal(snapshot.players.find(p => p.id === owner.id).characterId, second);
    assert.equal(snapshot.players.find(p => p.id === guest.id).characterId, second);
    assert.equal(snapshot.players.find(p => p.id === snapshot.id).characterId, first);
    assert.equal((await choose(c, request(second))).ok, false);
    assert.equal(received.length, 2);
    await a.timeout(1500).emitWithAck('room:leave');
    assert.equal((await choose(a, request(second))).ok, false);
  });

test('concurrent choices respect both duplicate policies and release the old choice', {timeout: 10000}, async t => {
  const {a, b, rules, app} = await setup(t, true);
  const room = await enter(a, 'create');
  await enter(b, 'join', room.code);
  for (const s of app.io.sockets.sockets.values()) if (s.data.member) s.data.member.characterId = null;
  const results = await Promise.all([choose(a, request(first)), choose(b, request(first))]);
  assert.equal(results.filter(r => r.ok).length, 1);
  const [winner, loser] = results[0].ok ? [a, b] : [b, a];
  assert.equal((await choose(winner, request(second))).ok, true);
  assert.equal((await choose(loser, request(first))).ok, true);
  rules.allowDuplicates = true;
  assert.equal((await choose(winner, request(first))).ok, true);
});

const resume = (socket, {code, resumeToken}) =>
  socket.timeout(1500).emitWithAck('room:enter', {action: 'join', code, resumeToken});

test('empty code and public share one unlocked room with complete late join state',
  {timeout: 10000}, async t => {
    const {a, b, c} = await setup(t);
    const firstJoin = await a.emitWithAck('room:enter', {action:'join', name:'甲'});
    assert.equal(firstJoin.code, 'public');
    assert.equal(firstJoin.roam, true);
    assert.equal(firstJoin.hostId, null);
    assert.equal((await choose(a, request(second))).ok, true);
    const pose = [-23, 4.2, 25, .3, -.1];
    a.emit('pose', pose);
    assert.equal((await a.emitWithAck('room:ready', {ready:true})).ok, false);
    assert.equal((await a.emitWithAck('room:start', {})).ok, false);
    assert.equal((await enter(c, 'create', 'PUBLIC')).ok, false);
    const late = await enter(b, 'join', 'pUbLic');
    assert.deepEqual(late.players[0], {id:firstJoin.id, playerId:firstJoin.playerId, name:'甲', nickname:'甲', pose,
      position:{x:-23,y:4.2,z:25},rotation:{yaw:.3,pitch:-.1},characterId:second,weaponId:'weapon_none',ready:false,
      isJumping:false,vy:0,crouching:false,micOn:false});
    assert.equal((await choose(b, request(second))).ok, true);
    const more = await enter(c, 'join', '  ');
    assert.equal(more.code, 'public');
    assert.deepEqual(more.players.map(p => p.characterId), [second, second, first]);
    assert.equal((await choose(a, request(first))).ok, true);
    assert.equal((await choose(b, request(first))).ok, true);
  });

test('numbered direct entry creates an isolated roaming room on demand and leaves public resumable',
  {timeout: 10000}, async t => {
    const {a, b, c, connect, app} = await setup(t);
    const direct = (s, code) => s.emitWithAck('room:enter', {action:'join', code, autoCreate:true});
    const publicMember = await direct(a, '');
    await choose(a, request(second));
    const privateMember = await direct(b, 'mate22');
    assert.equal(privateMember.roam, true);
    assert.equal(privateMember.code, 'MATE22');
    assert.equal(privateMember.players.length, 1);
    assert.equal((await direct(c,'MATE22')).players.length, 2);
    assert.equal((await choose(b,request(second))).ok, true);
    assert.equal((await choose(c,request(second))).ok, true);
    assert.equal((await b.emitWithAck('room:start',{})).ok, false);
    assert.equal((await choose(c,request(first))).ok, true);
    const dropped = once(app.io.sockets.sockets.get(a.id), 'disconnect');
    a.disconnect();await dropped;
    assert.equal((await direct(c, 'public')).players.length, 1);
    const back = await resume(await connect(), publicMember);
    assert.ok(back.resumed && back.roam);
    assert.equal(back.players.find(p => p.id === back.id).characterId, second);
    assert.equal((await direct(c, 'A!')).ok, false);
    assert.equal((await direct(c, 1234)).ok, false);
  });

test('private, room-bound, single-use resume token restores readiness and does not reclaim host',
  {timeout: 10000}, async t => {
    const {a, b, c, connect, advance} = await setup(t);
    const owner = await enter(a, 'create');
    const joined = once(a, 'player:joined');
    const guest = await enter(b, 'join', owner.code);
    assert.equal('resumeToken' in (await joined)[0], false);
    assert.equal((await c.emitWithAck('room:enter', {action:'join', code:owner.code, playerId:owner.playerId, characterId:second})).ok, false);
    assert.equal((await choose(a, request(second))).ok, true);
    assert.equal((await a.emitWithAck('room:ready', {ready: true})).ok, true);
    assert.equal((await resume(c, owner)).retry, true);
    const left = once(b, 'player:left'), status = once(b, 'room:status');
    a.io.engine.transport.close();
    await left;
    assert.equal((await status)[0].hostId, guest.id);
    advance(299999);
    assert.equal((await resume(c, {...owner, code: 'FAKECODE'})).ok, false);
    const restored = await resume(c, owner);
    assert.equal(restored.resumed, true);
    assert.notEqual(restored.resumeToken, owner.resumeToken);
    assert.equal(restored.hostId, guest.id);
    const me = restored.players.find(p => p.id === restored.id);
    assert.equal(me.characterId, second);
    assert.equal(me.ready, true);
    assert.equal((await choose(c, request(first))).ok, false);
    const d = await connect();
    assert.equal((await resume(d, owner)).ok, false);
    await c.emitWithAck('room:leave');
    assert.equal((await resume(d, restored)).ok, false);
    const fresh = await enter(d, 'join', guest.code);
    assert.equal(fresh.players.find(p => p.id === fresh.id).characterId, first);
  });

test('last player can resume an empty started room but not after 5 minutes or code reuse',
  {timeout: 10000}, async t => {
    const {a, b, c, app, advance, connect} = await setup(t);
    async function drop(s) {
      const disconnected = once(app.io.sockets.sockets.get(s.id), 'disconnect');
      s.disconnect();
      await disconnected;
      assert.equal(app.stats().rooms, 0);
    }
    const owner = await enter(a, 'create');
    await choose(a, request(second));
    await a.emitWithAck('room:start', {});
    await drop(a);
    const back = await resume(b, owner);
    assert.equal(back.started, true);
    assert.equal(back.players[0].characterId, second);
    assert.equal(back.hostId, back.id);
    await drop(b);
    advance(300000);
    assert.equal((await resume(c, back)).ok, false);
    const fresh = await enter(c, 'create', owner.code);
    assert.equal(fresh.started, false);
    await drop(c);
    const d = await connect();
    await enter(d, 'create', owner.code);
    await drop(d);
    assert.equal((await resume(await connect(), fresh)).ok, false);
  });
