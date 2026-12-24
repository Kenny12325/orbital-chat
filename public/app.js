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
const peers = new Map(); // id -> { name, pc, polite, makingOffer, ignoreOffer, state, screen, row, vol, screenVol, audios:Set }
let myPhoto = localStorage.getItem('orbital-photo') || '';
let leaving = false;
let deafened = false;
let audioCtx = null;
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

const icon = (name) => `<svg class="i"><use href="#i-${name}"/></svg>`;

function setButton(id, iconName, label, cls = '') {
  $(id).innerHTML = `${icon(iconName)}<span>${label}</span>`;
  $(id).className = `btn ${cls}`;
}

function addMessage(name, photo, at) {
  const time = new Date(at || Date.now()).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  const div = document.createElement('div');
  div.className = 'msg';
  div.innerHTML = `<span class="avatar"></span><div class="body">
    <div class="meta"><strong>${escapeHtml(name)}</strong>${time}</div></div>`;
  paintAvatar(div.querySelector('.avatar'), name, photo);
  $('messages').appendChild(div);
  return div.querySelector('.body');
}

function addChat(from, name, text, at) {
  const body = addMessage(name, photoOf(from), at);
  const div = document.createElement('div');
  div.className = 'text';
  div.textContent = text;
  body.appendChild(div);
  scrollMessages();
}

// ---------- Foto ----------
const PHOTO_OK = /^data:image\/(webp|jpeg);base64,[A-Za-z0-9+/=]{1,60000}$/;

function photoOf(id) {
  if (id === myId) return myPhoto;
  const peer = peers.get(id);
  return peer && peer.state.photo;
}

function paintAvatar(el, name, photo) {
  const valid = typeof photo === 'string' && PHOTO_OK.test(photo) ? photo : '';
  const key = valid || name;
  if (el._key === key) return;
  el._key = key;
  if (!valid) { el.textContent = (name || '?').slice(0, 1).toUpperCase(); return; }
  const img = new Image();
  img.src = valid;
  img.alt = '';
  el.replaceChildren(img);
}

async function choosePhoto(file) {
  try {
    const bmp = await createImageBitmap(file);
    const side = Math.min(bmp.width, bmp.height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    canvas.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 128, 128);
    let data = canvas.toDataURL('image/webp', 0.75);
    if (!data.startsWith('data:image/webp')) data = canvas.toDataURL('image/jpeg', 0.8); // Safari/Firefox antigos
    myPhoto = data;
    localStorage.setItem('orbital-photo', data);
    paintJoinPhoto();
    if (myId) broadcastState();
  } catch {
    toast('Não consegui abrir essa imagem. Tente um JPG ou PNG.');
  }
}

function paintJoinPhoto() {
  $('btn-photo').innerHTML = '<span class="avatar"></span>';
  paintAvatar($('btn-photo').firstChild, '+', myPhoto);
  if (!myPhoto) $('btn-photo').firstChild.textContent = 'Sua foto';
}

// ---------- Arquivos: direto de um PC para o outro (canal de dados WebRTC) ----------
const FILE_MAX = 1024 ** 3;
const CHUNK = 64 * 1024;
const sharedFiles = new Map(); // id -> File (só a referência; lido do disco ao enviar)
const fileOwners = new Map(); // id -> id atual de quem oferece

function fmtSize(n) {
  if (n < 1024 ** 2) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function fileCard(from, name, file, info) {
  const card = document.createElement('div');
  card.className = 'file';
  card.innerHTML = '<b></b><div class="info"></div>';
  card.firstChild.textContent = file.name;
  card.lastChild.textContent = `${fmtSize(file.size)}${info}`;
  addMessage(name, photoOf(from)).appendChild(card);
  scrollMessages();
  return card;
}

function shareFiles(files) {
  for (const file of files) {
    if (!file.size) { toast(`"${file.name}" está vazio ou é uma pasta.`); continue; }
    if (file.size > FILE_MAX) { toast(`"${file.name}" passa de 1 GB.`); continue; }
    const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    sharedFiles.set(id, file);
    for (const peerId of peers.keys()) offerFile(peerId, id, file);
    fileCard(myId, myName, file, ' · disponível enquanto você estiver na sala');
  }
}

function offerFile(peerId, id, file) {
  sendSignal(peerId, { file: { id, name: file.name, size: file.size } });
}

function offerAllFiles(peerId) {
  for (const [id, file] of sharedFiles) offerFile(peerId, id, file);
}

function receiveOffer(from, peer, raw) {
  const file = { id: String(raw.id), name: String(raw.name).slice(0, 200), size: Number(raw.size) };
  if (!(file.size > 0 && file.size <= FILE_MAX)) return;
  const known = fileOwners.has(file.id);
  fileOwners.set(file.id, from); // quem reconecta volta com outro id
  if (known) return;
  const card = fileCard(from, peer.name, file, '');
  const btn = document.createElement('button');
  btn.className = 'btn';
  btn.textContent = 'Baixar';
  btn.onclick = () => downloadFile(file, card, btn);
  card.appendChild(btn);
}

async function downloadFile(file, card, btn) {
  const info = card.querySelector('.info');
  if (!peers.has(fileOwners.get(file.id))) { info.textContent = 'Quem enviou já saiu da sala.'; return; }
  // Com showSaveFilePicker (Chrome, Edge e app) grava direto no disco; sem ele, junta na RAM.
  let disk = null;
  if (window.showSaveFilePicker) {
    try {
      disk = await (await showSaveFilePicker({ suggestedName: file.name })).createWritable();
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  const peer = peers.get(fileOwners.get(file.id));
  if (!peer) { info.textContent = 'Quem enviou já saiu da sala.'; return; }

  const parts = [];
  const bar = document.createElement('progress');
  bar.max = file.size;
  bar.value = 0;
  btn.hidden = true;
  card.appendChild(bar);
  let got = 0;
  let finished = false;
  let writes = Promise.resolve();
  let lastPaint = 0;
  const start = performance.now();
  const channel = peer.pc.createDataChannel(`file:${file.id}`);
  channel.binaryType = 'arraybuffer';

  const end = async (error) => {
    if (finished) return;
    finished = true;
    clearTimeout(waiting);
    channel.close();
    try {
      await writes;
      if (error) throw error;
      if (disk) await disk.close();
      else {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob(parts));
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      }
      info.textContent = `${fmtSize(file.size)} · baixado`;
    } catch (err) {
      if (disk) disk.abort().catch(() => {});
      info.textContent = `Não terminou: ${err.message}`;
    }
    bar.remove();
    btn.hidden = false;
    btn.textContent = 'Baixar de novo';
  };
  const waiting = setTimeout(() => end(new Error('sem conexão direta com quem enviou')), 20_000);
  channel.onopen = () => clearTimeout(waiting);
  channel.onclose = () => end(new Error('a conexão caiu'));
  channel.onmessage = ({ data }) => {
    got += data.byteLength;
    if (disk) writes = writes.then(() => disk.write(data));
    else parts.push(data);
    const now = performance.now();
    if (now - lastPaint > 250) {
      lastPaint = now;
      bar.value = got;
      info.textContent = `${fmtSize(got)} de ${fmtSize(file.size)} · ${fmtSize(got * 1000 / (now - start))}/s`;
    }
    if (got >= file.size) end();
  };
}

async function sendFile(channel) {
  const file = sharedFiles.get(channel.label.slice(5));
  if (!file) { channel.close(); return; }
  channel.bufferedAmountLowThreshold = 1024 ** 2;
  if (channel.readyState !== 'open') await new Promise((ok) => { channel.onopen = ok; channel.onclose = ok; });
  try {
    for (let at = 0; at < file.size; at += 16 * CHUNK) {
      const block = await file.slice(at, at + 16 * CHUNK).arrayBuffer();
      for (let i = 0; i < block.byteLength; i += CHUNK) {
        if (channel.readyState !== 'open') return;
        channel.send(block.slice(i, i + CHUNK));
      }
      // só lê mais do disco quando a rede escoar
      if (channel.bufferedAmount > 4 * 1024 ** 2) {
        await new Promise((ok) => { channel.onbufferedamountlow = ok; channel.onclose = ok; });
      }
    }
  } catch (err) {
    console.warn('Envio interrompido:', err);
    channel.close();
  }
}

function scrollMessages() {
  const m = $('messages');
  m.scrollTop = m.scrollHeight;
}

// As linhas são reaproveitadas: recriar tudo a cada mudança soltaria o controle de volume na mão.
let myRow = null;
function renderPeers() {
  myRow ??= createRow(myName, true);
  updateRow(myRow, myState());
  for (const p of peers.values()) {
    p.row ??= createRow(p.name, false, p);
    updateRow(p.row, p.state);
  }
}

function createRow(name, me, peer) {
  const li = document.createElement('li');
  li.innerHTML = `<span class="avatar"></span>
    <span class="pname">${escapeHtml(name)}${me ? ' (você)' : ''}</span>
    <span class="badges"></span>`;
  li._name = name;
  if (peer) li.appendChild(volumeControl(peer.vol, name, () => applyVolume(peer)));
  $('peer-list').appendChild(li);
  return li;
}

function updateRow(li, state) {
  paintAvatar(li.querySelector('.avatar'), li._name, state.photo);
  li.querySelector('.badges').innerHTML = [
    state.sharing ? `<span class="live">${icon('screen')}</span>` : '',
    state.voice ? (state.muted ? icon('mic-off') : `<span class="live">${icon('mic')}</span>`) : '',
  ].join('');
}

// ---------- Volume (só muda o que VOCÊ ouve) ----------
const BLAST = 8; // botão "Estourar" = 800%

function loadVolume(name) {
  const saved = parseFloat(localStorage.getItem(`orbital-vol-${name}`));
  return { level: saved >= 0 && saved <= 3 ? saved : 1, muted: false, blast: false };
}

function volumeControl(vol, name, onChange) {
  const box = document.createElement('div');
  box.className = 'volume';
  box.innerHTML = `<button type="button" class="vbtn v-mute"></button>
    <input type="range" min="0" max="300" step="5">
    <output></output>
    <button type="button" class="vbtn v-blast" title="Volume no talo, só para você">Estourar</button>`;
  const [mute, range, out, blast] = box.children;
  range.setAttribute('aria-label', `Volume de ${name}`);
  const paint = () => {
    mute.innerHTML = icon(vol.muted ? 'vol-off' : 'vol');
    mute.title = vol.muted ? `Voltar a ouvir ${name}` : `Silenciar ${name} só para você`;
    mute.classList.toggle('on', vol.muted);
    blast.classList.toggle('on', vol.blast);
    range.value = Math.round(vol.level * 100);
    out.textContent = vol.muted ? 'mudo' : vol.blast ? `${BLAST * 100}%` : `${range.value}%`;
    onChange();
  };
  mute.onclick = () => { vol.muted = !vol.muted; paint(); };
  blast.onclick = () => { vol.blast = !vol.blast; vol.muted = false; paint(); };
  range.oninput = () => {
    vol.level = range.value / 100;
    vol.muted = vol.blast = false;
    localStorage.setItem(`orbital-vol-${name}`, vol.level);
    paint();
  };
  paint();
  return box;
}

function applyVolume(peer) {
  for (const a of peer.audios) {
    const isScreen = a.stream === peer.screen || a.stream.getVideoTracks().length > 0;
    const vol = isScreen ? peer.screenVol : peer.vol;
    const gain = vol.muted || deafened ? 0 : vol.blast ? BLAST : vol.level;
    // Até 100% toca pelo <audio>, que o cancelamento de eco do navegador enxerga.
    // Acima disso o <audio> não chega: só aí entra o amplificador.
    a.el.volume = Math.min(gain, 1);
    a.el.muted = gain === 0 || gain > 1;
    if (gain > 1 && !a.gain) {
      audioCtx ??= new AudioContext();
      a.source = audioCtx.createMediaStreamSource(a.stream);
      a.gain = audioCtx.createGain();
      a.source.connect(a.gain).connect(audioCtx.destination);
    }
    if (a.gain) a.gain.gain.value = gain > 1 ? gain : 0;
    if (gain > 1) audioCtx.resume();
  }
}

function dropAudio(peer, a) {
  a.el.remove();
  if (a.gain) { a.source.disconnect(); a.gain.disconnect(); }
  peer.audios.delete(a);
}

function toggleDeafen() {
  deafened = !deafened;
  for (const p of peers.values()) applyVolume(p);
  setButton('btn-deafen', deafened ? 'vol-off' : 'ear', deafened ? 'Voltar a ouvir' : 'Silenciar todos', deafened ? 'muted' : '');
}

function myState() {
  return { voice: !!micStream, muted: micMuted, sharing: !!screenStream, photo: myPhoto };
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
    vol: loadVolume(name),
    screenVol: loadVolume(`tela de ${name}`),
    audios: new Set(),
  };
  peers.set(id, peer);

  pc.onicecandidate = (e) => {
    if (e.candidate) sendSignal(id, { candidate: e.candidate });
  };

  pc.ondatachannel = (e) => sendFile(e.channel);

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
      const el = document.createElement('audio');
      el.autoplay = true;
      el.srcObject = e.streams[0] || new MediaStream([track]);
      document.body.appendChild(el);
      const a = { el, stream: el.srcObject };
      peer.audios.add(a);
      applyVolume(peer);
      const drop = () => dropAudio(peer, a);
      track.onended = drop;
      // removeTrack do outro lado não dispara `ended`, só tira a trilha do stream
      a.stream.addEventListener('removetrack', (ev) => { if (ev.track === track) drop(); });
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

const BITRATE = { '720-30': 2_500_000, '720-60': 4_000_000, '1080-30': 5_000_000, '1080-60': 8_000_000 };

function quality() {
  const [height, fps] = $('quality').value.split('-').map(Number);
  return { height, fps, bitrate: BITRATE[$('quality').value] };
}

function captureLimits() {
  const { height, fps } = quality();
  // só `ideal`/`max`: getDisplayMedia rejeita `min` e `exact` com TypeError
  return {
    width: { max: height * 16 / 9 },
    height: { max: height },
    frameRate: { ideal: fps, max: fps },
  };
}

function limitSender(sender) {
  const { fps, bitrate } = quality();
  const params = sender.getParameters();
  if (!params.encodings || !params.encodings.length) params.encodings = [{}];
  params.encodings[0].maxBitrate = bitrate;
  params.encodings[0].maxFramerate = fps;
  // a resolução escolhida fica; se a rede ou o PC apertar, quem cede é o FPS
  params.degradationPreference = 'maintain-resolution';
  sender.setParameters(params).catch((err) => console.warn('Qualidade não aplicada:', err));
}

// Vale na hora, sem precisar compartilhar de novo
async function changeQuality() {
  localStorage.setItem('orbital-quality', $('quality').value);
  if (!screenStream) return;
  const track = screenStream.getVideoTracks()[0];
  try { await track.applyConstraints(captureLimits()); } catch (err) { console.warn('Captura não ajustada:', err); }
  for (const peer of peers.values()) {
    for (const sender of peer.pc.getSenders()) if (sender.track === track) limitSender(sender);
  }
}

function addScreenTracks(pc) {
  for (const t of screenStream.getTracks()) {
    const sender = pc.addTrack(t, screenStream);
    if (t.kind === 'video') limitSender(sender);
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
  if (data.file) { receiveOffer(from, peer, data.file); return; }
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
  for (const a of [...peer.audios]) dropAudio(peer, a);
  if (peer.row) peer.row.remove();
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
  else if (chosen) showStage(chosen[1].screen, `Tela de ${chosen[1].name}`, chosen[1]);
  else hideStage();
}

function showStage(stream, label, peer) {
  const video = $('stage-video');
  if (video.srcObject === stream && !$('stage').hidden) return;
  video.srcObject = stream;
  $('stage-label').textContent = label;
  // volume da tela separado do volume da voz
  $('stage-volume').replaceChildren(...(peer
    ? [volumeControl(peer.screenVol, `tela de ${peer.name}`, () => applyVolume(peer))] : []));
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
      video: captureLimits(),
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
  setButton('btn-share', 'screen', 'Parar de compartilhar', 'active');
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
  setButton('btn-share', 'screen', 'Compartilhar tela');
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
  if (micMuted) setButton('btn-mic', 'mic-off', 'Ligar microfone', 'muted');
  else setButton('btn-mic', 'mic', 'Mutar microfone', 'active');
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
  connect();
}

function connect() {
  const err = $('join-error');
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
      $('room-title').textContent = msg.room;
      $('conn-status').textContent = 'conectado';
      for (const p of msg.peers) { createPeer(p.id, p.name); offerAllFiles(p.id); }
      renderPeers();
      broadcastState();
      addSystem(`Você entrou em ${msg.room}. Passe o código para os amigos.`);
    } else if (msg.type === 'peer-joined') {
      createPeer(msg.peer.id, msg.peer.name);
      offerAllFiles(msg.peer.id);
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
      addChat(msg.from, msg.name, msg.text, msg.at);
    } else if (msg.type === 'signal') {
      await handleSignal(msg.from, msg.data);
    }
  };

  ws.onclose = () => {
    if (leaving || !myId) return; // myId vazio = nunca entrou: o erro já aparece na tela inicial
    $('conn-status').textContent = 'reconectando…';
    for (const id of [...peers.keys()]) closePeer(id);
    setTimeout(connect, 2000);
  };
  ws.onerror = () => {
    err.textContent = 'Não foi possível conectar ao servidor. Confira se ele está rodando.';
    err.hidden = false;
  };
}

function leave() {
  leaving = true;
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
$('quality').addEventListener('change', changeQuality);
$('btn-photo').addEventListener('click', () => $('pick-photo').click());
$('peer-list').addEventListener('click', (e) => {
  if (myRow && myRow.querySelector('.avatar').contains(e.target)) $('pick-photo').click();
});
$('pick-photo').addEventListener('change', (e) => { if (e.target.files[0]) choosePhoto(e.target.files[0]); e.target.value = ''; });
$('btn-file').addEventListener('click', () => $('pick-file').click());
$('pick-file').addEventListener('change', (e) => { shareFiles([...e.target.files]); e.target.value = ''; });
window.addEventListener('dragover', (e) => { e.preventDefault(); $('drop').hidden = !myId; });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop').hidden = true; });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  $('drop').hidden = true;
  if (myId) shareFiles([...e.dataTransfer.files]);
});
$('chat-input').addEventListener('paste', (e) => {
  if (e.clipboardData.files.length) { e.preventDefault(); shareFiles([...e.clipboardData.files]); }
});
$('btn-deafen').addEventListener('click', toggleDeafen);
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

// Oferece o app só no Windows, fora do próprio app e se o servidor tiver o arquivo
if (/Windows/.test(navigator.userAgent) && !(window.chrome && window.chrome.webview)) {
  fetch($('download').href, { method: 'HEAD' })
    .then((r) => {
      if (!r.ok) return;
      $('download-size').textContent = `${Math.ceil(r.headers.get('content-length') / 1024)} KB`;
      $('download').hidden = false;
    })
    .catch(() => {});
}

$('input-name').value = localStorage.getItem('orbital-name') || '';
$('input-room').value = localStorage.getItem('orbital-room') || '';
paintJoinPhoto();
const savedQuality = localStorage.getItem('orbital-quality');
if (BITRATE[savedQuality]) $('quality').value = savedQuality;
