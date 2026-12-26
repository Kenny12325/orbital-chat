'use strict';

// Chamada: malha WebRTC (cada pessoa conecta com todas), voz, telas, volume e arquivos diretos.
// Ideal para grupos pequenos (até ~6 pessoas). A interface fica em app.js.

const iceServers = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];
let relay = null; // retransmissor do servidor, para quando não há caminho direto

let myId = null; // id desta conexão no servidor
const peers = new Map(); // id -> { key, name, pc, state, screen, vol, screenVol, audios:Set, ... }
let deafened = false;
let audioCtx = null;
let micStream = null; // o que os outros recebem
let micRaw = null; // o microfone em si; difere de micStream quando há ajuste de volume
let micGain = null;
let micMuted = false;
let mutedByDeafen = false;
let screenStream = null;
let statsTimer = null;

// ---------- Arquivos: direto de um PC para o outro (canal de dados WebRTC) ----------
const FILE_MAX = 1024 ** 3;
const CHUNK = 64 * 1024;
const sharedFiles = new Map(); // id -> File (só a referência; lido do disco ao enviar)
const fileOwners = new Map(); // id -> id atual de quem oferece

function fmtSize(n) {
  if (n < 1024 ** 2) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function fileCard(author, file, info) {
  const card = document.createElement('div');
  card.className = 'file';
  card.innerHTML = '<b></b><div class="info"></div>';
  card.firstChild.textContent = file.name;
  card.lastChild.textContent = `${fmtSize(file.size)}${info}`;
  addCallCard(author, card);
  return card;
}

function shareFiles(files) {
  for (const file of files) {
    if (!file.size) { toast(`"${file.name}" está vazio ou é uma pasta.`); continue; }
    if (file.size > FILE_MAX) { toast(`"${file.name}" passa de 1 GB.`); continue; }
    const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    sharedFiles.set(id, file);
    for (const peerId of peers.keys()) offerFile(peerId, id, file);
    fileCard(myKey(), file, ' · disponível enquanto você estiver na chamada');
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
  const card = fileCard(peer.key, file, '');
  const btn = document.createElement('button');
  btn.className = 'btn';
  btn.textContent = 'Baixar';
  btn.onclick = () => downloadFile(file, card, btn);
  card.appendChild(btn);
}

async function downloadFile(file, card, btn) {
  const info = card.querySelector('.info');
  const gone = 'Quem enviou já saiu da chamada.';
  if (!peers.has(fileOwners.get(file.id))) { info.textContent = gone; return; }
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
  if (!peer) { info.textContent = gone; return; }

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

// ---------- Volume (só muda o que VOCÊ ouve) ----------
const BLAST = 8; // botão "Estourar" = 800%

function loadVolume(id) {
  const saved = parseFloat(localStorage.getItem(`orbital-vol-${id}`));
  return { id, level: saved >= 0 && saved <= 1 ? saved : 1, muted: false };
}

// O controle vai de 0 a 100 na metade esquerda e de 100% a 800% na direita: até o
// normal o ajuste é fino, e do estouro dá para voltar arrastando, sem salto.
const toGain = (pos) => (pos <= 50 ? pos / 50 : BLAST ** ((pos - 50) / 50));
const toPos = (gain) => (gain <= 1 ? gain * 50 : 50 + 50 * Math.log(gain) / Math.log(BLAST));

function volumeControl(vol, label, onChange) {
  const box = document.createElement('div');
  box.className = 'volume';
  box.innerHTML = `<div class="volume-top"><span></span><output></output></div>
    <input type="range" min="0" max="100" step="1">
    <div class="volume-actions"><button type="button" class="btn small v-mute"></button><button type="button" class="btn small v-blast"></button></div>`;
  const [out, range, mute, blast] = ['output', 'input', '.v-mute', '.v-blast'].map((s) => box.querySelector(s));
  box.querySelector('span').textContent = label;
  range.setAttribute('aria-label', label);
  range.title = 'Arraste ou use a roda do mouse';
  const paint = () => {
    const loud = vol.level > 1.005;
    mute.textContent = vol.muted ? 'Voltar a ouvir' : 'Silenciar';
    mute.classList.toggle('danger', vol.muted);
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
    localStorage.setItem(`orbital-vol-${vol.id}`, Math.min(level, 1));
    paint();
  };
  const move = (pos) => set(toGain(Math.abs(pos - 50) < 3 ? 50 : Math.max(0, Math.min(100, pos)))); // encaixa em 100%
  mute.onclick = () => { vol.muted = !vol.muted; paint(); };
  blast.onclick = () => set(vol.level > 1.005 ? 1 : BLAST);
  range.oninput = () => move(Number(range.value));
  box.addEventListener('wheel', (e) => {
    e.preventDefault();
    move(Math.round(toPos(vol.level) / 5) * 5 + (e.deltaY < 0 ? 5 : -5));
  }, { passive: false });
  paint();
  return box;
}

const isScreenAudio = (peer, a) => a.stream === peer.screen || a.stream.getVideoTracks().length > 0;

/// Voz por perto (opção do jogo): apelido da conta -> 0 a 1; null = desligada. Só vale para a voz, nunca para a tela.
let nearby = null;
const nearLevel = (peer) => nearby?.get(orbId(peer.key)) ?? 1; // quem não está no jogo fica normal

function applyVolume(peer) {
  for (const a of peer.audios) {
    const screen = isScreenAudio(peer, a);
    const vol = screen ? peer.screenVol : peer.vol;
    const gain = vol.muted || deafened ? 0 : vol.level * (screen ? 1 : nearLevel(peer)) * prefs.outVol / 100;
    // Até 100% toca pelo <audio>, que o cancelamento de eco do navegador enxerga.
    // Acima disso o <audio> não chega: só aí entra o amplificador.
    a.el.volume = Math.min(gain, 1);
    a.el.muted = gain === 0 || gain > 1;
    if (gain > 1 && !a.gain) {
      a.gain = audio().createGain();
      source(a).connect(a.gain).connect(audioCtx.destination);
    }
    if (a.gain) a.gain.gain.value = gain > 1 ? gain : 0;
    if (gain > 1) audioCtx.resume();
  }
}

function applyVolumes() {
  for (const peer of peers.values()) applyVolume(peer);
}

function audio() {
  if (!audioCtx) { audioCtx = new AudioContext(); applySink(audioCtx); }
  return audioCtx;
}

/// Fone escolhido nas configurações; se ele foi desligado, fica a saída padrão.
function applySink(target) {
  if (target.setSinkId && (prefs.sink || target.sinkId)) target.setSinkId(prefs.sink).catch(() => {});
}

function applySinks() {
  if (audioCtx) applySink(audioCtx);
  for (const peer of peers.values()) for (const a of peer.audios) applySink(a.el);
}

function source(a) {
  a.source ??= audio().createMediaStreamSource(a.stream);
  return a.source;
}

function dropAudio(peer, a) {
  a.el.remove();
  if (a.source) a.source.disconnect();
  if (a.gain) a.gain.disconnect();
  peer.audios.delete(a);
}

/// Como no Discord: ensurdecer também fecha o microfone; voltar a ouvir reabre se foi isso que fechou.
function toggleDeafen() {
  deafened = !deafened;
  applyVolumes();
  if (deafened && micStream && !micMuted) { mutedByDeafen = true; setMuted(true); }
  else if (!deafened && mutedByDeafen) setMuted(false);
  if (!deafened) mutedByDeafen = false;
  broadcastState();
}

// ---------- Quem está falando ----------
const speaking = new Set(); // ids de conexão
const meters = new WeakMap(); // áudio -> AnalyserNode
let myMeter = null;

function level(meter) {
  const data = new Uint8Array(meter.fftSize);
  meter.getByteTimeDomainData(data);
  let sum = 0;
  for (const v of data) sum += (v - 128) ** 2;
  return Math.sqrt(sum / data.length);
}

function meterFor(node) {
  const meter = audioCtx.createAnalyser();
  meter.fftSize = 512;
  node.connect(meter);
  return meter;
}

const lastHeard = new Map();
setInterval(() => {
  if (!micStream && !peers.size) { if (speaking.size) { speaking.clear(); paintSpeaking(); } return; }
  const now = performance.now();
  const hear = (id, meter) => { if (level(meter) > 2.2) lastHeard.set(id, now); };
  if (micStream && !micMuted) {
    myMeter ??= meterFor(audio().createMediaStreamSource(micStream));
    hear(myId, myMeter);
  }
  for (const [id, peer] of peers) {
    for (const a of peer.audios) {
      if (isScreenAudio(peer, a) || peer.state.muted) continue;
      if (!meters.has(a)) meters.set(a, (source(a), meterFor(a.source)));
      hear(id, meters.get(a));
    }
  }
  let changed = false;
  for (const id of [myId, ...peers.keys(), ...speaking]) {
    const on = now - (lastHeard.get(id) ?? -1e9) < 250 && (id === myId ? !!micStream && !micMuted : peers.has(id));
    if (on !== speaking.has(id)) { changed = true; if (on) speaking.add(id); else speaking.delete(id); }
  }
  if (changed) paintSpeaking();
}, 120);

// ---------- WebRTC ----------
function myState() {
  return { voice: !!micStream, muted: micMuted, sharing: !!screenStream, deaf: deafened, ...extraState() };
}

function broadcastState() {
  if (inCall()) send({ type: 'state', state: myState() });
  callChanged();
}

function createPeer({ id, name, who }) {
  closePeer(id);
  const pc = new RTCPeerConnection({ iceServers: relay ? [...iceServers, relay] : iceServers });
  const peer = {
    id, name, pc,
    key: who || id,
    polite: String(myId) > String(id), // desempate para renegociação simultânea
    makingOffer: false,
    ignoreOffer: false,
    state: {},
    vol: loadVolume(who || name),
    screenVol: loadVolume(`tela de ${who || name}`),
    audios: new Set(),
    signals: Promise.resolve(),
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
      toast(`Sem conexão com ${peerName(peer)}. Tentando de novo…`);
      pc.restartIce();
    }
  };

  // Trilhas locais já ativas (voz/tela) para quem acabou de entrar
  if (micStream) for (const t of micStream.getAudioTracks()) pc.addTrack(t, micStream);
  if (screenStream) { addScreenTracks(peer); limitScreens(); } // mais um para dividir a subida
  offerAllFiles(id);
  return peer;
}

function peerState(id, state) {
  const peer = peers.get(id);
  if (!peer) return;
  peer.state = state || {};
  if (!peer.state.sharing && peer.screen) { peer.screen = null; refreshStage(); }
  callChanged();
}

const BITRATE = { '720-30': 2_500_000, '720-60': 4_000_000, '1080-30': 5_000_000, '1080-60': 12_000_000 };
const UPLOAD = 14_000_000; // subida total que a tela pode usar, somando todos os espectadores

function quality() {
  const [height, fps] = $('quality').value.split('-').map(Number);
  return { height, fps, bitrate: BITRATE[$('quality').value] };
}

/// Na malha cada espectador recebe uma cópia própria: a subida é dividida entre eles, sem passar
/// do teto da qualidade nem cair abaixo de um terço dele (4 Mbps em 1080p 60).
function bitratePerViewer() {
  const { bitrate } = quality();
  return Math.round(Math.max(bitrate / 3, Math.min(bitrate, UPLOAD / Math.max(1, peers.size))));
}

function captureLimits({ height, fps } = quality()) {
  const width = height * 16 / 9;
  // só `ideal`/`max`: getDisplayMedia rejeita `min` e `exact` com TypeError
  return {
    width: { ideal: width, max: width },
    height: { ideal: height, max: height },
    frameRate: { ideal: fps, max: fps },
  };
}

/// Um ajuste por vez em cada envio: dois `setParameters` cruzados fazem o segundo ser recusado.
const tuning = new WeakMap(); // sender -> Promise do último ajuste
function limitSender(sender) {
  const next = (tuning.get(sender) || Promise.resolve()).then(async () => {
    if (!sender.track) return; // a tela já fechou
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    const [encoding] = params.encodings;
    encoding.maxBitrate = bitratePerViewer();
    encoding.maxFramerate = quality().fps;
    encoding.priority = 'high'; // navegador que não conhece ignora
    // a resolução escolhida fica; se a rede ou o PC apertar, quem cede é o FPS
    params.degradationPreference = 'maintain-resolution';
    await sender.setParameters(params);
  }).catch((err) => console.warn('Qualidade não aplicada:', err));
  tuning.set(sender, next);
}

/// Reaplica o limite: mudou a qualidade, o número de espectadores ou a negociação com alguém.
function limitScreens(who = peers.values()) {
  const track = screenStream?.getVideoTracks()[0];
  if (!track) return;
  for (const { pc } of who) {
    for (const sender of pc.getSenders()) if (sender.track === track) limitSender(sender);
  }
}

// Vale na hora, sem precisar compartilhar de novo
async function changeQuality() {
  localStorage.setItem('orbital-quality', $('quality').value);
  if (!screenStream) return;
  limitScreens();
  try { await screenStream.getVideoTracks()[0].applyConstraints(captureLimits()); } catch (err) { console.warn('Captura não ajustada:', err); }
}

// Sem preferência, o Chrome usa VP8 por software, que raramente segura 1080p a 60. Se a placa de
// vídeo codifica H264 ou VP9, esse formato vai na frente; se não, fica a ordem do navegador.
let hardware = null; // { mimeType, sdpFmtpLine } do formato que a placa codifica
async function findHardware() {
  if (hardware || !navigator.mediaCapabilities?.encodingInfo || !window.RTCRtpSender?.getCapabilities) return;
  const known = RTCRtpSender.getCapabilities('video')?.codecs || [];
  for (const mime of ['video/H264', 'video/VP9']) {
    for (const codec of known.filter((c) => c.mimeType === mime && !/packetization-mode=0/.test(c.sdpFmtpLine))) {
      try {
        const info = await navigator.mediaCapabilities.encodingInfo({
          type: 'webrtc',
          video: { contentType: [mime, codec.sdpFmtpLine].filter(Boolean).join(';'), width: 1920, height: 1080, framerate: 60, bitrate: BITRATE['1080-60'] },
        });
        if (info.supported && info.powerEfficient) { hardware = codec; return; }
      } catch { /* o navegador não sabe responder: fica a ordem dele */ }
    }
  }
}

function preferHardware(pc, sender) {
  if (!hardware) return;
  try {
    const transceiver = pc.getTransceivers().find((t) => t.sender === sender);
    const rank = (c) => (c.mimeType !== hardware.mimeType ? 2 : c.sdpFmtpLine === hardware.sdpFmtpLine ? 0 : 1);
    // só muda a ordem: quem não tiver esse formato continua recebendo em outro
    transceiver.setCodecPreferences([...RTCRtpReceiver.getCapabilities('video').codecs].sort((a, b) => rank(a) - rank(b)));
  } catch (err) { console.warn('Formato de vídeo não escolhido:', err); }
}

function addScreenTracks(peer) {
  peer.startRate = Math.min(6000, Math.round(bitratePerViewer() / 1000));
  for (const t of screenStream.getTracks()) {
    const sender = peer.pc.addTrack(t, screenStream);
    if (t.kind === 'video') { preferHardware(peer.pc, sender); limitSender(sender); }
  }
}

function sendSignal(to, data) {
  send({ type: 'signal', to, data });
}

// O WebRTC começa em ~300 kbps e a tela abre borrada (270p) por vários segundos.
// O Chrome aceita uma banda inicial maior pelo SDP; se a rede não aguentar, ele reduz. O máximo
// daqui é o da maior qualidade: o SDP não muda ao vivo, quem aplica o limite de agora é limitSender.
function withStartBitrate({ type, sdp }, start) {
  const hint = `x-google-start-bitrate=${start};x-google-max-bitrate=${BITRATE['1080-60'] / 1000}`;
  const sections = sdp.split(/(?=^m=)/m).map((section) => {
    if (!section.startsWith('m=video')) return section;
    return section.replace(/^a=rtpmap:(\d+) (?:VP8|VP9|H264|AV1)\/90000\r\n/gm, (line, pt) => {
      const hasFmtp = new RegExp(`^a=fmtp:${pt} `, 'm').test(section);
      return hasFmtp ? line : `${line}a=fmtp:${pt} ${hint}\r\n`;
    }).replace(/^(a=fmtp:\d+ (?!apt=|x-google)[^\r\n]*)/gm, `$1;${hint}`);
  });
  return { type, sdp: sections.join('') };
}

/// Um sinal por vez para cada pessoa: com uma resposta ainda sendo aplicada, a oferta seguinte
/// pareceria colisão e seria descartada, e a tela ou a voz dela nunca apareceria.
function handleSignal(from, data) {
  const peer = peers.get(from);
  if (!peer) return; // sobra de uma chamada que já acabou
  if (data.file) { receiveOffer(from, peer, data.file); return; }
  peer.signals = peer.signals.then(() => (peers.get(from) === peer ? applySignal(from, peer, data) : null));
}

async function applySignal(from, peer, data) {
  const pc = peer.pc;
  try {
    if (data.description) {
      const offerCollision = data.description.type === 'offer' &&
        (peer.makingOffer || pc.signalingState !== 'stable');
      peer.ignoreOffer = !peer.polite && offerCollision;
      if (peer.ignoreOffer) return;
      await pc.setRemoteDescription(withStartBitrate(data.description, peer.startRate || 3000));
      limitScreens([peer]); // um ajuste feito no meio da negociação é recusado pelo navegador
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
  peers.delete(id);
  limitScreens(); // sobra subida para quem ficou
  refreshStage();
}

function closePeers() {
  for (const id of [...peers.keys()]) closePeer(id);
}

/// Sai da voz de vez: solta microfone, tela e arquivos oferecidos.
function endCall() {
  stopShare();
  closePeers();
  stopMic();
  sharedFiles.clear(); // a próxima chamada pode ter outras pessoas
}

// ---------- Telas ----------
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
  clearInterval(statsTimer);
  if (tiles.size) statsTimer = setInterval(updateStats, 2000);
  callChanged();
  layoutStage();
}

function createTile(id, stream) {
  const peer = peers.get(id);
  const el = document.createElement('div');
  el.className = 'tile';
  el.dataset.conn = peer ? id : myId;
  el.innerHTML = `<p class="tile-wait">Conectando à tela…</p><video autoplay playsinline muted></video>
    <div class="tile-label"><span class="live-tag">AO VIVO</span><span class="tile-name"></span><span class="stats"></span></div>
    <div class="tile-actions"><button type="button" class="ibtn t-vol" title="Volume">${icon('vol')}</button><button type="button" class="ibtn t-full" title="Tela cheia">${icon('full')}</button></div>`;
  const video = el.querySelector('video');
  video.muted = true; // o som sai pelo <audio> do participante
  video.srcObject = stream;
  video.addEventListener('loadeddata', () => el.querySelector('.tile-wait').remove(), { once: true });
  el.querySelector('.tile-name').textContent = peer ? peer.name : 'Sua tela';
  const vol = el.querySelector('.t-vol');
  if (peer) vol.onclick = () => openPerson(vol, peer.key, id);
  else vol.remove();
  const full = () => (document.fullscreenElement ? document.exitFullscreen() : el.requestFullscreen());
  el.querySelector('.t-full').onclick = full;
  video.ondblclick = full;
  video.onclick = (e) => {
    if (tiles.size < 2 || document.fullscreenElement || e.detail > 1) return;
    focusedTile = focusedTile === id ? null : id;
    layoutStage();
  };
  $('stage').appendChild(el);
  return { el, video, stats: el.querySelector('.stats'), frames: null, at: 0 };
}

// Divisão que deixa cada quadro (16:9) maior no espaço que sobrou
function bestColumns(n, box) {
  const { clientWidth: w, clientHeight: h } = box;
  let best = 1;
  let bestWidth = 0;
  for (let cols = 1; cols <= n; cols++) {
    const width = Math.min(w / cols, (h / Math.ceil(n / cols)) * 16 / 9);
    if (width > bestWidth) { bestWidth = width; best = cols; }
  }
  return best;
}

function layoutStage() {
  const stage = $('stage');
  stage.classList.toggle('focused', focusedTile !== null);
  stage.style.setProperty('--cols', bestColumns(tiles.size, stage));
  stage.style.setProperty('--side', Math.max(1, tiles.size - 1));
  let column = 2;
  for (const [id, tile] of tiles) {
    const big = id === focusedTile;
    tile.el.classList.toggle('big', big);
    tile.el.style.gridColumn = focusedTile === null || big ? '' : String(column++);
    tile.video.title = tiles.size < 2 ? '' : big ? 'Clique para voltar à grade' : 'Clique para ampliar';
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

async function toggleShare() {
  if (screenStream) { stopShare(); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    toast('Este navegador não compartilha tela. Use Chrome ou Edge no computador.');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      // captura sempre no máximo: ao vivo dá para reduzir, mas não passar do que foi capturado
      video: captureLimits({ height: 1080, fps: 60 }),
      audio: { restrictOwnAudio: true }, // sem devolver as vozes da própria chamada
    });
  } catch (err) {
    toast(err && err.name === 'NotAllowedError'
      ? 'Compartilhamento cancelado ou sem permissão.'
      : 'Não foi possível capturar a tela neste dispositivo.');
    return;
  }
  const track = stream.getVideoTracks()[0];
  if (track) {
    track.contentHint = 'motion'; // jogo e vídeo: fluidez antes de nitidez parada
    await findHardware();
    await track.applyConstraints(captureLimits()).catch((err) => console.warn('Captura não ajustada:', err));
  }
  // saiu, abriu outra tela ou parou pelo navegador enquanto escolhia
  if (!inCall() || screenStream || track?.readyState === 'ended') { for (const t of stream.getTracks()) t.stop(); return; }
  screenStream = stream;
  if (track) track.onended = () => stopShare(); // parou pelo botão do navegador
  for (const peer of peers.values()) addScreenTracks(peer);
  refreshStage();
  broadcastState();
}

function stopShare() {
  if (!screenStream) return;
  const stream = screenStream;
  screenStream = null;
  removeTracks(stream);
  refreshStage();
  broadcastState();
}

function removeTracks(stream) {
  for (const peer of peers.values()) {
    for (const sender of peer.pc.getSenders()) {
      if (sender.track && stream.getTracks().includes(sender.track)) peer.pc.removeTrack(sender);
    }
  }
  for (const t of stream.getTracks()) t.stop();
}

// ---------- Voz ----------
function setMuted(muted) {
  micMuted = muted;
  for (const stream of [micRaw, micStream]) if (stream) for (const t of stream.getAudioTracks()) t.enabled = !muted;
}

async function captureMic() {
  const audio = { echoCancellation: prefs.echo, noiseSuppression: prefs.noise, autoGainControl: true };
  if (prefs.mic) {
    // `exact` porque com `ideal` o Chrome pode devolver outro aparelho
    try { return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: prefs.mic } } }); }
    catch (err) { if (err.name !== 'OverconstrainedError') throw err; } // foi desconectado: usa o padrão
  }
  return navigator.mediaDevices.getUserMedia({ audio });
}

function micError(err) {
  toast(err && err.name === 'NotAllowedError'
    ? 'Sem permissão para o microfone. Libere no cadeado ao lado do endereço.'
    : 'Não encontrei um microfone neste dispositivo.');
}

/// Em 100% o microfone vai direto; fora disso passa por um ganho.
function withMicVolume(raw) {
  micGain = null;
  if (prefs.micVol === 100) return raw;
  micGain = audio().createGain();
  micGain.gain.value = prefs.micVol / 100;
  const out = audioCtx.createMediaStreamDestination();
  audioCtx.createMediaStreamSource(raw).connect(micGain).connect(out);
  audioCtx.resume();
  return out.stream;
}

/// Põe este microfone na chamada; se já havia um, troca sem ninguém precisar reconectar.
function useMic(raw) {
  const old = [micStream, micRaw].flatMap((s) => (s ? s.getTracks() : []));
  micRaw = raw;
  micStream = withMicVolume(raw);
  myMeter = null;
  setMuted(micMuted);
  const [track] = micStream.getAudioTracks();
  for (const { pc } of peers.values()) {
    const sender = pc.getSenders().find((s) => s.track && old.includes(s.track));
    if (sender) sender.replaceTrack(track).catch((err) => console.warn('Microfone não trocado:', err));
    else pc.addTrack(track, micStream);
  }
  const live = [...raw.getTracks(), track];
  for (const t of old) if (!live.includes(t)) t.stop();
}

function micVolumeChanged() {
  if (micGain) micGain.gain.value = prefs.micVol / 100;
  else if (micRaw && prefs.micVol !== 100) useMic(micRaw);
}

async function restartMic() {
  if (!micStream) return;
  const before = micRaw;
  // fecha antes de abrir: com o antigo aberto, o Chrome repete os filtros dele
  for (const t of before.getTracks()) t.stop();
  let raw;
  try { raw = await captureMic(); } catch (err) {
    micError(err);
    if (micRaw === before) stopMic();
    return;
  }
  if (micRaw !== before) { for (const t of raw.getTracks()) t.stop(); return; } // saiu ou trocou de novo
  useMic(raw);
}

async function startMic() {
  if (micStream) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('Microfone indisponível aqui. Use um site com HTTPS.');
    return;
  }
  let stream;
  try {
    stream = await captureMic();
  } catch (err) {
    micError(err);
    return;
  }
  if (!inCall() || micStream) { for (const t of stream.getTracks()) t.stop(); return; }
  micMuted ||= deafened;
  useMic(stream);
  broadcastState();
}

function stopMic() {
  if (!micStream) return;
  const stream = micStream;
  for (const t of micRaw.getTracks()) t.stop();
  micStream = null;
  micRaw = null;
  micGain = null;
  myMeter = null;
  removeTracks(stream);
  broadcastState();
}

function toggleMute() {
  if (deafened) { toggleDeafen(); if (micMuted) setMuted(false); }
  else setMuted(!micMuted);
  broadcastState();
}
