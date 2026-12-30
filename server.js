'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {randomInt} = require('node:crypto');
const {Server} = require('socket.io');
const {createCharacters, characterIds, weaponIds} = require('./character-selection');
const publicFiles = new Map([
  ['/campus-voice.js','campus-voice.js'],
  ['/models/nailong.glb','models/nailong.glb'],
  ['/models/thanos.glb','models/thanos.glb'],
  ['/models/weapons/weapon_rpg.glb','models/weapons/weapon_rpg.glb'],
  ['/public/models/campus-8e413741ea77.glb','public/models/campus-8e413741ea77.glb'],
  ['/public/images/west.html','public/images/west.html']
]);
for(const id of [20,22,34,35,36,39,40,42,44]){
  const file='public/images/west-'+id+'.webp';
  publicFiles.set('/'+file,file);
}
// 仅在入房和快照时展开，pose 的二进制通道仍用原来的数字 id。
function snapshot(member){
  const [x,y,z,yaw,pitch]=member.pose;
  return {...member,name:member.nickname,position:{x,y,z},rotation:{yaw,pitch}};
}

const STEP_MS = 1000/15, MAX_PLAYERS = 256, STRIDE = 24;
const PUBLIC_ROOM = 'public';
const codes = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function code() {
  return Array.from({length:6},()=>codes[randomInt(codes.length)]).join('');
}
function validPose(p) {
  return Array.isArray(p) && p.length===5 && p.every(Number.isFinite)
    && Math.abs(p[0])<=500 && p[1]>=0 && p[1]<=7.25 && Math.abs(p[2])<=500
    && Math.abs(p[3])<=Math.PI+.001 && Math.abs(p[4])<=Math.PI/2+.001;
}
function cleanNickname(value){
  if(typeof value!=='string')return '';
  return Array.from(value.replace(/[\x00-\x1f\x7f<>\u200b-\u200f\ufeff]/g,'').trim()).slice(0,16).join('');
}
// 二层最高地坪 6.19 m。跳跃从最后一次落脚处计高，换层仍由原有楼梯处理。
function acceptMotion(socket,p,motion){
  const {member:m}=socket.data;
  const {isJumping=false,vy=0,crouching=false}=motion??{};
  if(typeof isJumping!=='boolean'||typeof crouching!=='boolean'||!Number.isFinite(vy)||
     vy>6.1||vy< -9||(!isJumping&&vy!==0)||isJumping&&crouching)return false;
  const now=Date.now(),previous=socket.data.ground;
  const ground=isJumping?(motion.groundY??previous):p[1];
  if(!Number.isFinite(ground)||ground<0||ground>6.2)return false;
  // A jump can land on a different point of a ramp. Check support height
  // separately from the ballistic offset and never treat the apex as a floor.
  if(ground>previous){
    const travel=Math.hypot(m.pose[0]-p[0],m.pose[2]-p[2]);
    if(ground-previous>travel*.85+.001)return false;
  }
  if(isJumping){
    if(!m.isJumping)socket.data.takeoff=now;
    if(now-socket.data.takeoff>1500||p[1]>ground+.99||p[1]<ground-.001||
       (m.isJumping&&m.vy<0&&vy>0))return false;
  }
  socket.data.ground=ground;
  Object.assign(m,{isJumping,vy,crouching});
  return true;
}

// 只允许同一房间当前连接的音频协商，用户身份取自 socket，媒体不经过服务器。
function bindVoice(socket){
  let windowStart=0,count=0;
  socket.on('voice:signal',data=>{
    const {room,member}=socket.data;
    if(!member||!room||!data||typeof data!=='object')return;
    if(Date.now()-windowStart>=1000){windowStart=Date.now();count=0}
    if(++count>400||data.from!==undefined)return;
    const {to,type,sdp,candidate}=data;
    const target=room.connections.get(to);
    if(!target||target===socket||target.data.room!==room)return;
    const packet={from:member.id,type};
    if(type==='offer'||type==='answer'){
      if(typeof sdp!=='string'||sdp.length>6500||!/^m=audio /m.test(sdp)||/^m=(?!audio )/m.test(sdp))return;
      packet.sdp=sdp;
    }else if(type==='ice'){
      if(typeof candidate?.candidate!=='string'||candidate.candidate.length>1024||
         !candidate.candidate.startsWith('candidate:')||candidate.sdpMLineIndex!==0)return;
      packet.candidate={candidate:candidate.candidate,sdpMLineIndex:0};
    }else return;
    target.emit('voice:signal',packet);
  });
  socket.on('voice:active',active=>{
    const {room,member}=socket.data;
    if(!member||typeof active!=='boolean'||active===member.micOn)return;
    if(Date.now()-windowStart>=1000){windowStart=Date.now();count=0}
    if(active&&++count>400)return;
    member.micOn=active;
    socket.to(room.key).emit('voice:active',{id:member.id,active});
  });
}
function createCampus(html=fs.readFileSync(path.join(__dirname,'index.html')), {now} = {}){
  const rooms=new Map();
  const revision = process.env.RENDER_GIT_COMMIT;
  const server=http.createServer((req,res)=>{
    const url=req.url.split('?')[0];
    if(publicFiles.has(url)&&['GET','HEAD'].includes(req.method)){
      fs.readFile(path.join(__dirname,publicFiles.get(url)),(error,asset)=>{
        if(error){res.writeHead(404);res.end();return}
        const type=url.endsWith('.js')?'text/javascript; charset=utf-8':
          url.endsWith('.html')?'text/html; charset=utf-8':
          url.endsWith('.webp')?'image/webp':'model/gltf-binary';
        res.writeHead(200,{'Content-Type':type,'Content-Length':asset.length,'Cache-Control':type.startsWith('text/')?'no-cache':'private, max-age=3600','X-Content-Type-Options':'nosniff'});
        res.end(req.method==='HEAD'?undefined:asset);
      });
      return;
    }
    if((url!=='/'&&url!=='/index.html')||!['GET','HEAD'].includes(req.method)){
      res.writeHead(404);res.end();return;
    }
    // 仅公开部署版本，便于核对 Render 是否已切换到最新提交。
    if (revision && /^[a-f0-9]{40}$/i.test(revision)) res.setHeader('X-Campus-Revision', revision);
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Length':html.length,'Cache-Control':'no-cache','X-Content-Type-Options':'nosniff'});
    res.end(req.method==='HEAD'?undefined:html);
  });
  const io=new Server(server,{
    transports:['websocket'],perMessageDeflate:false,maxHttpBufferSize:8192,
    allowRequest(req,cb){
      const origin=req.headers.origin;
      if(!origin)return cb(null,true);
      try{return cb(null,new URL(origin).host===req.headers.host)}catch{return cb(null,false)}
    }
  });
  const characters=createCharacters(io,now);
  let serial=0,accepted=0,dropped=0,snapshots=0,bytes=0,departures=0;
  function leave(socket,interrupted=false) {
    const {member,room}=socket.data;
    if(!room)return;
    room.players.delete(member.id);room.dirty.delete(member.id);room.connections.delete(member.id);
    characters.leave(socket,interrupted);
    socket.leave(room.key);socket.data.member=null;socket.data.room=null;
    if(!room.players.size)rooms.delete(room.id);
    else {
      io.to(room.key).emit('player:left',member.id);
      io.to(room.key).emit('player_left',{type:'player_left',playerId:member.playerId});
    }
    departures++;
  }
  // RPG 只校验和广播。按玩家保留短冷却，重连换 socket 也不能连发。
  const shotCooldown=new Map();
  let shotSerial=0;
  function bindFire(socket){
    let nextFire=0;
    socket.on('fire_weapon',(msg,ack)=>{
      const {member,room}=socket.data;
      const fail=error=>{if(typeof ack==='function')ack({ok:false,error})};
      if(!member||room?.players.get(member.id)!==member||member.weaponId!=='weapon_rpg')
        return fail('请先装备 RPG');
      const time=Date.now();
      if(time<nextFire||time<(shotCooldown.get(member.playerId)||0))return fail('冷却中');
      if(msg?.type!=='fire_weapon'||msg.weaponId!==member.weaponId||Object.keys(msg).length!==4)
        return fail('开火参数无效');
      const {origin,direction}=msg;
      const triple=a=>Array.isArray(a)&&a.length===3&&a.every(Number.isFinite);
      if(!triple(origin)||!triple(direction))return fail('发射向量无效');
      const length=Math.hypot(...direction);
      if(!Number.isFinite(length)||length<1e-8||origin[1]<0||
         Math.hypot(...origin.map((v,i)=>v-member.pose[i]))>5)return fail('发射位置或方向无效');
      const playerId=member.playerId,until=time+1500;
      nextFire=until;
      shotCooldown.set(playerId,until);
      setTimeout(()=>{if(shotCooldown.get(playerId)===until)shotCooldown.delete(playerId)},1500).unref();
      const shotId='S-'+(++shotSerial);
      io.to(room.key).emit('weapon_fired',{type:'weapon_fired',shotId,playerId,
        weaponId:member.weaponId,origin,direction:direction.map(v=>v/length)});
      if(typeof ack==='function')ack({ok:true,shotId});
    });
  }
  io.on('connection',socket=>{
    bindFire(socket);
    characters.bind(socket);
    bindVoice(socket);
    const limited={reset:0,n:0,joins:0};
    socket.on('room:enter',(msg,ack)=>{
      if(typeof ack!=='function')return;
      const fail=error=>ack({ok:false,error});
      if(Date.now()>=limited.reset){limited.reset=Date.now()+1000;limited.n=0;limited.joins=0}
      if(++limited.joins>6)return fail('稍后再试');
      if(!msg||!['create','join'].includes(msg.action))return fail('无效操作');
      if(['id','playerId','ready','hostId','started','model','modelUrl'].some(k=>Object.hasOwn(msg,k)))return fail('无效的房间参数');
      if(Object.hasOwn(msg,'characterId')&&!characterIds.includes(msg.characterId))return fail('无效的角色');
      if(Object.hasOwn(msg,'weaponId')&&!weaponIds.includes(msg.weaponId))return fail('无效的武器');
      if(msg.code!==undefined&&typeof msg.code!=='string')return fail('无效的房间号');
      let id=(msg.code||'').trim().toUpperCase();
      const direct=msg.action==='join';
      if(id==='PUBLIC'&&!direct)return fail('公共漫游无需创建');
      if(direct&&(!id||id==='PUBLIC'))id=PUBLIC_ROOM;
      if(msg.action==='create'&&!id)do{id=code()}while(rooms.has(id));
      if(id!==PUBLIC_ROOM&&!/^[A-Z0-9]{4,12}$/.test(id))return fail('房间号需为 4–12 位字母或数字');
      const nickname=cleanNickname(msg.nickname??msg.name);
      let room=rooms.get(id);
      const resume=characters.checkResume(msg,id,room);
      if(resume.error)return ack({ok:false,resumeRejected:!resume.retry,...resume});
      if(msg.action==='create'&&room)return fail('房间已存在');
      // 公共房按需创建。带号直达可首人建房，旧客户端的普通 join 仍能检查房间是否存在。
      if(!room&&direct&&id!==PUBLIC_ROOM&&msg.autoCreate!==true&&!resume.saved)return fail('房间不存在');
      if(room&&room.players.size>=MAX_PLAYERS)return fail('房间已满');
      if(socket.data.room?.id===id)return fail('已在此房间');
      leave(socket);
      if(!room){
        room={id,key:'room/'+id,players:new Map(),dirty:new Set(),connections:new Map()};
        rooms.set(id,room);
      }
      const uid=++serial;
      const playerId=resume.saved?.playerId||('P-'+(1000+uid));
      const pose=validPose(msg.pose)&&msg.pose[1]<=6.2?msg.pose:[0,0,185,0,0];
      const member={id:uid,playerId,nickname:resume.saved?.nickname||nickname||('玩家'+(1000+uid)),
        pose,vy:0,isJumping:false,crouching:false,micOn:false};
      socket.data.ground=pose[1];
      room.connections.set(uid,socket);
      socket.data.room=room;socket.data.member=member;socket.join(room.key);
      room.players.set(uid,member);
      const status=characters.enter(socket,resume.saved,direct,msg);
      ack({ok:true,code:id,id:uid,playerId,players:Array.from(room.players.values(),snapshot),...status});
      const joined=snapshot(member);
      socket.to(room.key).emit('player:joined',joined);
      socket.to(room.key).emit('player_joined',{type:'player_joined',...joined});
    });
    socket.on('pose',(p,motion)=>{
      const now=Date.now(),{room,member}=socket.data;
      if(now>=limited.reset){limited.reset=now+1000;limited.n=0;limited.joins=0}
      if(!member||++limited.n>30||!validPose(p)||!acceptMotion(socket,p,motion)){dropped++;return}
      member.pose=p;room.dirty.add(member.id);accepted++;
    });
    socket.on('room:leave',ack=>{leave(socket);if(typeof ack==='function')ack({ok:true})});
    socket.on('disconnect',()=>leave(socket,true));
  });
  // 每房间只编码一次。慢客户端可丢弃过期位置，周期全量帧补齐静止玩家。
  let tick=0;
  const timer=setInterval(()=>{
    const full=++tick%30===0;
    const now=Date.now();
    for(const room of rooms.values()){
      // A suspended browser may miss its landing frame.
      if(tick%5===0)for(const {data} of room.connections.values()){
        const m=data.member;
        if(m.isJumping&&now-data.takeoff>1500){
          m.pose[1]=data.ground;m.isJumping=false;m.vy=0;
          room.dirty.add(m.id);
        }
      }
      if(!full&&!room.dirty.size)continue;
      const ids=full?room.players.keys():room.dirty;
      const batch=Buffer.allocUnsafe((full?room.players.size:room.dirty.size)*STRIDE);
      // 第一个参数维持 24 字节布局。并行数组与二进制帧同序，旧客户端忽略第二个参数。
      const meta={nickname:[],vy:[],isJumping:[],crouching:[]};
      let offset=0;
      for(const id of ids){
        const p=room.players.get(id);
        if(!p)continue;
        batch.writeUInt32LE(id,offset);
        meta.nickname.push(p.nickname);meta.vy.push(p.vy);
        meta.isJumping.push(p.isJumping);meta.crouching.push(p.crouching);
        for(let i=0;i<5;i++)batch.writeFloatLE(p.pose[i],offset+4+i*4);
        offset+=STRIDE;
      }
      room.dirty.clear();
      if(offset){
        io.to(room.key).volatile.emit('state',batch.subarray(0,offset),meta);
        snapshots++;bytes+=(offset+Buffer.byteLength(JSON.stringify(meta)))*room.players.size;
      }
    }
  },STEP_MS);
  timer.unref();
  const stats=()=>({rooms:rooms.size,players:Array.from(rooms.values()).reduce((s,r)=>s+r.players.size,0),sockets:io.engine.clientsCount,accepted,dropped,snapshots,bytes,departures});
  const close=()=>new Promise(resolve=>{clearInterval(timer);io.close(()=>{characters.close();resolve()})});
  return {server,io,stats,close};
}
module.exports={createCampus,validPose};
if(require.main===module){
  const PORT = process.env.PORT || 3000;
  const host = process.env.RENDER ? '0.0.0.0' : (process.env.HOST || '0.0.0.0');
  const app=createCampus();
  app.server.listen(Number(PORT),host,()=>{
    const port=app.server.address().port;
    console.log('校园服务监听 '+host+':'+port);
    if(host==='0.0.0.0'&&!process.env.RENDER){
      for(const [name,addresses] of Object.entries(require('node:os').networkInterfaces())){
        for(const address of addresses)if(address.family==='IPv4'&&!address.internal)
          console.log(name+'  http://'+address.address+':'+port);
      }
    }
    if(process.send)process.send({type:'ready',port});
  });
  // 压测统计只经父进程 IPC 返回，不对网络提供管理接口。
  process.on('message',async msg=>{
    if(msg==='close'){await app.close();process.disconnect();return}
    if(msg==='sample'&&process.send)process.send({type:'sample',time:performance.now(),cpu:process.cpuUsage(),memory:process.memoryUsage(),...app.stats()});
  });
  for(const s of ['SIGTERM','SIGINT'])process.once(s,()=>app.close().then(()=>process.exit(0)));
}
