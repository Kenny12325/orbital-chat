'use strict';

// Orbital Chat — cliente WebRTC em malha (cada participante conecta com todos).
// Ideal para grupos pequenos (até ~6 pessoas).

const $ = (id) => document.getElementById(id);
const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

let ws = null;
let myId = null;
let myName = '';
let myRoom = '';
const peers = new Map(); // id -> { name, pc, polite, makingOffer, ignoreOffer, state, audioEls:Set }
let micStream = null;
let micMuted = false;
let screenStream = null;
let statsTimer = null;

function toast(text, ms = 5000) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function addSystem(text) {
  const div = document.createElement('div');
  div.className = 'sys';
  div.textContent = text;
  $('messages').appendChild(div);
  scrollMessages();
}

function addChat(name, text, at) {
  const time = new Date(at || Date.now()).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const div = document.createElement('div');
  div.className = 'msg';
  div.innerHTML = `<div class="meta"><strong>${escapeHtml(name)}</strong> · ${time}</div><div class="text">${escapeHtml(text)}</div>`;
  $('messages').appendChild(div);
  scrollMessages();
}

function scrollMessages() {
  const m = $('messages');
  m.scrollTop = m.scrollHeight;
}

function renderPeers() {
  const ul = $('peer-list');
  ul.innerHTML = '';
  const add = (name, state, me) => {
    const li = document.createElement('li');
    const badges = [
      state && state.sharing ? '🖥️' : '',
      state && state.voice ? (state.muted ? '🔇' : '🎙️') : '',
    ].join(' ');
    li.innerHTML = `<span class="avatar">${escapeHtml((name || '?').slice(0, 1).toUpperCase())}</span>
      <span class="pname">${escapeHtml(name)}${me ? ' (você)' : ''}</span>
      <span class="badges">${badges}</span>`;
    ul.appendChild(li);
  };
  add(myName, myState(), true);
  for (const p of peers.values()) add(p.name, p.state, false);
}

function myState() {
  return { voice: !!micStream, muted: micMuted, sharing: !!screenStream };
}

function broadcastState() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'state', state: myState() }));
  }
  renderPeers();
}

// ---------- WebRTC ----------
function createPeer(id, name) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  const peer = {
    name, pc,
    polite: String(myId) > String(id), // desempate para renegociação simultânea
    makingOffer: false,
    ignoreOffer: false,
    state: {},
    audioEls: new Set(),
  };
  peers.set(id, peer);

  pc.onicecandidate = (e) => {
    if (e.candidate) sendSignal(id, { candidate: e.candidate });
  };

  pc.onnegotiationneeded = async () => {
    try {
      peer.makingOffer = true;
      await pc.setLocalDescription();
      sendSignal(id, { description: pc.localDescription });
    } catch (err) {
      console.error('Erro na negociação:', err);
    } finally {
      peer.makingOffer = false;
    }
  };

  pc.ontrack = (e) => {
    const track = e.track;
    if (track.kind === 'video') {
      // Quem encerra a tela é o estado do participante (peer-state) ou a saída dele.
      // `mute` não serve: também dispara quando a rede só engasga.
      peer.screen = e.streams[0];
      refreshStage(id);
    } else if (track.kind === 'audio') {
      const audio = document.createElement('audio');
      audio.autoplay = true;
      audio.srcObject = e.streams[0] || new MediaStream([track]);
      document.body.appendChild(audio);
      peer.audioEls.add(audio);
      const drop = () => { audio.remove(); peer.audioEls.delete(audio); };
      track.onended = drop;
      // removeTrack do outro lado não dispara `ended`, só tira a trilha do stream
      audio.srcObject.addEventListener('removetrack', (ev) => { if (ev.track === track) drop(); });
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') {
      toast(`Sem conexão direta com ${peer.name}. Tentando de novo…`);
      pc.restartIce();
    }
  };

  // Adiciona trilhas locais já ativas (voz/tela) para quem acabou de entrar
  addLocalTracks(pc);
  return peer;
}

function addLocalTracks(pc) {
  if (micStream) for (const t of micStream.getAudioTracks()) pc.addTrack(t, micStream);
  if (screenStream) addScreenTracks(pc);
}

function addScreenTracks(pc) {
  for (const t of screenStream.getTracks()) {
    const sender = pc.addTrack(t, screenStream);
    if (t.kind !== 'video') continue;
    // Teto de bitrate generoso para 1080p60
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = 8_000_000;
    params.encodings[0].maxFramerate = 60;
    sender.setParameters(params).catch((err) => console.warn('Bitrate não aplicado:', err));
  }
}

function removeTracksOfKind(kind, stream) {
  for (const peer of peers.values()) {
    for (const sender of peer.pc.getSenders()) {
      if (sender.track && sender.track.kind === kind && stream.getTracks().includes(sender.track)) {
        peer.pc.removeTrack(sender);
      }
    }
  }
}

function sendSignal(to, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'signal', to, data }));
  }
}

// O WebRTC começa em ~300 kbps e a tela abre borrada (270p) por vários segundos.
// O Chrome aceita uma banda inicial maior pelo SDP; se a rede não aguentar, ele reduz.
function withStartBitrate({ type, sdp }) {
  const hint = 'x-google-start-bitrate=3000';
  const sections = sdp.split(/(?=^m=)/m).map((section) => {
    if (!section.startsWith('m=video')) return section;
    return section.replace(/^a=rtpmap:(\d+) (?:VP8|VP9|H264|AV1)\/90000\r\n/gm, (line, pt) => {
      const hasFmtp = new RegExp(`^a=fmtp:${pt} `, 'm').test(section);
      return hasFmtp ? line : `${line}a=fmtp:${pt} ${hint}\r\n`;
    }).replace(/^(a=fmtp:\d+ (?!apt=|x-google)[^\r\n]*)/gm, `$1;${hint}`);
  });
  return { type, sdp: sections.join('') };
}

async function handleSignal(from, data) {
  let peer = peers.get(from);
  if (!peer) peer = createPeer(from, 'Participante');
  const pc = peer.pc;
  try {
    if (data.description) {
      const offerCollision = data.description.type === 'offer' &&
        (peer.makingOffer || pc.signalingState !== 'stable');
      peer.ignoreOffer = !peer.polite && offerCollision;
      if (peer.ignoreOffer) return;
      await pc.setRemoteDescription(withStartBitrate(data.description));
      if (data.description.type === 'offer') {
        await pc.setLocalDescription();
        sendSignal(from, { description: pc.localDescription });
      }
    } else if (data.candidate) {
      try { await pc.addIceCandidate(data.candidate); }
      catch (err) { if (!peer.ignoreOffer) console.warn('ICE ignorado:', err); }
    }
  } catch (err) {
    console.error('Erro ao processar sinalização:', err);
  }
}

function closePeer(id) {
  const peer = peers.get(id);
  if (!peer) return;
  peer.pc.close();
  for (const a of peer.audioEls) a.remove();
  peers.delete(id);
  refreshStage();
}

// ---------- Tela compartilhada ----------
// Mostra a tela de `preferId` (quem acabou de começar); sem ela, mantém a atual;
// se a atual acabou, passa para outra tela aberta ou esconde o palco.
function refreshStage(preferId) {
  const current = $('stage-video').srcObject;
  const live = [...peers].filter(([, p]) => p.screen);
  const chosen = live.find(([id]) => id === preferId) ||
    live.find(([, p]) => p.screen === current) || live[0];
  if (screenStream && (current === screenStream || !chosen)) showStage(screenStream, 'Sua tela (prévia)');
  else if (chosen) showStage(chosen[1].screen, `Tela de ${chosen[1].name}`);
  else hideStage();
}

function showStage(stream, label) {
  const video = $('stage-video');
  if (video.srcObject === stream && !$('stage').hidden) return;
  video.srcObject = stream;
  $('stage-label').textContent = label;
  $('stage').hidden = false;
  startStats();
}

function hideStage() {
  $('stage').hidden = true;
  $('stage-video').srcObject = null;
  $('stage-stats').textContent = '';
  clearInterval(statsTimer);
}

function startStats() {
  clearInterval(statsTimer);
  let lastFrames = null;
  let lastAt = 0;
  const update = () => {
    const v = $('stage-video');
    if (!v.videoWidth) return;
    const frames = v.getVideoPlaybackQuality().totalVideoFrames;
    const now = performance.now();
    const fps = lastFrames === null ? '' : ` · ${Math.max(0, Math.round((frames - lastFrames) * 1000 / (now - lastAt)))} FPS`;
    lastFrames = frames;
    lastAt = now;
    $('stage-stats').textContent = `${v.videoWidth}×${v.videoHeight}${fps}`;
  };
  update();
  statsTimer = setInterval(update, 2000);
}

async function toggleShare() {
  if (screenStream) { stopShare(); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    toast('Seu navegador não suporta compartilhamento de tela aqui. Use Chrome/Edge no PC, em localhost ou HTTPS.');
    return;
  }
  try {
    screenStream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        // só `ideal`/`max`: getDisplayMedia rejeita `min` e `exact` com TypeError
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 60, max: 60 },
      },
      audio: { restrictOwnAudio: true }, // sem devolver as vozes da própria chamada; áudio da tela/aba quando o navegador oferecer
    });
  } catch (err) {
    screenStream = null;
    toast(err && err.name === 'NotAllowedError'
      ? 'Compartilhamento cancelado ou permissão negada. Clique de novo e escolha a tela/janela para compartilhar.'
      : 'Não foi possível capturar a tela neste navegador/dispositivo.');
    return;
  }

  // Prioriza fluidez (FPS) em vez de resolução quando a rede apertar
  const videoTrack = screenStream.getVideoTracks()[0];
  if (videoTrack) {
    videoTrack.contentHint = 'motion';
    videoTrack.onended = () => stopShare(); // parou pelo botão do navegador
  }

  for (const peer of peers.values()) addScreenTracks(peer.pc);

  refreshStage();
  $('btn-share').textContent = '⏹️ Parar compartilhamento';
  $('btn-share').classList.add('active');
  broadcastState();
}

function stopShare() {
  if (!screenStream) return;
  const stream = screenStream;
  screenStream = null;
  for (const peer of peers.values()) {
    for (const sender of peer.pc.getSenders()) {
      if (sender.track && stream.getTracks().includes(sender.track)) peer.pc.removeTrack(sender);
    }
  }
  for (const t of stream.getTracks()) t.stop();
  refreshStage();
  $('btn-share').textContent = '🖥️ Compartilhar tela';
  $('btn-share').classList.remove('active');
  broadcastState();
}

// ---------- Voz ----------
async function toggleMic() {
  if (!micStream) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      toast('Microfone indisponível aqui. Use localhost ou um site com HTTPS.');
      return;
    }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (err) {
      toast(err && err.name === 'NotAllowedError'
        ? 'Permissão do microfone negada. Libere o microfone nas configurações do navegador e tente de novo.'
        : 'Não foi possível acessar o microfone neste dispositivo.');
      return;
    }
    micMuted = false;
    for (const peer of peers.values()) {
      for (const t of micStream.getAudioTracks()) peer.pc.addTrack(t, micStream);
    }
    updateMicButton();
    broadcastState();
    return;
  }
  micMuted = !micMuted;
  for (const t of micStream.getAudioTracks()) t.enabled = !micMuted;
  updateMicButton();
  broadcastState();
}

function updateMicButton() {
  const btn = $('btn-mic');
  if (!micStream) { btn.textContent = '🎙️ Entrar na voz'; btn.className = 'btn'; }
  else if (micMuted) { btn.textContent = '🔇 Desmutar'; btn.className = 'btn muted'; }
  else { btn.textContent = '🎙️ Mutar'; btn.className = 'btn active'; }
}

// ---------- Entrada / saída ----------
function join() {
  myName = $('input-name').value.trim();
  myRoom = $('input-room').value.trim().toLowerCase();
  const err = $('join-error');
  if (!myName || !myRoom) {
    err.textContent = 'Preencha seu nome e o código da sala.';
    err.hidden = false;
    return;
  }
  err.hidden = true;
  localStorage.setItem('orbital-name', myName);
  localStorage.setItem('orbital-room', myRoom);

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'join', name: myName, room: myRoom }));
  };

  ws.onmessage = async (event) => {
    const msg = JSON.parse(event.data);
    if (msg.type === 'joined') {
      myId = msg.id;
      $('join-screen').hidden = true;
      $('app').hidden = false;
      $('room-title').textContent = `# ${msg.room}`;
      $('conn-status').textContent = 'conectado';
      for (const p of msg.peers) createPeer(p.id, p.name);
      renderPeers();
      broadcastState();
      addSystem(`Você entrou na sala #${msg.room}. Compartilhe o código com seus amigos.`);
    } else if (msg.type === 'peer-joined') {
      createPeer(msg.peer.id, msg.peer.name);
      renderPeers();
      broadcastState(); // para o novato ver nosso estado
      addSystem(`${msg.peer.name} entrou na sala.`);
    } else if (msg.type === 'peer-left') {
      closePeer(msg.id);
      renderPeers();
      addSystem(`${msg.name || 'Alguém'} saiu da sala.`);
    } else if (msg.type === 'peer-state') {
      const peer = peers.get(msg.id);
      if (peer) {
        peer.state = msg.state || {};
        if (!peer.state.sharing && peer.screen) { peer.screen = null; refreshStage(); }
        renderPeers();
      }
    } else if (msg.type === 'chat') {
      addChat(msg.name, msg.text, msg.at);
    } else if (msg.type === 'signal') {
      await handleSignal(msg.from, msg.data);
    }
  };

  ws.onclose = () => { $('conn-status').textContent = 'desconectado'; };
  ws.onerror = () => {
    err.textContent = 'Não foi possível conectar ao servidor. Confira se ele está rodando.';
    err.hidden = false;
  };
}

function leave() {
  stopShare();
  if (micStream) { for (const t of micStream.getTracks()) t.stop(); micStream = null; }
  for (const id of [...peers.keys()]) closePeer(id);
  if (ws) ws.close();
  location.reload();
}

// ---------- Ligações da interface ----------
$('btn-join').addEventListener('click', join);
$('input-room').addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
$('btn-mic').addEventListener('click', toggleMic);
$('btn-share').addEventListener('click', toggleShare);
$('btn-leave').addEventListener('click', leave);
$('btn-fullscreen').addEventListener('click', () => {
  const stage = $('stage');
  if (document.fullscreenElement) document.exitFullscreen();
  else if (stage.requestFullscreen) stage.requestFullscreen();
});
$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text || !ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'chat', text }));
  input.value = '';
});

$('input-name').value = localStorage.getItem('orbital-name') || '';
$('input-room').value = localStorage.getItem('orbital-room') || '';
