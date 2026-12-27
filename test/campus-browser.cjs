'use strict';
// Optional integration check. Run with Playwright available via NODE_PATH.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const fs=require('node:fs');
const {createCampus}=require('../server');

async function observeShots(page){
 await page.evaluate(()=>{
  const {scene,socket,replay}=inspectCampus;
  const add=scene.add;
  window.fx={rockets:0,bursts:0,allocated:0,disposed:0,shots:[],active:()=>scene.children.filter(o=>o.name.startsWith('RPG_')).length};
  scene.add=function(...items){
   for(const o of items){
    if(o.name==='RPG_Rocket')fx.rockets++;
    if(o.name==='RPG_Explosion')fx.bursts++;
    if(o.name.startsWith('RPG_'))for(const child of o.children){
     const resources=[child.geometry,child.material,child.material.map,child.isInstancedMesh&&child];
     for(const res of resources.filter(Boolean)){
      fx.allocated++;
      res.addEventListener('dispose',()=>fx.disposed++);
     }
    }
   }
   return add.apply(this,items);
  };
  // Inject a duplicate immediately after the real network event.
  socket().on('weapon_fired',data=>{fx.shots.push(data.shotId);replay(data)});
 });
}
async function testRPG(a,b){
 for(const page of [a,b])await observeShots(page);
 await b.keyboard.press('f');
 const angle=await a.evaluate(()=>inspectCampus.heading());
 await a.mouse.click(500,340);
 await a.keyboard.press('f');
 for(const p of [a,b])await p.waitForFunction(()=>fx.bursts===1);
 if(process.env.CAMPUS_SHOTS)await a.screenshot({path:require('node:path').join(process.env.CAMPUS_SHOTS,'burst.png')});
 for(const p of [a,b]){
  await p.waitForFunction(()=>!fx.active());
  assert.deepEqual(await p.evaluate(()=>[fx.rockets,fx.bursts,fx.allocated===fx.disposed,fx.shots.length]),[1,1,true,1]);
 }
 assert.equal(await a.evaluate(()=>fx.shots[0]),await b.evaluate(()=>fx.shots[0]));
 assert.equal(await a.evaluate(()=>inspectCampus.heading()),angle);
 await a.mouse.move(390,370);await a.mouse.down({button:'right'});
 await a.mouse.move(510,295,{steps:4});await a.mouse.up({button:'right'});
 assert(Math.abs(await a.evaluate(()=>inspectCampus.heading())-angle)>.45);
 await a.waitForTimeout(1600);
 await a.keyboard.press('f');
 await b.waitForFunction(()=>fx.rockets===2);
 await a.click('#roomTag');await a.click('#weapon_none');await a.click('#roomBack');
 for(const p of [a,b])await p.waitForFunction(()=>!fx.active());
 await b.click('#roomTag');await b.click('#weapon_rpg');await b.click('#roomBack');
 await b.waitForFunction(()=>inspectCampus.localAvatar.weapon);
 if(process.env.CAMPUS_SHOTS)await b.screenshot({path:require('node:path').join(process.env.CAMPUS_SHOTS,'fire-mobile.png')});
 await b.tap('#fireAction');
 await a.waitForFunction(()=>fx.rockets===3);
 await b.click('#roomTag');await b.click('#weapon_none');await b.click('#roomBack');
 for(const p of [a,b])await p.waitForFunction(()=>!fx.active());
 await a.click('#roomTag');await a.click('#weapon_rpg');await a.click('#roomBack');
 await a.mouse.move(510,295);await a.mouse.down({button:'right'});
 await a.mouse.move(390,370,{steps:4});await a.mouse.up({button:'right'});
 console.log('RPG mouse, camera, keyboard, touch, replay, disposal and unequip OK');
}

async function run(){
 const marker='home();resize();tick(performance.now());';
 const html=fs.readFileSync(require.resolve('../index.html'),'utf8').replace(marker,
   'window.inspectCampus={scene,heading:()=>yaw,socket:()=>channel,replay:rpg.receive,animate:rpg.tick,playersById,peers,localAvatar,motion,person,cam,spawn,headLimit,walkAxis,step,resetMotion,collider,startJump,keys,eyeHeight};'+marker);
 const app=createCampus(Buffer.from(html));
 const requests=[],errors=[];
 app.io.on('connection',s=>s.on('room:enter',m=>requests.push(m.nickname)));
 const browser=await chromium.launch({
  channel:process.env.BROWSER_CHANNEL||'msedge',headless:true,
  args:['--enable-unsafe-swiftshader','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']
 });
 try{
  app.server.listen(0,'127.0.0.1');await once(app.server,'listening');
  const url='http://127.0.0.1:'+app.server.address().port;
  async function open(mobile){
   const p=await browser.newPage({locale:'zh-CN',viewport:mobile?{width:390,height:844}:{width:1120,height:720},
     isMobile:mobile,hasTouch:mobile});
   p.setDefaultTimeout(20000);
   p.on('pageerror',err=>{errors.push(err.message);console.error(err.message.slice(0,200))});
   await p.addInitScript(()=>{
    window.rtc=[];window.inputs=[];
    window.RTCPeerConnection=class extends RTCPeerConnection{
      constructor(){super({iceServers:[]});rtc.push(this)}
    };
    const media=navigator.mediaDevices,open=media.getUserMedia.bind(media);
    media.getUserMedia=async opts=>{const input=await open(opts);inputs.push(input);return input};
   });
   await p.goto(url);await p.waitForSelector('#loading',{state:'hidden'});
   return p;
  }
  const a=await open(false),b=await open(true);
  for(const [p,name] of [[a,'苦木'],[b,'测试2']]){
   await p.click('#roomOpen');await p.fill('#nick',name);
   if(p===a){await p.click('#char_thanos');await p.click('#weapon_rpg')}
   await p.click('#roomJoin');await p.waitForSelector('#roomTag',{state:'visible'});
  }
  for(const p of [a,b]){
   await p.waitForFunction(()=>inspectCampus.playersById.size===2);
   const names=await p.evaluate(()=>Array.from(inspectCampus.playersById.values(),v=>
     [v.playerId,v.nickname,v.label.userData.nickname,v.label.parent===v.root]));
   console.log('labels',names);
   assert.deepEqual(names.map(x=>x.slice(1)),[['苦木','苦木',true],['测试2','测试2',true]]);
   assert.notEqual(names[0][0],names[1][0]);
   assert.equal(await p.evaluate(()=>inputs.length),0);
  }
  await a.waitForFunction(()=>inspectCampus.localAvatar.weapon?.parent.name==='RightHand');
  await testRPG(a,b);
  if(process.env.CAMPUS_SHOTS){
   for(const [p,view] of [[a,'desktop'],[b,'mobile']]){
    await p.screenshot({path:require('node:path').join(process.env.CAMPUS_SHOTS,view+'.png')});
   }
  }
  await a.evaluate(()=>{window.peak=0;window.sample=setInterval(()=>{
    peak=Math.max(peak,inspectCampus.localAvatar.root.position.y);
  },10)});
  await b.evaluate(()=>{window.peerPeak=0;window.sample=setInterval(()=>{
    const p=[...inspectCampus.peers.values()][0];if(p?.isJumping)peerPeak=Math.max(peerPeak,p.goal[1]);
  },10)});
  await a.keyboard.press('Space');await a.waitForFunction(()=>peak>0.4&&inspectCampus.motion.onGround);
  await b.waitForFunction(()=>peerPeak>.15);
  console.log('jump',await a.evaluate(()=>peak),await b.evaluate(()=>peerPeak));
  assert.equal(await a.evaluate(()=>inspectCampus.motion.vy),0);
  await a.keyboard.down('c');
  await b.waitForFunction(()=>[...inspectCampus.peers.values()][0].crouching);
  await a.keyboard.up('c');
  await b.waitForFunction(()=>![...inspectCampus.peers.values()][0].crouching);
  const pad=await b.locator('#crouchAction').boundingBox();
  await b.mouse.move(pad.x+25,pad.y+25);await b.mouse.down();
  await a.waitForFunction(()=>[...inspectCampus.peers.values()][0].crouching);
  await b.mouse.up();await b.waitForFunction(()=>!inspectCampus.motion.crouching);await b.tap('#jumpAction');
  await a.waitForFunction(()=>[...inspectCampus.peers.values()][0].isJumping);
  console.log('desktop and mobile movement OK');
  for(const p of [a,b])await p.waitForFunction(()=>rtc[0]?.connectionState==='connected');
  await a.click('#voiceToggle');
  await a.waitForFunction(()=>inputs[0]?.active);
  await b.waitForFunction(async()=>{
   const stats=await rtc[0].getStats();
   return Array.from(stats.values()).some(r=>r.type==='inbound-rtp'&&r.kind==='audio'&&r.totalAudioEnergy>0);
  });
  console.log('received non-silent WebRTC audio');
  await a.click('#voiceToggle');await a.waitForFunction(()=>!inputs[0].active);
  await b.click('#voiceToggle');await b.waitForFunction(()=>inputs[0]?.active);
  await a.waitForFunction(async()=>Array.from((await rtc[0].getStats()).values()).some(
   r=>r.type==='inbound-rtp'&&r.kind==='audio'&&r.totalAudioEnergy>0));
  const before=await b.evaluate(()=>inspectCampus.localAvatar.playerId);
  await b.reload();await b.waitForFunction(()=>window.inspectCampus?.playersById.size===2);
  assert.deepEqual(await b.evaluate(()=>[inspectCampus.localAvatar.playerId,inspectCampus.localAvatar.nickname,inputs.length]),
   [before,'测试2',0]);
  await a.waitForFunction(()=>rtc[0].connectionState==='closed'&&rtc.at(-1).connectionState==='connected');
  await b.click('#roomTag');await b.click('#weapon_rpg');await b.click('#roomBack');
  await b.waitForFunction(()=>!!inspectCampus.localAvatar.weapon);
  await b.tap('#fireAction');
  await a.waitForFunction(()=>fx.rockets===4);
  await b.click('#roomTag');await b.click('#roomLeave');
  await a.waitForFunction(()=>inspectCampus.peers.size===0&&rtc.every(pc=>pc.connectionState==='closed')&&!document.querySelector('audio'));
  await a.waitForFunction(()=>!fx.active()&&fx.allocated===fx.disposed);
  await b.click('#roomOpen');await b.click('#weapon_rpg');await b.click('#roomClose');
  await b.tap('#fireAction');
  await b.waitForFunction(()=>inspectCampus.scene.getObjectByName('RPG_Rocket')!==undefined||
   inspectCampus.scene.getObjectByName('RPG_Explosion')!==undefined);
  await b.click('#roomOpen');await b.click('#weapon_none');await b.click('#roomClose');
  assert.deepEqual(requests,['苦木','测试2','测试2']);
  await b.evaluate(()=>document.getElementById('nick').value='');
  await b.click('#roomQuick');await b.waitForSelector('#roomTag',{state:'visible'});
  assert.match(requests.at(-1),/^玩家\d+$/);
  for(const name of ['NotAllowedError','NotFoundError']){
   await b.evaluate(code=>{navigator.mediaDevices.getUserMedia=async()=>{throw new DOMException('test',code)}},name);
   await b.click('#voiceToggle');
   await b.waitForFunction(()=>!document.querySelector('#voiceToggle').disabled);
   assert.equal(await b.getAttribute('#voiceToggle','aria-pressed'),'false');
  }
  await b.click('#roomTag');await b.click('#roomLeave');
  // Test the same continuous collision path with a 2 cm wall and a long frame.
  const impact=await a.evaluate(()=>{
   const {replay,animate,collider,localAvatar,scene}=inspectCampus;
   const msg={type:'weapon_fired',shotId:'S-700',playerId:localAvatar.playerId,
    weaponId:'weapon_rpg',origin:[0,1,185],direction:[0,0,-1]};
   collider('Test','thin-wall',[-1,179.98,0,1,180,2]);
   replay(msg);animate(performance.now()+250);
   const hit=scene.getObjectByName('RPG_Explosion').position.z;
   animate(performance.now()+1500);
   replay({...msg,shotId:'S-701',direction:[0,1,0]});
   animate(performance.now()+3100);
   const max=scene.getObjectByName('RPG_Explosion').position.y;
   animate(performance.now()+4200);
   replay({...msg,shotId:'S-702',direction:[0,1,0]});
   return {hit,max};
  });
  assert(impact.hit>=180&&impact.hit<180.2&&impact.max>108&&impact.max<=109);
  await a.click('#roomTag');await a.click('#char_nailong');await a.click('#roomBack');
  await a.waitForFunction(()=>!fx.active()&&fx.allocated===fx.disposed);
  console.log('thin wall, range, character switch and room exit OK',impact);
  await a.click('#roomTag');await a.click('#roomLeave');
  const prior=await a.evaluate(()=>fx.rockets);
  await a.click('#roomOpen');await a.click('#weapon_rpg');await a.click('#roomClose');
  await a.mouse.click(460,365);await a.waitForFunction(n=>fx.rockets===n+1,prior);
  await a.waitForFunction(()=>!fx.active()&&fx.allocated===fx.disposed);
  await a.waitForTimeout(1600);await a.keyboard.press('f');
  await a.waitForFunction(n=>fx.rockets===n+2,prior);
  await a.click('#roomOpen');await a.click('#weapon_none');await a.click('#roomClose');
  await a.waitForFunction(()=>!fx.active());
  console.log('offline RPG OK');
  // Isolate the swept head and wall checks in a temporary low doorway.
  const check=await a.evaluate(()=>{
   const {person,motion,collider,step,startJump,keys,eyeHeight}=inspectCampus;
   const {x,z}=person,base=person.y-eyeHeight;
   collider('Test','lintel',[x-3,z-3,base+2.12,x+3,z+3,base+2.3]);
   collider('Test','wall',[x-3,z-1.2,base,x+3,z-1,base+4]);
   startJump();keys.add('KeyW');let height=0;
   for(let i=0;i<65;i++){
    if(i===6)startJump();
    step(1/60);height=Math.max(height,person.y-eyeHeight-base);
   }
   keys.add('KeyC');step(.1);keys.clear();step(.1);
   return {height,onGround:motion.onGround,distance:z-person.z,vy:motion.vy};
  });
  assert(check.height>0&&check.height<=.31&&check.onGround&&check.vy===0);
  assert(check.distance>0&&check.distance<=.72);
  console.log('low door and wall',check);
  assert.deepEqual(errors,[]);
  console.log('voice cleanup, resume and quick join OK');
 }finally{await browser.close();await app.close()}
}
run().catch(error=>{console.error(error);process.exitCode=1});
