'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),{once}=require('node:events');
const {io}=require('socket.io-client'),{createCampus}=require('../server');
const wait=ms=>new Promise(done=>setTimeout(done,ms));
test('room lifecycle, orientation, isolation and disconnection',{timeout:10000},async t=>{
 const app=createCampus(),clients=[];
 t.after(async()=>{clients.forEach(c=>c.disconnect());await app.close()});
 app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
 const root='http://127.0.0.1:'+app.server.address().port;
 assert.equal((await fetch(root+'/socket.io/socket.io.js')).status,200);
 assert.equal((await fetch(root+'/server.js')).status,404);
 const add=async()=>{
  const c=io(root,{forceNew:true,transports:['websocket'],reconnection:false});
  clients.push(c);await once(c,'connect');return c;
 };
 const a=await add(),b=await add(),c=await add();
 const join=(s,action,code)=>s.timeout(1500).emitWithAck('room:enter',{action,code});
 const first=await join(a,'create');
 assert(first.ok);assert.equal(first.players.length,1);
 assert.equal((await join(b,'join','NO-ROOM')).ok,false);
 assert.equal((await join(b,'create',first.code)).ok,false);
 assert.equal((await join(b,'join',first.code)).players.length,2);
 const separate=await join(c,'create');assert.notEqual(separate.code,first.code);
 let leak=false;c.on('state',buf=>{for(let i=0;i<buf.length;i+=24)if(buf.readUInt32LE(i)===first.id)leak=true});
 const pose=[-20,4.4,120,.85,-.3],update=once(b,'state');
 a.emit('pose',[NaN,0,0,0,0]);a.emit('pose',pose);
 const [buf]=await update;assert.equal(buf.readUInt32LE(0),first.id);
 for(let i=0;i<5;i++)assert(Math.abs(buf.readFloatLE(4+i*4)-pose[i])<.00001);
 assert(!leak);assert.equal(app.stats().dropped,1);
 const left=once(b,'player:left');a.io.engine.transport.close();assert.equal((await left)[0],first.id);
 const swap=await join(b,'join',separate.code);assert.equal(swap.players.length,2);assert.equal(app.stats().rooms,1);
 await b.timeout(1500).emitWithAck('room:leave');c.disconnect();b.disconnect();a.disconnect();
 for(let i=0;i<25&&app.stats().sockets;i++)await wait(30);
 assert.equal(app.stats().rooms,0);assert.equal(app.stats().players,0);assert.equal(app.stats().sockets,0);
});

