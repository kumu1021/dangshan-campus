'use strict';
// 只连接脚本自己创建的本机临时服务器，压测进程和服务端分别计量。
const {fork}=require('node:child_process'),path=require('node:path'),fs=require('node:fs');
const {io}=require('socket.io-client');
const {setTimeout:wait}=require('node:timers/promises');
const count=200,hz=10,seconds=30,players=[];
const proc=fork(path.join(__dirname,'server.js'),[],{env:{...process.env,HOST:'127.0.0.1',PORT:'0'},stdio:['ignore','inherit','inherit','ipc']});
let frames=0,received=0,unexpected=0,sent=0,moveTimer,finished=false,seed=773913;
const random=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296);
const message=()=>new Promise((resolve,reject)=>{
 const alarm=setTimeout(()=>reject(Error('server timeout')),12000);
 proc.once('message',m=>{clearTimeout(alarm);resolve(m)});
});
function sample(){const p=message();proc.send('sample');return p}
const mb=n=>+(n/1048576).toFixed(2);
const cpu=(a,b)=>+(((b.cpu.user+b.cpu.system-a.cpu.user-a.cpu.system)/1000)/(b.time-a.time)*100).toFixed(2);
async function main(){
 const {port}=await message(),url='http://127.0.0.1:'+port,idle=await sample();
 const t0=performance.now();
 async function add(i){
  const s=io(url,{forceNew:true,reconnection:false,transports:['websocket'],timeout:15000});
  const bot={s,x:random()*100-50,z:random()*140-60,angle:random()*6-3,received:0,others:0};
  players.push(bot);
  s.on('state',buf=>{
   if(!Buffer.isBuffer(buf)||buf.length%24)throw Error('invalid snapshot');
   frames++;received+=buf.length;
   bot.received++;
   if(buf.length>24&&Number.isFinite(buf.readFloatLE(16)))bot.others++;
  });
  s.on('disconnect',()=>{if(!finished)unexpected++});
  await new Promise((ok,no)=>{s.once('connect',ok);s.once('connect_error',no)});
  const ack=await s.timeout(12000).emitWithAck('room:enter',{action:i===0?'create':'join',code:'LOAD200',name:'bot'+i,pose:[bot.x,0,bot.z,bot.angle,0]});
  if(!ack.ok||!ack.players.length)throw Error('join failed '+JSON.stringify(ack));
  bot.id=ack.id;
 }
 await add(0);
 for(let i=1;i<count;i+=20)await Promise.all(Array.from({length:Math.min(20,count-i)},(_,j)=>add(i+j)));
 const joinMs=Math.round(performance.now()-t0);
 await wait(500);
 const start=await sample(),samples=[];
 if(start.players!==count||start.rooms!==1)throw Error('missing users');
 const initialRx=received,initialFrames=frames;
 console.log('Joined',count,'in',joinMs,'ms. Server PID',proc.pid);
 let step=0,last=start;
 const startTime=performance.now();
 const advance=()=>{
  if(step>=seconds*hz*5)return;
  for(let i=step++%5;i<count;i+=5){
   const p=players[i];
   p.angle+=.65*(random()-.5);
   if(Math.abs(p.x)>60||Math.abs(p.z)>95)p.angle=Math.atan2(-p.x,p.z);
   p.angle=Math.atan2(Math.sin(p.angle),Math.cos(p.angle));
   p.x+=Math.sin(p.angle)*.4;p.z-=Math.cos(p.angle)*.4;
   p.s.emit('pose',[p.x,0,p.z,p.angle,(random()-.5)*.36]);sent++;
  }
  moveTimer=setTimeout(advance,Math.max(1,startTime+step*1000/(hz*5)-performance.now()));
 };
 advance();
 for(let t=1;t<=seconds;t++){
  await wait(Math.max(0,startTime+t*1000-performance.now()));
  const cur=await sample();
  samples.push({sec:t,cpu:cpu(last,cur),rssMiB:mb(cur.memory.rss),heapMiB:mb(cur.memory.heapUsed),players:cur.players,accepted:cur.accepted-start.accepted,snapshots:cur.snapshots-start.snapshots});
  if(t%5===0)console.log(samples.at(-1));last=cur;
 }
 clearInterval(moveTimer);finished=true;
 const end=last;
 for(let i=0;i<count;i++){if(i%2)players[i].s.disconnect();else players[i].s.io.engine.close()}
 let clean;
 for(let i=0;i<50;i++){await wait(100);clean=await sample();if(!clean.sockets&&!clean.players&&!clean.rooms)break}
 const result={date:new Date().toISOString(),node:process.version,platform:process.platform,serverPid:proc.pid,transport:'Socket.IO over WebSocket',clients:count,roomCount:1,joinMs,seconds:+((end.time-start.time)/1000).toFixed(3),targetHz:hz,actualHz:+((end.accepted-start.accepted)/count*1000/(end.time-start.time)).toFixed(3),sent,accepted:end.accepted-start.accepted,dropped:end.dropped-start.dropped,receivedFrames:frames-initialFrames,receivedMiB:mb(received-initialRx),clientsWithPeerUpdates:players.filter(p=>p.others>0).length,unexpectedDisconnects:unexpected,avgCpuPercentOneCore:cpu(start,end),peakIntervalCpuPercentOneCore:Math.max(...samples.map(s=>s.cpu)),rssIdleMiB:mb(idle.memory.rss),rssJoinedMiB:mb(start.memory.rss),avgRssMiB:+(samples.reduce((a,s)=>a+s.rssMiB,0)/samples.length).toFixed(2),peakRssMiB:Math.max(...samples.map(s=>s.rssMiB)),peakHeapMiB:Math.max(...samples.map(s=>s.heapMiB)),afterDisconnect:{rooms:clean.rooms,sockets:clean.sockets,players:clean.players,departures:clean.departures},samples};
 console.log({...result,samples:undefined});
 fs.writeFileSync(path.join(__dirname,'loadbot-results.json'),JSON.stringify(result,null,2));
 if(!!clean.rooms||!!clean.players||!!clean.sockets||unexpected||result.clientsWithPeerUpdates!==count||samples.some(s=>s.players!==count))throw Error('load test failed');
}
main().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{
 clearInterval(moveTimer);finished=true;for(const p of players)p.s.disconnect();if(proc.connected)proc.send('close')
});
