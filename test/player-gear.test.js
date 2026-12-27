'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{once}=require('node:events');
const {io}=require('socket.io-client'),{createCampus}=require('../server');
async function setup(t){
 const app=createCampus(),sockets=[];
 t.after(async()=>{sockets.forEach(s=>s.disconnect());await app.close()});
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 const url='http://127.0.0.1:'+app.server.address().port;
 async function connect(){
  const s=io(url,{transports:['websocket'],forceNew:true,reconnection:false});
  sockets.push(s);await once(s,'connect');return s;
 }
 return {app,url,connect};
}
const join=(socket,fields={})=>socket.timeout(2000).emitWithAck('room:enter',{action:'join',code:'public',...fields});
const equip=(s,weaponId,extra={})=>s.timeout(2000).emitWithAck('select_weapon',{type:'select_weapon',weaponId,...extra});
const avatar={nickname:'苦木',characterId:'char_thanos',weaponId:'weapon_rpg'};
test('RPG requires membership, equipment, valid vectors and cooldown; only one room receives each shot',
 {timeout:10000},async t=>{
 const {connect}=await setup(t),[a,b,c]=await Promise.all([connect(),connect(),connect()]);
 const msg={type:'fire_weapon',weaponId:'weapon_rpg',origin:[.4,1,184],direction:[0,0,-4]};
 const fire=(extra={})=>a.timeout(2000).emitWithAck('fire_weapon',{...msg,...extra});
 assert.equal((await fire()).ok,false);
 const shooter=await join(a);
 await join(b);await join(c,{action:'create',code:'NEAR'});
 const sent=[],received=[],other=[];
 a.on('weapon_fired',s=>sent.push(s));b.on('weapon_fired',s=>received.push(s));c.on('weapon_fired',s=>other.push(s));
 assert.equal((await fire()).ok,false);
 assert.equal((await equip(a,'weapon_rpg')).ok,true);
 for(const extra of [{type:'wrong'},{weaponId:'weapon_none'},{playerId:'P-1002'},{origin:[1,2]},
  {origin:[4,9,184]},{origin:[0,NaN,0]},{direction:[0,0,0]},{direction:['1',0,0]},{direction:[null,0,1]}])
  assert.equal((await fire(extra)).ok,false);
 const first=await fire();assert(first.ok);
 assert.equal((await fire()).ok,false);
 await equip(a,'weapon_none');await equip(a,'weapon_rpg');
 assert.equal((await fire()).ok,false);
 await new Promise(resolve=>setTimeout(resolve,1530));
 const second=await fire();assert(second.ok);assert.notEqual(first.shotId,second.shotId);
 await new Promise(resolve=>setTimeout(resolve,60));
 assert.deepEqual(sent,[first,second].map(({shotId})=>({...msg,type:'weapon_fired',playerId:shooter.playerId,shotId,direction:[0,0,-1]})));
 assert.deepEqual(received,sent);assert.deepEqual(other,[]);
 await a.emitWithAck('room:leave');assert.equal((await fire()).ok,false);
});
test('nickname and movement share the same state order, reject invalid jumps and support late join', {timeout:10000},async t=>{
 const {connect,app}=await setup(t);
 const a=await connect(),b=await connect(),c=await connect();
 const first=await join(a,{nickname:' 苦木 ',name:'访客'});
 const joined=once(a,'player_joined');
 const second=await join(b,{nickname:'测试2'});
 assert.equal((await joined)[0].nickname,'测试2');
 assert.deepEqual(second.players.map(p=>p.nickname),['苦木','测试2']);
 const frame=once(b,'state');
 a.emit('pose',[0,.6,185,0,0],{isJumping:true,vy:3,crouching:false,nickname:'冒名'});
 const [buf,meta]=await frame;
 assert.equal(buf.readUInt32LE(0),first.id);
 assert.equal(meta.nickname[0],'苦木');
 assert.equal(meta.isJumping[0],true);assert.equal(meta.vy[0],3);
 a.emit('pose',[0,50,185,0,0],{isJumping:true,vy:3});
 a.emit('pose',[0,2,185,0,0],{isJumping:true,vy:5});
 a.emit('pose',[0,.7,185,0,0],{isJumping:true,vy:50});
 a.emit('pose',[0,.7,185,0,0],{isJumping:true,vy:3,crouching:true});
 await a.emitWithAck('room:ready',{ready:true});
 assert.equal(app.stats().dropped,4);
 const late=await join(c,{nickname:'   '});
 assert.match(late.players[2].nickname,/^玩家\d+$/);
 assert.equal(late.players[0].position.y,.6);assert.equal(late.players[0].isJumping,true);
 const next=once(b,'state');
 a.emit('pose',[0,0,185,0,0],{isJumping:false,vy:0,crouching:true});
 const [,state]=await next;
 assert.equal(state.crouching[0],true);assert.equal(state.isJumping[0],false);
});
test('voice signaling is audio only, server attributed, targeted and room scoped',{timeout:10000},async t=>{
 const {connect,url}=await setup(t);
 const script=await fetch(url+'/campus-voice.js');
 assert.match(script.headers.get('content-type'),/javascript/);
 const a=await connect(),b=await connect(),c=await connect();
 const sender=await join(a),target=await join(b),outside=await join(c,{action:'create',code:'ELSE'});
 const received=[],leaks=[];
 b.on('voice:signal',m=>received.push(m));
 c.on('voice:signal',m=>leaks.push(m));
 const offer={type:'offer',to:target.id,sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'};
 const active=once(b,'voice:active');
 a.emit('voice:signal',{...offer,to:outside.id});
 a.emit('voice:signal',{...offer,from:outside.id});
 a.emit('voice:signal',{...offer,sdp:offer.sdp+'m=video 9 RTP/AVP 96\r\n'});
 a.emit('voice:signal',{...offer,type:'audio'});
 a.emit('voice:signal',offer);
 a.emit('voice:active',true);
 assert.deepEqual((await active)[0],{id:sender.id,active:true});
 assert.deepEqual(received,[{from:sender.id,type:'offer',sdp:offer.sdp}]);
 await a.emitWithAck('room:leave');
 a.emit('voice:signal',offer);
 await new Promise(resolve=>setTimeout(resolve,50));
 assert.equal(received.length,1);assert.equal(leaks.length,0);
});
test('server-issued playerId, complete player_joined, shared choices, state update and player_left',
 {timeout:10000},async t=>{
 const {connect}=await setup(t),[a,b,c]=await Promise.all([connect(),connect(),connect()]);
 const owner=await join(a,{action:'create',code:'ROOM77',...avatar});
 assert.match(owner.playerId,/^P-\d+$/);assert.equal(owner.players[0].playerId,owner.playerId);
 assert.equal(owner.players[0].weaponId,'weapon_rpg');
 const joined=once(a,'player_joined'),guest=await join(b,{code:owner.code,...avatar});
 assert.notEqual(owner.playerId,guest.playerId);
 assert.deepEqual((await joined)[0],{type:'player_joined',...guest.players[1]});
 const moved=once(b,'state'),pose=[3.25,4.5,-7,.85,0];
 a.emit('pose',pose);const [frame]=await moved;
 assert.equal(frame.length,24);assert.equal(frame.readUInt32LE(0),owner.id);
 const late=await join(c,{code:owner.code});
 assert.deepEqual(late.players[0],{id:owner.id,playerId:owner.playerId,name:'苦木',nickname:'苦木',
   position:{x:3.25,y:4.5,z:-7},rotation:{yaw:.85,pitch:0},pose,ready:false,characterId:'char_thanos',weaponId:'weapon_rpg',
   isJumping:false,vy:0,crouching:false,micOn:false});
 const changed=once(b,'player_weapon_changed');
 assert.equal((await equip(a,'weapon_none')).ok,true);
 assert.deepEqual((await changed)[0],{type:'player_weapon_changed',playerId:owner.playerId,weaponId:'weapon_none'});
 const removed=once(c,'player_left');await b.emitWithAck('room:leave');
 assert.deepEqual((await removed)[0],{type:'player_left',playerId:guest.playerId});
 assert.equal((await equip(b,'weapon_rpg')).ok,false);
});
test('bad IDs, forged identity and extra fields rejected before changing membership or broadcasting',
 {timeout:10000},async t=>{
 const {connect}=await setup(t),[a,b,c]=await Promise.all([connect(),connect(),connect()]);
 const owner=await join(a),guest=await join(b);
 const privateRoom=await join(c,{action:'create',code:'HOME1'});
 const messages=[];b.on('player_weapon_changed',event=>messages.push(event));
 const leaks=[];c.on('player_weapon_changed',event=>leaks.push(event));
 for(const invalid of [{id:guest.id},{playerId:guest.playerId},{weaponId:'bad'},{weaponId:null},{weaponId:[]},
  {weaponId:'/models/x.glb'},{characterId:'char_fake'},{characterId:{}},{modelUrl:'x'}]){
  assert.equal((await join(a,{code:privateRoom.code,...invalid})).ok,false);
 }
 for(const bad of [null,'invalid','__proto__',[],{weaponId:'weapon_rpg'}])assert.equal((await equip(a,bad)).ok,false);
 for(const fields of [{playerId:guest.playerId},{id:guest.id},{type:'select_character'},{url:'http://example.invalid'}])
  assert.equal((await equip(a,'weapon_rpg',fields)).ok,false);
 assert.equal((await equip(a,'weapon_rpg')).ok,true);
 assert.equal((await equip(a,'weapon_rpg')).ok,true);
 const snapshot=await join(c);
 assert.equal(snapshot.players[0].weaponId,'weapon_rpg');assert.equal(snapshot.players[1].weaponId,'weapon_none');
 assert.deepEqual(messages,[{type:'player_weapon_changed',playerId:owner.playerId,weaponId:'weapon_rpg'}]);
 assert.equal(leaks.length,0);
});
test('resume restores the stable identity and authoritative gear and rotates the credential',
 {timeout:10000},async t=>{
 const {connect}=await setup(t),[a,b,c]=await Promise.all([connect(),connect(),connect()]);
 const user=await join(a,avatar);await join(b);
 const left=once(b,'player_left');a.disconnect();await left;
 const fresh=await join(c,{resumeToken:user.resumeToken,nickname:'冒名',characterId:'char_nailong',weaponId:'weapon_none'});
 assert.equal(fresh.playerId,user.playerId);assert.notEqual(fresh.id,user.id);
 const member=fresh.players.find(p=>p.playerId===user.playerId);
 for(const [k,v] of Object.entries(avatar))assert.equal(member[k],v);
 assert.equal(fresh.players.filter(p=>p.playerId===user.playerId).length,1);
 assert.equal(JSON.stringify(fresh.players).includes('resumeToken'),false);
 const retry=await connect();assert.equal((await join(retry,{resumeToken:user.resumeToken})).resumeRejected,true);
 assert.notEqual((await join(retry)).playerId,user.playerId);
});
test('HTTP model allowlist, GLB structure, skeleton sockets and geometry budgets',async t=>{
 const {url}=await setup(t);
 for(const file of ['/models/nailong.glb','/models/thanos.glb','/models/weapons/weapon_rpg.glb']){
  const r=await fetch(url+file);assert.equal(r.status,200);assert.equal(r.headers.get('Content-Type'),'model/gltf-binary');
  const b=Buffer.from(await r.arrayBuffer());assert.equal(b.toString('utf8',0,4),'glTF');
  assert.equal(b.readUInt32LE(4),2);assert.equal(b.readUInt32LE(8),b.length);
  const doc=JSON.parse(b.toString('utf8',20,20+b.readUInt32LE(12)));
  const prim=doc.meshes[0].primitives[0];
  const triangles=doc.accessors[prim.indices].count/3;
  if(file.includes('weapons')){assert(triangles<15000);continue}
  const [min,max]=file.endsWith('/thanos.glb')?[15000,30000]:[8000,15000];
  assert(triangles>=min&&triangles<=max,file+' triangle budget');
  assert.equal(doc.meshes.length,1);
  assert.equal(doc.meshes[0].primitives.length,1);
  const bones=doc.skins[0].joints.map(i=>doc.nodes[i].name);
  assert.deepEqual(bones.slice(0,6),['Root','LeftLeg','LeftArm','RightLeg','RightArm','Head']);
  assert(bones.includes('RightHand'));
  const pbr=doc.materials[prim.material].pbrMetallicRoughness;
  for(const slot of [pbr.baseColorTexture,pbr.metallicRoughnessTexture]){
   assert(doc.images[doc.textures[slot.index].source].bufferView!=null);
  }
  for(const key of ['TEXCOORD_0','COLOR_0','JOINTS_0','WEIGHTS_0'])assert(prim.attributes[key]!=null);
  // The instanced rig reads the first two influences and uses the hands as sockets only.
  const data=28+b.readUInt32LE(12);
  function stream(key,componentType,width){
   const a=doc.accessors[prim.attributes[key]],v=doc.bufferViews[a.bufferView];
   assert.equal(a.componentType,componentType);assert.equal(a.type,'VEC4');
   const start=data+(v.byteOffset||0)+(a.byteOffset||0);
   return i=>start+i*(v.byteStride||width);
  }
  const weights=stream('WEIGHTS_0',5126,16),joints=stream('JOINTS_0',5121,4);
  for(let i=0;i<doc.accessors[prim.attributes.POSITION].count;i++){
   const w=weights(i),j=joints(i);
   assert(Math.abs(b.readFloatLE(w)+b.readFloatLE(w+4)-1)<1e-5);
   assert.equal(b.readFloatLE(w+8),0);assert.equal(b.readFloatLE(w+12),0);
   assert(b[j]<6&&(!b.readFloatLE(w+4)||b[j+1]<6));
  }
 }
 for(const name of ['/models/secret.glb','/models/../server.js','/models/weapons/data.json','/character-selection.js'])
  assert.equal((await fetch(url+name)).status,404);
});
