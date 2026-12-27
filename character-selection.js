'use strict';

const {randomBytes} = require('node:crypto');
const characterIds = Object.freeze(['char_nailong', 'char_thanos']);
const weaponIds = Object.freeze(['weapon_none', 'weapon_rpg']);
const resumeMs = 5 * 60 * 1000;

function current(socket) {
  const {room, member} = socket.data;
  return room && member && room.players.get(member.id) === member && socket.rooms.has(room.key);
}

// Bind once per socket. Read membership and room rules at the time of each
// request, since the socket can switch rooms without reconnecting.
function bindCharacterSelection(io, socket, rules, kind='character') {
  const field = kind+'Id', event = 'select_'+kind, changed = 'player_'+kind+'_changed';
  const allowed = kind==='weapon' ? weaponIds : characterIds;
  let lastWindow = -Infinity, requests = 0;
  socket.on(event, (message, ack) => {
    const reply = result => {
      if (typeof ack === 'function') ack(result);
    };
    const fail = error => reply({ok: false, error});
    const {room, member} = socket.data;
    if (!current(socket)) return fail('请先加入房间');
    if (Date.now() - lastWindow >= 1000) { lastWindow = Date.now(); requests = 0; }
    if (++requests > 24) return fail('操作过于频繁，请稍后重试');

    if (!message || typeof message !== 'object' || Array.isArray(message) ||
        !Object.hasOwn(message, 'type') || message.type !== event ||
        !Object.hasOwn(message, field) || Object.keys(message).length !== 2 ||
        !allowed.includes(message[field])) return fail('无效的选择请求');

    const selected = message[field];
    const {ready, started, allowDuplicates} = rules(room, member);
    // Fail closed if the host game has not supplied its authoritative state.
    if (typeof ready !== 'boolean' || typeof started !== 'boolean' ||
        typeof allowDuplicates !== 'boolean') return fail('房间规则尚未就绪');
    if (started) return fail('游戏已开始，无法更换');
    if (ready) return fail('已准备，无法更换');
    if (selected === member[field]) return reply({ok: true, [field]: selected});
    if (!allowDuplicates) {
      for (const other of room.players.values()) {
        if (other !== member && other[field] === selected) return fail('已被占用');
      }
    }

    member[field] = selected;
    io.to(room.key).emit(changed, {
      type: changed, playerId: member.playerId, [field]: selected
    });
    reply({ok: true, [field]: selected});
  });
}

function createCharacters(io, now = Date.now) {
  // 只有本人收到恢复凭据。离线记录不保留 socket、玩家对象、位置或在线房间。
  const sessions = new Map();
  const sweep = setInterval(() => {
    const time = now();
    for (const [key, s] of sessions) if (s.expires <= time) sessions.delete(key);
  }, 30000);
  sweep.unref();

  function checkResume(msg, code, room) {
    if (!Object.hasOwn(msg, 'resumeToken')) return {};
    const key = msg.resumeToken;
    const s = typeof key === 'string' && sessions.get(key);
    if (msg.action !== 'join' || !s || s.code !== code || s.expires <= now() ||
        (room && room.game !== s.game)) return {error: '恢复凭据无效或已过期，请重新加入'};
    if (s.expires === Infinity) return {error: '正在等待原连接断开', retry: true};
    return {saved: s};
  }

  function enter(socket, saved, direct, selection) {
    const {member, room} = socket.data;
    if (!room.game) {
      // 空漫游房被下一名同学重新打开时，原玩家仍可在有效期内恢复。
      let game = saved?.game;
      if (!game) {
        for (const [key, s] of sessions) {
          if (s.code !== room.id) continue;
          if (direct && s.game.roam && s.expires > now()) game = s.game;
          else sessions.delete(key);
        }
      }
      room.game = game ?? {started: false, roam: direct};
      room.game.hostId = room.game.roam ? null : member.id;
    }
    const initial = room.game.started ? {} : selection;
    member.characterId = saved?.characterId ?? initial.characterId ?? characterIds[0];
    member.weaponId = saved?.weaponId ?? initial.weaponId ?? weaponIds[0];
    member.ready = saved?.ready ?? false;
    if (saved) sessions.delete(saved.token);
    const token = randomBytes(32).toString('base64url');
    socket.data.resumeToken = token;
    sessions.set(token, {token, code: room.id, game: room.game, expires: Infinity});
    return {...room.game, resumeToken: token, resumed: !!saved};
  }

  function leave(socket, interrupted) {
    const {room, member, resumeToken} = socket.data;
    const s = sessions.get(resumeToken);
    if (interrupted && s) {
      const {playerId,nickname,characterId,weaponId,ready} = member;
      Object.assign(s, {playerId,nickname,characterId,weaponId,ready,expires: now() + resumeMs});
    } else sessions.delete(resumeToken);
    delete socket.data.resumeToken;
    if (room.game.hostId === member.id && room.players.size) {
      room.game.hostId = room.players.keys().next().value;
      socket.to(room.key).emit('room:status', {...room.game});
    }
  }

  function bind(socket) {
    const rules = (room, member) => ({
      ready: !room.game.roam && member.ready, started: !room.game.roam && room.game.started, allowDuplicates: true
    });
    bindCharacterSelection(io, socket, rules);
    bindCharacterSelection(io, socket, rules, 'weapon');
    for (const event of ['room:ready', 'room:start']) {
      socket.on(event, (msg, ack) => {
        if (typeof ack !== 'function') return;
        const fail = error => ack({ok: false, error});
        if (!current(socket)) return fail('请先加入房间');
        const {member, room} = socket.data;
        if (room.game.roam) return fail('漫游房无需准备或开局');
        if (room.game.started) return fail('游戏已开始');
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return fail('无效请求');
        if (event === 'room:start') {
          if (member.id !== room.game.hostId) return fail('只有房主可以开始');
          if (Object.keys(msg).length) return fail('无效请求');
          room.game.started = true;
          io.to(room.key).emit('room:status', {...room.game});
        } else {
          if (Object.keys(msg).length !== 1 || typeof msg.ready !== 'boolean') return fail('无效请求');
          if (member.ready !== msg.ready) {
            member.ready = msg.ready;
            io.to(room.key).emit('player:ready', {playerId: member.playerId, id: member.id, ready: member.ready});
          }
        }
        ack({ok: true});
      });
    }
  }

  function close() { clearInterval(sweep); sessions.clear(); }
  return {bind, enter, leave, checkResume, close};
}

module.exports = {characterIds, weaponIds, bindCharacterSelection, createCharacters};
