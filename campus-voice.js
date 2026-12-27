'use strict';

// One sendrecv audio transceiver per pair. Switching the microphone uses
// replaceTrack, so only the lower connection ID ever has to make an offer.
window.createCampusVoice = function createCampusVoice(button, inform) {
  const links = new Map();
  let socket, self, peers, stream, pending = false, epoch = 0;
  let blocked = false;
  const supported = typeof RTCPeerConnection === 'function';

  function display() {
    button.hidden = !socket;
    button.disabled = pending;
    button.setAttribute('aria-pressed', String(!!stream));
    button.querySelector('span').textContent = pending ? '授权中' : stream ? '关麦' : '开麦';
    button.title = stream ? '停止向同房玩家发送语音' : '开启房间语音';
  }
  function play(audio) {
    audio.play().catch(() => {
      if (!audio.srcObject || blocked) return;
      blocked = true;
      inform('点一下画面即可收听房间语音');
    });
  }
  function unlock() {
    if (!blocked) return;
    blocked = false;
    for (const {audio} of links.values()) if (audio.srcObject) play(audio);
  }
  function remove(id) {
    const link = links.get(id);
    if (!link) return;
    links.delete(id);
    const {pc, audio} = link;
    pc.ontrack = pc.onicecandidate = pc.onconnectionstatechange = null;
    pc.close();
    audio.pause();
    audio.srcObject?.getTracks().forEach(t => t.stop());
    audio.srcObject = null;
    audio.remove();
  }
  function failure(link) {
    if (links.get(link.id) !== link) return;
    remove(link.id);
    inform('部分同学的语音连接失败，可重新进房或切换网络');
  }
  function queue(link, task) {
    link.work = link.work.then(() => {
      if (links.get(link.id) === link) return task();
    }).catch(() => failure(link));
  }
  function send(link, data) {
    if (links.get(link.id) === link && socket?.connected)
      socket.emit('voice:signal', {to: link.id, ...data});
  }
  function attach(link) {
    if (!link.sender) return;
    link.sender.replaceTrack(stream?.getAudioTracks()[0] || null).catch(() => failure(link));
  }
  async function describe(link, description) {
    await link.pc.setLocalDescription(description);
    send(link, {type: description.type, sdp: link.pc.localDescription.sdp});
  }
  function connect(id) {
    const pc = new RTCPeerConnection({
      iceServers: [{urls: 'stun:stun.l.google.com:19302'}]
    });
    const audio = document.createElement('audio');
    audio.autoplay = true;
    audio.hidden = true;
    audio.setAttribute('playsinline', '');
    document.body.append(audio);
    const link = {id, pc, audio, work: Promise.resolve(), candidates: []};
    links.set(id, link);
    pc.onicecandidate = ({candidate}) => {
      if (candidate) send(link, {type: 'ice', candidate: candidate.toJSON()});
    };
    pc.ontrack = ({track}) => {
      if (track.kind !== 'audio') return;
      audio.srcObject = new MediaStream([track]);
      play(audio);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') failure(link);
    };
    if (self < id) {
      link.sender = pc.addTransceiver('audio', {direction: 'sendrecv'}).sender;
      attach(link);
      queue(link, async () => describe(link, await pc.createOffer()));
    }
  }
  function receive({from, type, candidate, sdp}) {
    const link = links.get(from);
    if (!link || !peers.has(from)) return;
    const {pc, candidates} = link;
    queue(link, async () => {
      if (type === 'ice') {
        if (pc.remoteDescription) await pc.addIceCandidate(candidate);
        else if (candidates.length < 48) candidates.push(candidate);
        return;
      }
      if (pc.remoteDescription || type !== (from < self ? 'offer' : 'answer')) return;
      await pc.setRemoteDescription({type, sdp});
      if (type === 'offer') {
        const transceiver = pc.getTransceivers()[0];
        transceiver.direction = 'sendrecv';
        link.sender = transceiver.sender;
        attach(link);
        await describe(link, await pc.createAnswer());
      }
      for (const ice of candidates.splice(0)) await pc.addIceCandidate(ice);
    });
  }
  function sync() {
    if (!socket || !supported) return;
    // Avoid a quadratic number of idle RTCPeerConnections in the public room.
    const wanted = p => p && (peers.size < 8 || stream || p.micOn);
    for (const id of links.keys()) if (!wanted(peers.get(id))) remove(id);
    for (const [id, player] of peers) {
      if (wanted(player) && !links.has(id)) {
        try { connect(id); } catch { remove(id); inform('当前设备无法建立语音连接'); break; }
      }
    }
  }
  function active({id, active}) {
    const peer = peers.get(id);
    if (peer) { peer.micOn = active; sync(); }
  }
  function stop() {
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    if (socket?.connected) socket.emit('voice:active', false);
    for (const link of links.values()) attach(link);
    sync();
    display();
  }
  button.onclick = async () => {
    if (!socket?.connected || pending) return;
    if (stream) { stop(); return; }
    if (!window.isSecureContext) return inform('请使用 HTTPS 或本机 127.0.0.1 开麦');
    if (!supported || !navigator.mediaDevices?.getUserMedia) return inform('当前浏览器不支持语音');
    const token = epoch;
    pending = true;
    display();
    try {
      const input = await navigator.mediaDevices.getUserMedia({
        audio: {echoCancellation: true, noiseSuppression: true, autoGainControl: true},
        video: false
      });
      if (token !== epoch || !socket?.connected) {
        input.getTracks().forEach(t => t.stop());
        return;
      }
      stream = input;
      input.getAudioTracks()[0].onended = () => {
        if (stream === input) { stop(); inform('麦克风已断开'); }
      };
      socket.emit('voice:active', true);
      sync();
      for (const link of links.values()) attach(link);
    } catch (error) {
      if (token !== epoch) return;
      const tips = {
        NotAllowedError: '麦克风权限被拒绝，请在网站设置中允许',
        NotFoundError: '没有找到麦克风，请检查设备',
        NotReadableError: '无法使用麦克风，请检查设备是否被占用'
      };
      inform(tips[error.name] || '开麦失败，请检查麦克风');
    } finally {
      if (token === epoch) { pending = false; display(); }
    }
  };
  function leave() {
    epoch++;
    socket?.off('voice:signal', receive);
    socket?.off('voice:active', active);
    socket = peers = self = null;
    stream?.getTracks().forEach(t => t.stop());
    stream = null;
    for (const id of links.keys()) remove(id);
    pending = blocked = false;
    document.removeEventListener('click', unlock);
    display();
  }
  function join(channel, id, members) {
    socket = channel; self = id; peers = members;
    socket.on('voice:signal', receive);
    socket.on('voice:active', active);
    document.addEventListener('click', unlock);
    display();
    sync();
  }
  window.addEventListener('pagehide', () => { if (stream) stop(); });
  return {join, leave, sync};
};
