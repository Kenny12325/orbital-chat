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
let micGain = null;
let micMuted = false;
let screenStream = null;
let statsTimer = null;
let audioSettings = { micId: '', sinkId: '' };
try { audioSettings = { ...audioSettings, ...JSON.parse(localStorage.getItem('orbital-audio') || '{}') }; } catch {}
function saveAudioSettings() { localStorage.setItem('orbital-audio', JSON.stringify(audioSettings)); }

// Configurações gerais (tela de Configurações): tudo salvo neste aparelho.
const settings = {
  micVol: 100, outVol: 100, masterVol: 100,
  noiseSuppression: true, echoCancellation: true,
  autostart: false, startMinimized: false, closeToTray: false, notifications: true,
  theme: 'dark', zoom: 100,
};
try { Object.assign(settings, JSON.parse(localStorage.getItem('orbital-settings') || '{}')); } catch {}
function saveSettings() { localStorage.setItem('orbital-settings', JSON.stringify(settings)); }
function applyAppearance() {
  document.documentElement.dataset.theme = settings.theme === 'light' ? 'light' : 'dark';
  document.documentElement.style.fontSize = `${15 * settings.zoom / 100}px`;
}
applyAppearance();
function micConstraints() {
  const audio = {
    echoCancellation: settings.echoCancellation,
    noiseSuppression: settings.noiseSuppression,
    autoGainControl: true,
  };
  if (audioSettings.micId) audio.deviceId = { ideal: audioSettings.micId };
  return { audio };
}
async function applySink(el) {
  if (audioSettings.sinkId && el.setSinkId) { try { await el.setSinkId(audioSettings.sinkId); } catch {} }
}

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
    paintUserPanel();
    if (!$('settings-modal').hidden) paintSettings();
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
      // Vídeo e imagem tocam/mostram no próprio chat, sem sair do app.
      if (!disk && /\.(mp4|webm|mov|m4v|png|jpe?g|gif|webp)$/i.test(file.name)) {
        const url = URL.createObjectURL(new Blob(parts));
        const media = /\.(png|jpe?g|gif|webp)$/i.test(file.name)
          ? Object.assign(document.createElement('img'), { className: 'media-img', src: url, alt: file.name })
          : Object.assign(document.createElement('video'), { src: url, controls: true, playsInline: true });
        card.appendChild(media);
      } else if (!disk) {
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
  return { level: saved >= 0 && saved <= 1 ? saved : 1, muted: false };
}

// O controle vai de 0 a 100 na metade esquerda e de 100% a 800% na direita: até o
// normal o ajuste é fino, e do estouro dá para voltar arrastando, sem salto.
const toGain = (pos) => (pos <= 50 ? pos / 50 : BLAST ** ((pos - 50) / 50));
const toPos = (gain) => (gain <= 1 ? gain * 50 : 50 + 50 * Math.log(gain) / Math.log(BLAST));

function volumeControl(vol, name, onChange) {
  const box = document.createElement('div');
  box.className = 'volume';
  box.innerHTML = `<button type="button" class="vbtn v-mute"></button>
    <input type="range" min="0" max="100" step="1">
    <output></output>
    <button type="button" class="vbtn v-blast"></button>`;
  const [mute, range, out, blast] = box.children;
  range.setAttribute('aria-label', `Volume de ${name}`);
  range.title = 'Arraste ou use a roda do mouse';
  const paint = () => {
    const loud = vol.level > 1.005;
    mute.innerHTML = icon(vol.muted ? 'vol-off' : 'vol');
    mute.title = vol.muted ? `Voltar a ouvir ${name}` : `Silenciar ${name} só para você`;
    mute.classList.toggle('on', vol.muted);
    blast.textContent = loud ? 'Normal' : 'Estourar';
    blast.title = loud ? 'Voltar para 100%' : 'Volume no talo, só para você';
    box.classList.toggle('loud', loud && !vol.muted);
    range.value = toPos(vol.level);
    range.style.setProperty('--pos', `${toPos(vol.level)}%`);
    out.textContent = vol.muted ? 'mudo' : `${Math.round(vol.level * 100)}%`;
    range.setAttribute('aria-valuetext', out.textContent);
    onChange();
  };
  const set = (level) => {
    vol.level = level;
    vol.muted = false;
    // o estouro não volta sozinho na próxima vez
    localStorage.setItem(`orbital-vol-${name}`, Math.min(level, 1));
    paint();
  };
  const move = (pos) => set(toGain(Math.abs(pos - 50) < 3 ? 50 : Math.max(0, Math.min(100, pos)))); // encaixa em 100%
  mute.onclick = () => { vol.muted = !vol.muted; paint(); };
  blast.onclick = () => set(vol.level > 1.005 ? 1 : BLAST);
  range.oninput = () => move(Number(range.value));
  box.addEventListener('wheel', (e) => {
    e.preventDefault();
    const step = e.deltaY < 0 ? 5 : -5;
    move(Math.round(toPos(vol.level) / 5) * 5 + step);
  }, { passive: false });
  paint();
  return box;
}

function applyVolume(peer) {
  for (const a of peer.audios) {
    const isScreen = a.stream === peer.screen || a.stream.getVideoTracks().length > 0;
    const vol = isScreen ? peer.screenVol : peer.vol;
    const gain = vol.muted || deafened ? 0 : vol.level * (settings.masterVol / 100) * (settings.outVol / 100);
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
      refreshStage();
    } else if (track.kind === 'audio') {
      const el = document.createElement('audio');
      el.autoplay = true;
      el.srcObject = e.streams[0] || new MediaStream([track]);
      document.body.appendChild(el);
      const a = { el, stream: el.srcObject };
      peer.audios.add(a);
      applySink(el);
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
// Um quadro por tela aberta. Clicar numa delas a deixa grande; clicar de novo volta à grade.
const tiles = new Map(); // id de quem compartilha ('eu' para a própria) -> { el, video, stats, frames, at }
let focusedTile = null;

function refreshStage() {
  const open = new Map();
  for (const [id, p] of peers) if (p.screen) open.set(id, p.screen);
  if (screenStream) open.set('eu', screenStream);

  for (const [id, tile] of tiles) {
    if (open.get(id) !== tile.video.srcObject) { tile.video.srcObject = null; tile.el.remove(); tiles.delete(id); }
  }
  for (const [id, stream] of open) if (!tiles.has(id)) tiles.set(id, createTile(id, stream));

  if (!tiles.has(focusedTile)) focusedTile = null;
  layoutStage();
  clearInterval(statsTimer);
  if (tiles.size) statsTimer = setInterval(updateStats, 2000);
}

function createTile(id, stream) {
  const peer = peers.get(id);
  const el = document.createElement('div');
  el.className = 'tile';
  el.innerHTML = `<video autoplay playsinline muted></video>
    <div class="tile-bar"><span class="tile-name"></span><span class="stats"></span>
      <button type="button" class="vbtn" title="Tela cheia">${icon('full')}</button></div>`;
  const video = el.querySelector('video');
  video.muted = true; // o som sai pelo <audio> do participante
  video.srcObject = stream;
  const label = peer ? peer.name : 'Sua tela';
  el.querySelector('.tile-name').textContent = label;
  const full = el.querySelector('.vbtn');
  // volume da tela separado do volume da voz
  if (peer) full.before(volumeControl(peer.screenVol, `tela de ${peer.name}`, () => applyVolume(peer)));
  full.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen());
  video.onclick = () => {
    if (tiles.size < 2 || document.fullscreenElement) return;
    focusedTile = focusedTile === id ? null : id;
    layoutStage();
  };
  $('stage').appendChild(el);
  return { el, video, stats: el.querySelector('.stats'), frames: null, at: 0 };
}

// Divisão que deixa cada tela (16:9) maior no espaço que sobrou
function bestColumns(n) {
  const { clientWidth: w, clientHeight: h } = $('stage');
  let best = 1;
  let bestWidth = 0;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    const width = Math.min(w / cols, (h / rows - 40) * 16 / 9); // 40 = barra com nome e volume
    if (width > bestWidth) { bestWidth = width; best = cols; }
  }
  return best;
}

function layoutStage() {
  const stage = $('stage');
  stage.hidden = tiles.size === 0;
  stage.classList.toggle('focused', focusedTile !== null);
  stage.style.setProperty('--cols', bestColumns(tiles.size));
  stage.style.setProperty('--side', Math.max(1, tiles.size - 1));
  for (const [id, tile] of tiles) {
    tile.el.classList.toggle('big', id === focusedTile);
    tile.video.title = tiles.size < 2 ? '' : id === focusedTile ? 'Clique para voltar à grade' : 'Clique para ampliar';
  }
}

function updateStats() {
  for (const tile of tiles.values()) {
    if (!tile.video.videoWidth) continue;
    const frames = tile.video.getVideoPlaybackQuality().totalVideoFrames;
    const now = performance.now();
    const fps = tile.frames === null ? '' : ` · ${Math.max(0, Math.round((frames - tile.frames) * 1000 / (now - tile.at)))} FPS`;
    tile.frames = frames;
    tile.at = now;
    tile.stats.textContent = `${tile.video.videoWidth}×${tile.video.videoHeight}${fps}`;
  }
}

// ---------- Captura nativa (app Tauri) ----------
// O Rust captura a tela/janela e emite quadros JPEG; aqui desenhamos num
// canvas e usamos canvas.captureStream() como trilha WebRTC.
let nativeCapture = null; // { canvas, ctx, unlisten }

async function openCapturePicker() {
  const modal = $('capture-modal');
  const grid = $('capture-grid');
  grid.innerHTML = '<p class="hint">Procurando telas e janelas…</p>';
  modal.hidden = false;
  let sources;
  try {
    sources = await window.__TAURI__.core.invoke('list_capture_sources');
  } catch {
    grid.innerHTML = '<p class="hint">Não foi possível listar telas e janelas.</p>';
    return;
  }
  grid.innerHTML = '';
  for (const s of sources) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'capture-item';
    btn.innerHTML = `${s.thumbnail ? `<img alt="" src="data:image/jpeg;base64,${s.thumbnail}">` : '<img alt="">'}
      <span class="cap-name">${escapeHtml(s.name)}</span>
      <span class="cap-meta">${s.kind === 'monitor' ? 'Tela' : 'Janela'} · ${s.width}×${s.height}</span>`;
    btn.addEventListener('click', () => { modal.hidden = true; startNativeShare(s); });
    grid.appendChild(btn);
  }
  if (!sources.length) grid.innerHTML = '<p class="hint">Nenhuma tela ou janela capturável encontrada.</p>';
}

async function startNativeShare(source) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(source.width || 1920, 1920);
  canvas.height = Math.round(canvas.width * (source.height || 1080) / (source.width || 1920));
  const ctx = canvas.getContext('2d');
  const img = new Image();
  let drawing = false;
  const unlisten = await window.__TAURI__.event.listen('native-frame', (event) => {
    if (drawing) return; // descarta quadro se o anterior ainda desenha
    drawing = true;
    img.onload = () => { ctx.drawImage(img, 0, 0, canvas.width, canvas.height); drawing = false; };
    img.onerror = () => { drawing = false; };
    img.src = `data:image/jpeg;base64,${event.payload.jpeg}`;
  });
  try {
    await window.__TAURI__.core.invoke('start_native_capture', { sourceId: source.id, fps: 30 });
  } catch {
    unlisten();
    toast('Não foi possível iniciar a captura nativa desta tela/janela.');
    return;
  }
  nativeCapture = { canvas, unlisten };
  screenStream = canvas.captureStream(30);
  const videoTrack = screenStream.getVideoTracks()[0];
  if (videoTrack) videoTrack.contentHint = 'motion';
  for (const peer of peers.values()) addScreenTracks(peer.pc);
  refreshStage();
  setButton('btn-share', 'screen', 'Parar de compartilhar', 'active');
  broadcastState();
}

function stopNativeCapture() {
  if (!nativeCapture) return;
  nativeCapture.unlisten();
  nativeCapture = null;
  window.__TAURI__.core.invoke('stop_native_capture').catch(() => {});
}

async function toggleShare() {
  if (screenStream) { stopShare(); return; }
  if (isTauri()) { openCapturePicker(); return; }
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
  stopNativeCapture();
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
function stopMicStream() {
  if (!micStream) return;
  for (const t of micStream.getTracks()) t.stop();
  if (micStream._raw) for (const t of micStream._raw.getTracks()) t.stop();
  micStream = null;
  micGain = null;
}
async function restartMic() {
  if (!micStream) return;
  const wasMuted = micMuted;
  stopMicStream();
  await startMic();
  if (wasMuted && micStream) {
    micMuted = true;
    for (const t of micStream.getAudioTracks()) t.enabled = false;
    updateMicButton();
    broadcastState();
  }
}
async function startMic() {
  if (micStream) return true;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('Microfone indisponível aqui. Use localhost ou um site com HTTPS.');
    return false;
  }
  let rawMic;
  try {
    rawMic = await navigator.mediaDevices.getUserMedia(micConstraints());
  } catch (err) {
    toast(err && err.name === 'NotAllowedError'
      ? 'Permissão do microfone negada. Libere o microfone nas configurações e tente de novo.'
      : 'Não foi possível acessar o microfone neste dispositivo.');
    return false;
  }
  // Volume do microfone: passa por um ganho ajustável antes de enviar.
  try {
    audioCtx ??= new AudioContext();
    const src = audioCtx.createMediaStreamSource(rawMic);
    micGain = audioCtx.createGain();
    micGain.gain.value = settings.micVol / 100;
    const dest = audioCtx.createMediaStreamDestination();
    src.connect(micGain).connect(dest);
    micStream = dest.stream;
    micStream._raw = rawMic;
  } catch { micStream = rawMic; }
  micMuted = false;
  for (const peer of peers.values()) {
    for (const t of micStream.getAudioTracks()) peer.pc.addTrack(t, micStream);
  }
  updateMicButton();
  broadcastState();
  return true;
}

async function toggleMic() {
  if (!micStream) { await startMic(); return; }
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
  localStorage.setItem('orbital-login', '1');
  localStorage.setItem('orbital-room', myRoom);
  connect();
}

const isTauri = () => !!(window.__TAURI__ && window.__TAURI__.core);

function connect() {
  const err = $('join-error');
  // No app Tauri a página não vem de um servidor: conecta no servidor de
  // sinalização embutido (ou no endereço salvo em orbital-server).
  const saved = localStorage.getItem('orbital-server');
  const url = saved || (isTauri() || location.protocol === 'file:'
    ? 'ws://localhost:3000'
    : `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws = new WebSocket(url);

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
      paintUserPanel();
      addSystem(`Você entrou em ${msg.room}. Passe o código para os amigos.`);
      startMic(); // voz embutida: entra na sala já falando, mute continua no botão
    } else if (msg.type === 'peer-joined') {
      createPeer(msg.peer.id, msg.peer.name);
      offerAllFiles(msg.peer.id);
      renderPeers();
      broadcastState(); // para o novato ver nosso estado
      addSystem(`${msg.peer.name} entrou na sala.`);
      if (settings.notifications && 'Notification' in window && Notification.permission === 'granted' && document.hidden) {
        try { new Notification('Orbital Chat', { body: `${msg.peer.name} entrou na sala ${myRoom}.` }); } catch {}
      }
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
  if (micStream) { stopMicStream(); }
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
$('btn-capture-close').addEventListener('click', () => { $('capture-modal').hidden = true; });
$('capture-modal').addEventListener('click', (e) => { if (e.target === $('capture-modal')) $('capture-modal').hidden = true; });
$('btn-leave').addEventListener('click', leave);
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
  const links = document.querySelectorAll('.download');
  fetch(links[0].href, { method: 'HEAD' })
    .then((r) => {
      if (!r.ok) return;
      for (const link of links) {
        const size = r.headers.get('content-length');
        link.querySelector('span').textContent = size ? ` (${Math.ceil(size / 1024)} KB)` : '';
        link.hidden = false;
      }
    })
    .catch(() => {});
}

$('input-name').value = localStorage.getItem('orbital-name') || '';
$('input-room').value = localStorage.getItem('orbital-room') || '';
new ResizeObserver(() => { if (tiles.size) layoutStage(); }).observe($('stage'));
paintJoinPhoto();
const savedQuality = localStorage.getItem('orbital-quality');
if (BITRATE[savedQuality]) $('quality').value = savedQuality;

// ---------- Login básico salvo + configurações de áudio ----------
function paintUserPanel() {
  const label = $('my-name-label');
  if (label) label.textContent = myName || localStorage.getItem('orbital-name') || '';
  const av = $('my-avatar');
  if (av) paintAvatar(av, myName || localStorage.getItem('orbital-name') || '?', myPhoto);
}

function refreshSavedLogin() {
  const name = localStorage.getItem('orbital-name') || '';
  const has = !!name && localStorage.getItem('orbital-login') === '1';
  $('saved-login').hidden = !has;
  $('btn-switch-account').hidden = !has;
  if (has) $('saved-login').textContent = `Login salvo como ${name}. É só entrar.`;
  paintUserPanel();
}

function switchAccount() {
  localStorage.removeItem('orbital-login');
  localStorage.removeItem('orbital-name');
  localStorage.removeItem('orbital-photo');
  myPhoto = '';
  $('input-name').value = '';
  paintJoinPhoto();
  refreshSavedLogin();
  $('input-name').focus();
}

let meterStream = null;
let meterRaf = 0;
async function startMicMeter() {
  stopMicMeter();
  try {
    meterStream = (micStream && (micStream._raw || micStream)) || await navigator.mediaDevices.getUserMedia(micConstraints());
    audioCtx ??= new AudioContext();
    const src = audioCtx.createMediaStreamSource(meterStream);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    const tick = () => {
      analyser.getByteTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v - 128) / 128);
      $('mic-meter').style.width = `${Math.min(100, Math.round(peak * 160))}%`;
      meterRaf = requestAnimationFrame(tick);
    };
    tick();
    meterStream._src = src;
  } catch {
    $('mic-meter').style.width = '0%';
  }
}
function stopMicMeter() {
  cancelAnimationFrame(meterRaf);
  if (meterStream && meterStream !== micStream && !(micStream && meterStream === micStream._raw)) for (const t of meterStream.getTracks()) t.stop();
  meterStream = null;
  const bar = $('mic-meter');
  if (bar) bar.style.width = '0%';
}

async function fillDeviceSelects() {
  const micSel = $('set-mic');
  const sinkSel = $('set-sink');
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch {}
  const fill = (sel, kind, current, fallback) => {
    sel.innerHTML = '<option value="">Padrão do sistema</option>';
    devices.filter((d) => d.kind === kind).forEach((d, i) => {
      const opt = document.createElement('option');
      opt.value = d.deviceId;
      opt.textContent = d.label || `${fallback} ${i + 1}`;
      sel.appendChild(opt);
    });
    sel.value = [...sel.options].some((o) => o.value === current) ? current : '';
  };
  fill(micSel, 'audioinput', audioSettings.micId, 'Microfone');
  fill(sinkSel, 'audiooutput', audioSettings.sinkId, 'Saída');
  const sinkOk = 'setSinkId' in HTMLMediaElement.prototype;
  sinkSel.disabled = !sinkOk;
  $('sink-note').textContent = sinkOk
    ? 'A saída escolhida vale para as vozes e telas da sala.'
    : 'Este navegador não permite escolher a saída; vale o padrão do sistema.';
}

function paintSettings() {
  const set = (id, v) => { const el = $(id); if (el) el.value = v; };
  const check = (id, v) => { const el = $(id); if (el) el.checked = !!v; };
  const out = (id, v) => { const el = $(id); if (el) el.textContent = `${v}%`; };
  set('set-mic-vol', settings.micVol); out('set-mic-vol-out', settings.micVol);
  set('set-out-vol', settings.outVol); out('set-out-vol-out', settings.outVol);
  set('set-master-vol', settings.masterVol); out('set-master-vol-out', settings.masterVol);
  check('set-noise', settings.noiseSuppression);
  check('set-echo', settings.echoCancellation);
  check('set-autostart', settings.autostart);
  check('set-start-min', settings.startMinimized);
  check('set-close-tray', settings.closeToTray);
  check('set-notifications', settings.notifications);
  set('set-theme', settings.theme);
  set('set-zoom', settings.zoom); out('set-zoom-out', settings.zoom);
  set('set-quality', $('quality').value);
  set('set-name', myName || localStorage.getItem('orbital-name') || '');
  const av = $('set-avatar');
  if (av) paintAvatar(av, myName || localStorage.getItem('orbital-name') || '?', myPhoto);
  const note = $('autostart-note');
  if (note) note.textContent = isTauri()
    ? 'No app instalado, abre o Orbital junto com o Windows.'
    : 'Vale no app instalado (Windows); aqui a escolha fica salva.';
  // Volume por pessoa
  const box = $('set-people-volumes');
  if (box) {
    box.innerHTML = '';
    if (!peers.size) {
      box.innerHTML = '<p class="hint">Entre numa sala para ajustar o volume de cada pessoa. Os controles também ficam na lista de membros.</p>';
    }
    for (const peer of peers.values()) {
      const label = document.createElement('label');
      label.className = 'set-row';
      const pct = Math.round(Math.min(peer.vol.level, 2) * 100);
      label.innerHTML = `<span></span><input type="range" min="0" max="200" step="1">`;
      label.querySelector('span').textContent = `Volume de ${peer.name} — ${pct}%`;
      const range = label.querySelector('input');
      range.value = pct;
      range.addEventListener('input', () => {
        peer.vol.level = Number(range.value) / 100;
        peer.vol.muted = false;
        localStorage.setItem(`orbital-vol-${peer.name}`, Math.min(peer.vol.level, 1));
        label.querySelector('span').textContent = `Volume de ${peer.name} — ${range.value}%`;
        applyVolume(peer);
        renderPeers();
      });
      box.appendChild(label);
    }
  }
}

async function openSettings() {
  $('settings-modal').hidden = false;
  paintSettings();
  await fillDeviceSelects();
  paintSettings();
  startMicMeter();
}
function closeSettings() {
  $('settings-modal').hidden = true;
  stopMicMeter();
}

$('btn-settings').addEventListener('click', openSettings);
const sideBtn = $('btn-settings-side');
if (sideBtn) sideBtn.addEventListener('click', openSettings);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSettings(); });

// Ligações da tela de configurações: cada escolha salva na hora.
function bindRange(id, outId, apply) {
  const el = $(id);
  if (!el) return;
  el.addEventListener('input', () => {
    const v = Number(el.value);
    const o = $(outId);
    if (o) o.textContent = `${v}%`;
    apply(v);
    saveSettings();
  });
}
bindRange('set-mic-vol', 'set-mic-vol-out', (v) => {
  settings.micVol = v;
  if (micGain) micGain.gain.value = v / 100;
});
bindRange('set-out-vol', 'set-out-vol-out', (v) => {
  settings.outVol = v;
  for (const peer of peers.values()) applyVolume(peer);
});
bindRange('set-master-vol', 'set-master-vol-out', (v) => {
  settings.masterVol = v;
  for (const peer of peers.values()) applyVolume(peer);
});
bindRange('set-zoom', 'set-zoom-out', (v) => { settings.zoom = v; applyAppearance(); });
function bindSwitch(id, apply) {
  const el = $(id);
  if (!el) return;
  el.addEventListener('change', () => { apply(el.checked); saveSettings(); });
}
bindSwitch('set-noise', (v) => { settings.noiseSuppression = v; restartMic(); });
bindSwitch('set-echo', (v) => { settings.echoCancellation = v; restartMic(); });
bindSwitch('set-start-min', (v) => { settings.startMinimized = v; });
bindSwitch('set-close-tray', (v) => { settings.closeToTray = v; });
bindSwitch('set-notifications', (v) => {
  settings.notifications = v;
  if (v && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
});
bindSwitch('set-autostart', async (v) => {
  settings.autostart = v;
  saveSettings();
  if (isTauri()) {
    try {
      await window.__TAURI__.core.invoke('set_autostart', { enabled: v });
      toast(v ? 'O Orbital vai iniciar com o computador.' : 'O Orbital não vai mais iniciar com o computador.');
    } catch {
      toast('Escolha salva. O iniciar com o Windows entra no build do app (plugin de autostart).');
    }
  } else {
    toast('Escolha salva. Iniciar com o computador vale no app instalado.');
  }
});
const themeSel = $('set-theme');
if (themeSel) themeSel.addEventListener('change', () => {
  settings.theme = themeSel.value;
  saveSettings();
  applyAppearance();
});
const qualitySel = $('set-quality');
if (qualitySel) qualitySel.addEventListener('change', () => {
  $('quality').value = qualitySel.value;
  changeQuality();
});
$('quality').addEventListener('change', () => { if (qualitySel) qualitySel.value = $('quality').value; });
const photoBtn = $('btn-set-photo');
if (photoBtn) photoBtn.addEventListener('click', () => $('pick-photo').click());
const saveNameBtn = $('btn-set-save-name');
if (saveNameBtn) saveNameBtn.addEventListener('click', () => {
  const name = $('set-name').value.trim();
  if (!name) { toast('Escreva um nome para salvar.'); return; }
  myName = name;
  localStorage.setItem('orbital-name', name);
  localStorage.setItem('orbital-login', '1');
  $('input-name').value = name;
  paintUserPanel();
  paintSettings();
  refreshSavedLogin();
  if (myId) { renderPeers(); broadcastState(); }
  toast('Nome salvo. Vale na próxima entrada também.');
});
$('btn-settings-close').addEventListener('click', closeSettings);
$('settings-modal').addEventListener('click', (e) => { if (e.target === $('settings-modal')) closeSettings(); });
$('btn-switch-account').addEventListener('click', switchAccount);
$('btn-logout').addEventListener('click', () => { closeSettings(); switchAccount(); if (myId) leave(); });
$('set-mic').addEventListener('change', async (e) => {
  audioSettings.micId = e.target.value;
  saveAudioSettings();
  await restartMic(); // troca o microfone ao vivo, mantendo o estado de mute
  startMicMeter();
  fillDeviceSelects();
});
$('set-sink').addEventListener('change', async (e) => {
  audioSettings.sinkId = e.target.value;
  saveAudioSettings();
  for (const peer of peers.values()) for (const a of peer.audios) applySink(a.el);
});
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    if (!$('settings-modal').hidden) fillDeviceSelects();
  });
}
refreshSavedLogin();
