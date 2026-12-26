'use strict';

// Interface do Orbital. Dois modos com a mesma tela:
// - 'code': sala por código, sem conta e sem histórico;
// - 'guild': servidores com login, canais e mensagens guardadas. Um servidor aberto por vez.

const $ = (id) => document.getElementById(id);
const icon = (name) => `<svg class="i"><use href="#i-${name}"/></svg>`;
const TEXT = 1; // canais fixos do modo por código
const VOICE = 2;

let ws = null;
const VARIOS = false; // vários servidores: pronto, mas desligado por enquanto (ver MANY_SERVERS no main.rs)
let mode = 'code';
let me = null; // chave da minha conta (guild)
let admin = false;
let canLogin = false;
let title = 'Orbital';
let servers = []; // os meus: { id, name, owner, member }
let server = null; // o que está aberto (guild)
let channels = [];
let people = {}; // chave -> { name, photo, member }
let online = new Map(); // conta -> conexões abertas (uma por aparelho)
let voiceRoster = {}; // canal -> pessoas (guild)
let view = null; // canal na tela
let voiceChannel = null; // canal de voz em que estou (guild)
let myName = '';
let myRoom = '';
let myPhoto = localStorage.getItem('orbital-photo') || ''; // modo por código
let replying = null;
const drafts = new Map();

function toast(text, ms = 5000) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, ms);
}

function el(tag, cls = '', text = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}

function button(cls, text, onclick) {
  const b = el('button', cls, text);
  b.type = 'button';
  b.onclick = onclick;
  return b;
}

function send(msg) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

async function api(path, options) {
  const r = await fetch(path, options);
  if (r.status === 401) location.reload(); // sessão vencida ou acesso retirado
  if (!r.ok) throw new Error(`erro ${r.status}`);
  return r.json();
}

// ---------- Pessoas ----------
const PHOTO_DATA = /^data:image\/(webp|jpeg);base64,[A-Za-z0-9+/=]{1,60000}$/;
const IMAGE_NAME = /^[0-9a-f]{32}\.(webp|jpg|gif)$/;

const myKey = () => (mode === 'guild' ? me : myId);
const inCall = () => (mode === 'guild' ? voiceChannel !== null : myId !== null);
const extraState = () => (mode === 'code' ? { photo: myPhoto } : {});

function person(key) {
  if (mode === 'guild') {
    const p = people[key];
    return { name: p ? p.name : 'Alguém', photo: p && IMAGE_NAME.test(p.photo) ? `/img/${p.photo}` : '' };
  }
  if (key === myId) return { name: myName, photo: myPhoto };
  const peer = peers.get(key);
  return { name: peer ? peer.name : 'Alguém', photo: peer && typeof peer.state.photo === 'string' ? peer.state.photo : '' };
}

/// Nome de um aparelho: com a mesma conta em mais de um, vira "nome (1)", "nome (2)"…
function deviceName(key, id) {
  const open = online.get(key) || [];
  const at = open.indexOf(Number(id));
  return person(key).name + (open.length > 1 && at >= 0 ? ` (${at + 1})` : '');
}

const current = () => servers.find((s) => s.id === server);
const isOwner = (key) => mode === 'guild' && current()?.owner === key;
const isAdmin = (key) => mode === 'guild' && (!!people[key]?.admin || isOwner(key));
const manager = () => mode === 'guild' && (admin || isOwner(me)); // manda no servidor aberto
const peerName = (peer) => (mode === 'guild' ? deviceName(peer.key, peer.id) : peer.name);

function avatar(key, { name, photo } = person(key)) {
  const box = el('span', 'avatar');
  paintAvatar(box, name, photo);
  return box;
}

function paintAvatar(box, name, photo) {
  const src = photo && (photo.startsWith('/img/') || PHOTO_DATA.test(photo)) ? photo : '';
  const id = src || name;
  if (box._id === id) return;
  box._id = id;
  let hash = 0;
  for (const c of name) hash = Math.imul(hash ^ c.codePointAt(0), 16777619);
  box.dataset.color = (hash >>> 16) % 6;
  if (!src) { box.textContent = ([...name][0] || '?').toUpperCase(); return; }
  const img = new Image();
  img.src = src;
  img.alt = '';
  box.replaceChildren(img);
}

/// Quem está em cada canal de voz, igual nos dois modos.
function voiceOf(channel) {
  if (mode === 'guild') return (voiceRoster[channel] || []).map((v) => ({ ...v, key: v.who }));
  if (channel !== VOICE) return [];
  const all = [{ id: myId, key: myId, ...myState() }];
  for (const p of peers.values()) all.push({ id: p.id, key: p.id, ...p.state });
  return all.filter((v) => v.voice || v.sharing);
}

// ---------- Canais ----------
const channel = (id) => channels.find((c) => c.id === id);
const store = {
  get: (k, fallback) => { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
};
let folded = store.get('orbital-folded', null);
let seen = store.get('orbital-seen', null); // canal -> último id lido

const unread = (c) => mode === 'guild' && (c.last || 0) > (seen?.[c.id] || 0);

function markSeen(id) {
  const c = channel(id);
  if (mode !== 'guild' || !c || !unread(c)) return;
  seen[id] = c.last;
  store.set('orbital-seen', seen);
  renderTree();
}

function renderTree() {
  const tree = $('tree');
  const top = tree.scrollTop;
  const groups = new Map();
  for (const c of channels) {
    if (!groups.has(c.category)) groups.set(c.category, []);
    groups.get(c.category).push(c);
  }
  const nodes = [];
  for (const [name, list] of groups) {
    const closed = folded?.includes(name);
    const head = button('category', name, () => {
      folded = closed ? folded.filter((f) => f !== name) : [...(folded || []), name];
      if (mode === 'guild') store.set('orbital-folded', folded);
      renderTree();
    });
    head.prepend(Object.assign(el('span', 'fold'), { innerHTML: icon('down') }));
    head.setAttribute('aria-expanded', String(!closed));
    nodes.push(head);
    // fechada, a categoria ainda mostra o que está aberto, com gente ou com novidade
    for (const c of list) {
      const who = c.kind === 'voice' ? voiceOf(c.id) : [];
      if (closed && c.id !== view && c.id !== voiceChannel && !who.length && !unread(c)) continue;
      nodes.push(channelRow(c));
      if (who.length) nodes.push(voiceList(who));
    }
  }
  tree.replaceChildren(...nodes);
  tree.scrollTop = top;
  const news = channels.filter(unread).length;
  document.title = `${news ? `(${news}) ` : ''}${title}`;
}

function channelRow(c) {
  const row = button('channel', '', () => openChannel(c.id));
  row.innerHTML = icon(c.kind === 'voice' ? 'vol' : 'hash');
  row.append(el('span', '', c.name));
  row.classList.toggle('active', c.id === view);
  row.classList.toggle('unread', unread(c));
  row.dataset.channel = c.id;
  return row;
}

function voiceList(who) {
  const list = el('ul', 'voice-list');
  for (const v of who) {
    const li = el('li');
    const row = button('voice-user', '', () => openPerson(row, v.key, v.id));
    row.dataset.conn = v.id;
    row.append(avatar(v.key), nameWithDoing('vname', v.key, v.id));
    if (v.sharing) row.append(el('span', 'live-tag', 'AO VIVO'));
    if (v.muted || !v.voice) row.insertAdjacentHTML('beforeend', icon('mic-off'));
    if (v.deaf) row.insertAdjacentHTML('beforeend', icon('vol-off'));
    li.append(row);
    list.append(li);
  }
  return list;
}

function openChannel(id, around) {
  const c = channel(id);
  if (!c) return;
  if (view !== null) drafts.set(view, $('chat-input').value);
  const changed = view !== id;
  if (!$('jogo').hidden) showGame(false);
  view = id;
  store.set(`orbital-last-${server ?? 'code'}`, id);
  if (c.kind === 'voice') joinVoice(id);
  $('top-icon').setAttribute('href', `#i-${c.kind === 'voice' ? 'vol' : 'hash'}`);
  $('top-name').textContent = c.name;
  $('chat-input').placeholder = `Conversar em ${c.kind === 'voice' ? '' : '#'}${c.name}`;
  if (changed) { $('chat-input').value = drafts.get(id) || ''; growInput(); setReply(null); }
  drawer(null);
  showFeed(id, around);
  markSeen(id);
  callChanged();
  if (changed) tellChannel();
  if (matchMedia('(hover: hover)').matches) $('chat-input').focus();
}

// ---------- Voz: entrar, sair, painel ----------
function joinVoice(id) {
  if (mode === 'code') { startMic(); return; }
  if (voiceChannel === id) return;
  if (voiceChannel !== null) endCall();
  voiceChannel = id;
  send({ type: 'voice', channel: id });
  startMic();
}

function hangUp() {
  if (mode === 'code') { stopShare(); stopMic(); callChanged(); return; }
  voiceChannel = null;
  endCall();
  send({ type: 'voice', channel: null });
  chime(false);
  callChanged();
}

function callChanged() {
  if (!channels.length) return;
  const here = mode === 'code' ? VOICE : voiceChannel;
  const live = inCall();
  const talking = mode === 'guild' ? live : !!micStream;
  const screens = tiles.size > 0 && (mode === 'code' || view === voiceChannel);
  const wasHidden = $('stage').hidden;
  $('stage').hidden = !screens;
  $('center').classList.toggle('watching', screens);
  $('app').classList.toggle('watching', screens);
  if (screens && wasHidden) layoutStage();

  $('voice-panel').hidden = !live;
  $('voice-panel').classList.toggle('talking', talking);
  if (live) {
    const [b, where] = $('voice-where').children;
    b.textContent = talking ? 'Voz conectada' : 'Fora da voz';
    where.textContent = mode === 'guild' ? channel(here)?.name : `${peers.size + 1} na sala`;
    $('btn-hang').hidden = !talking && !screenStream;
    $('btn-voice').hidden = talking;
  }
  $('btn-share').innerHTML = `${icon('screen')}<span>${screenStream ? 'Parar tela' : 'Transmitir tela'}</span>`;
  $('btn-share').classList.toggle('danger', !!screenStream);
  const mic = $('btn-mic');
  mic.innerHTML = icon(micMuted || deafened ? 'mic-off' : 'mic');
  mic.classList.toggle('off', micMuted || deafened);
  mic.title = micMuted || deafened ? 'Abrir microfone (Ctrl+Shift+M)' : 'Fechar microfone (Ctrl+Shift+M)';
  const ear = $('btn-deafen');
  ear.innerHTML = icon(deafened ? 'vol-off' : 'ear');
  ear.classList.toggle('off', deafened);
  ear.title = deafened ? 'Voltar a ouvir (Ctrl+Shift+D)' : 'Parar de ouvir todos (Ctrl+Shift+D)';
  // com o jogo aberto a coluna da voz some: o essencial dela vai para a barra de cima
  $('game-call').hidden = !talking;
  for (const [small, big] of [['game-mic', mic], ['game-ear', ear]]) {
    $(small).innerHTML = big.innerHTML;
    $(small).className = big.className;
    $(small).title = big.title;
  }
  $('game-faces').replaceChildren(...(talking ? voiceOf(here) : []).filter((v) => v.voice).slice(0, 6).map((v) => {
    const face = el('span', 'game-face');
    face.dataset.conn = v.id;
    face.title = deviceName(v.key, v.id);
    face.append(avatar(v.key));
    return face;
  }));
  tellCall();

  renderTree();
  renderMembers();
  renderCallGrid(screens);
  for (const [id, tile] of tiles) if (peers.has(id)) tile.el.querySelector('.tile-name').textContent = peerName(peers.get(id));
  paintSpeaking();
}

/// Canal de voz aberto sem nenhuma tela: mostra as pessoas da chamada.
function renderCallGrid(screens) {
  const grid = $('callgrid');
  const c = channel(view);
  grid.hidden = mode !== 'guild' || !c || c.kind !== 'voice' || screens;
  if (grid.hidden) return;
  const who = voiceOf(view);
  const nodes = who.map((v) => {
    const card = button('person-tile', '', () => openPerson(card, v.key, v.id));
    card.dataset.conn = v.id;
    card.append(avatar(v.key), nameWithDoing('tile-name', v.key, v.id));
    if (v.muted || !v.voice) card.insertAdjacentHTML('beforeend', icon('mic-off'));
    return card;
  });
  if (voiceChannel !== view) nodes.push(button('btn primary', 'Entrar na voz', () => joinVoice(view)));
  else {
    const play = button('btn', 'Jogar com eles', toggleGame);
    play.insertAdjacentHTML('afterbegin', MONKEY);
    nodes.push(play);
  }
  grid.replaceChildren(...nodes);
}

function paintSpeaking() {
  for (const node of document.querySelectorAll('[data-conn]')) node.classList.toggle('speaking', speaking.has(node.dataset.conn));
  tellGame();
}

// ---------- Boteco dos macacos: a mesa do servidor, dentro do Orbital ----------
const MESA = 'https://mesa.178-105-150-139.sslip.io';
const MONKEY = '<svg class="monkey" aria-hidden="true"><use href="#i-macaco"/></svg>';
let mesaDe = null; // servidor da sala aberta
let doing = new Map(); // quem está no boteco: apelido da conta -> o que está fazendo

/// Apelido curto da conta: a mesa só precisa saber de quem é cada voz.
const orbIds = new Map();
function orbId(key) {
  if (orbIds.has(key)) return orbIds.get(key);
  let h = 0xcbf29ce484222325n;
  for (const c of `orb:${key}`) h = BigInt.asUintN(64, (h ^ BigInt(c.codePointAt(0))) * 0x100000001b3n);
  orbIds.set(key, h.toString(36));
  return orbIds.get(key);
}

async function toggleGame() {
  const box = $('jogo');
  if (!box.hidden) { showGame(false); return; }
  if (mode !== 'guild') { toast('Entre com a sua conta para jogar.'); return; }
  if (mesaDe !== server) {
    const r = await fetch(`/api/mesa?server=${server}`).catch(() => null);
    if (!r?.ok) { toast('Não consegui abrir a sala. Tente de novo.'); return; }
    const { passe } = await r.json();
    const frame = el('iframe');
    frame.src = `${MESA}/?${new URLSearchParams({ embed: '1', passe })}`;
    frame.title = 'Boteco dos macacos';
    frame.allow = 'autoplay; clipboard-write; fullscreen; microphone; display-capture';
    frame.onload = tellGame; // o jogo aprende daqui com quem está falando
    box.replaceChildren(frame);
    mesaDe = server;
  }
  showGame(true);
}

function showGame(on) {
  $('jogo').hidden = !on;
  $('app').classList.toggle('jogando', on);
  paintGameButton();
  $('rail-jogo').classList.toggle('active', on);
  drawer(null);
  if (on) { $('jogo').firstChild.focus(); paintSpeaking(); }
  else setNearby(null);
}

function closeGame() {
  if (!mesaDe) return;
  mesaDe = null;
  $('jogo').replaceChildren();
  showGame(false);
  setTimeout(pollGame, 2000);
}

function tell(msg) {
  $('jogo').firstChild?.contentWindow?.postMessage(msg, MESA);
}

/// Quem fala na chamada mexe a boca do macaco.
function tellGame() {
  const frame = $('jogo').firstChild;
  if (!frame) return;
  const ids = [...speaking].map((id) => (id === myId ? myKey() : mode === 'guild' ? peers.get(id)?.key : id)).filter(Boolean).map(orbId);
  frame.contentWindow.postMessage({ saru: 'falando', ids }, MESA);
}

/// Quem está na minha chamada.
function tellCall() {
  const live = mode === 'guild' && voiceChannel !== null;
  tell({ saru: 'chamada', nome: live ? channel(voiceChannel)?.name : null, ids: live ? voiceOf(voiceChannel).map((v) => orbId(v.key)) : [] });
}

/// O canal aberto e o fim da conversa dele, para o telefone do jogo.
async function tellChannel() {
  if (mode !== 'guild' || !$('jogo').firstChild || view === null) return;
  const id = view;
  const list = (await api(`/api/channels/${id}/messages`).catch(() => [])).slice(-30);
  if (view !== id) return;
  tell({ saru: 'canal', id, nome: channel(id)?.name, l: list.map(forGame) });
  for (const m of list.filter((x) => IMAGE_NAME.test(x.extra?.img)).slice(-6)) tellPicture(m);
}

const GAME_COLORS = ['#0f766e', '#2456b8', '#a14a0b', '#6d3fc4', '#b02a63', '#4a5a70']; // as mesmas do .avatar

function forGame(m) {
  const { name } = person(m.author);
  return {
    id: m.id, de: orbId(m.author), nome: name, cor: GAME_COLORS[avatar(m.author).dataset.color], hora: m.ts, eu: m.author === me,
    temImg: IMAGE_NAME.test(m.extra?.img),
    // texto simples; o que está escondido continua escondido
    texto: (m.text || '').replace(/\|\|[\s\S]+?\|\|/g, '▒▒▒').replace(/<@!?(\d+)>/g, (_, id) => `@${people[`d${id}`]?.name || 'alguém'}`)
      .replace(/<a?:(\w+):\d+>/g, ':$1:').replace(/\*\*|~~/g, ''),
  };
}

function tellMessage(m) {
  if (!$('jogo').firstChild) return;
  tell({ saru: 'mensagem', ...forGame(m) });
  if (IMAGE_NAME.test(m.extra?.img)) tellPicture(m);
}

/// O jogo é outro endereço e não abre /img/: vai uma miniatura pronta.
async function tellPicture(m) {
  try {
    const r = await fetch(`/img/${m.extra.img}`);
    if (!r.ok) return;
    const small = await shrink(await r.blob(), 256, false);
    const img = await new Promise((ok) => { const f = new FileReader(); f.onload = () => ok(f.result); f.readAsDataURL(small); });
    tell({ saru: 'imagem', id: m.id, img });
  } catch { /* fica só o aviso de que há uma imagem */ }
}

const fromGame = {
  fechar: closeGame,
  atualizar: () => offerUpdate('pagina'),
  oi() { tellGame(); tellCall(); tellChannel(); },
  presenca: ({ quem }) => setDoing(quem),
  album: ({ l }) => keepStickers(l),
  escrever({ canal, texto }) {
    const text = String(texto || '').trim().slice(0, 2000);
    if (!text || $('jogo').hidden) return;
    if (canal !== view || !send({ type: 'post', channel: view, text })) tell({ saru: 'falhou', texto: text, aviso: 'Sem conexão com o Orbital. A mensagem não foi.' });
  },
  figurinha({ canal, img }) {
    if ($('jogo').hidden || !STICKER.test(img)) return;
    if (canal !== view || ws?.readyState !== WebSocket.OPEN) { tell({ saru: 'falhou', aviso: 'Sem conexão com o Orbital. A figurinha não foi.' }); return; }
    sendSticker(img);
  },
  volumes({ v }) {
    if ($('jogo').hidden || !v || typeof v !== 'object') { setNearby(null); return; }
    setNearby(new Map(Object.entries(v).map(([id, level]) => [id, Math.max(0, Math.min(1, Number(level) || 0))])));
  },
};

window.addEventListener('message', (e) => {
  if (e.origin !== MESA || e.source !== $('jogo').firstChild?.contentWindow) return;
  if (Object.hasOwn(fromGame, e.data?.saru)) fromGame[e.data.saru](e.data);
});

/// Liga, atualiza ou desliga a voz por perto. Se o jogo parar de mandar, o volume volta sozinho.
function setNearby(levels) {
  clearTimeout(setNearby.timer);
  if (levels) setNearby.timer = setTimeout(setNearby, 3000, null);
  else if (!nearby) return;
  nearby = levels;
  applyVolumes();
  for (const b of document.querySelectorAll('.near')) b.hidden = !levels;
}

function stopNearby() {
  setNearby(null);
  tell({ saru: 'voz', liga: false });
}

/// Nome com o que a pessoa faz no boteco embaixo. A segunda linha se atualiza sem redesenhar a lista.
function nameWithDoing(cls, key, id) {
  const name = el('span', cls, deviceName(key, id));
  const line = el('small', 'doing');
  line.dataset.who = key;
  name.append(line);
  paintDoingLine(line);
  return name;
}

function paintDoingLine(line) {
  const what = mode === 'guild' && doing.get(orbId(line.dataset.who));
  line.hidden = !what;
  line.textContent = what ? `Boteco: ${what}` : '';
}

function setDoing(who) {
  doing = new Map(Object.entries(who || {}).slice(0, 60).map(([id, what]) => [id, String(what).slice(0, 60)]));
  document.querySelectorAll('.doing').forEach(paintDoingLine);
  paintGameButton();
}

function paintGameButton() {
  const on = !$('jogo').hidden;
  const count = doing.size && !on ? `<b class="game-count">${doing.size}</b>` : '';
  const title = doing.size ? `${doing.size} no boteco agora` : 'Jogar com quem está no servidor';
  $('btn-jogo').innerHTML = `${MONKEY}<span>${on ? 'Voltar ao chat' : mesaDe ? 'Voltar ao jogo' : 'Jogar'}</span>${count}`;
  $('btn-jogo').title = title;
  $('rail-jogo').innerHTML = MONKEY + count;
  $('rail-jogo').title = `Boteco dos macacos: ${doing.size ? title : 'jogos, bar e música com a turma'}`;
}

/// Sem o jogo aberto, pergunta de vez em quando quem está lá. Com ele aberto, é o próprio jogo que conta.
let skipPolls = 0;
async function pollGame() {
  if (mode !== 'guild' || server === null || mesaDe !== null || document.hidden) return;
  if (skipPolls > 0) { skipPolls--; return; }
  const from = server;
  try {
    const r = await fetch(`${MESA}/api/x/presenca?sala=orb-s${from}`);
    const { quem } = r.ok ? await r.json() : {}; // 404: ninguém no boteco
    if (from === server && mesaDe === null) setDoing(quem);
  } catch { skipPolls = 10; } // jogo fora do ar: insiste menos
}
setInterval(pollGame, 30_000);
document.addEventListener('visibilitychange', pollGame);

// ---------- Figurinhas do boteco: o jogo desenha, o Orbital guarda uma cópia para usar com ele fechado ----------
const STICKER = /^data:image\/(webp|png);base64,[A-Za-z0-9+/=]{1,400000}$/;
let stickers = [];
let stickersOf = null; // de qual conta é o álbum carregado

async function loadStickers() {
  if (stickersOf === me) return;
  stickersOf = me;
  stickers = [];
  try {
    const r = await (await caches.open('boteco')).match(`/figurinhas/${me}`);
    if (r) stickers = await r.json();
  } catch { /* sem cópia: chega de novo quando o jogo abrir */ }
}

function keepStickers(list) {
  stickers = (Array.isArray(list) ? list : []).slice(0, 80).filter((s) => STICKER.test(s?.img)).map((s) => ({ txt: String(s.txt || '').slice(0, 60), img: s.img }));
  window.caches?.open('boteco').then((c) => c.put(`/figurinhas/${me}`, new Response(JSON.stringify(stickers)))).catch(() => {});
}

/// Sobe pelo mesmo caminho de qualquer imagem.
function sendSticker(img) {
  const [head, data] = img.split(',');
  const type = head.slice(5, head.indexOf(';'));
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  sendFiles([new File([bytes], 'figurinha', { type })]);
}

function openStickers() {
  const grid = el('div', 'stickers');
  for (const s of stickers) {
    const b = button('', '', () => { closePopover(); sendSticker(s.img); });
    b.title = s.txt;
    b.append(Object.assign(new Image(), { src: s.img, alt: s.txt }));
    grid.append(b);
  }
  const head = el('div', 'pop-head');
  head.innerHTML = MONKEY;
  head.append(el('b', '', 'Boteco'));
  const none = [el('p', 'hint', 'Suas figurinhas aparecem aqui. Elas se ganham jogando no boteco.'), button('btn', 'Abrir o jogo', () => { closePopover(); if ($('jogo').hidden) toggleGame(); })];
  popover($('btn-stickers'), head, ...(stickers.length ? [grid] : none));
}

function chime(up) {
  try {
    const ctx = audio();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.setValueAtTime(up ? 440 : 587, ctx.currentTime);
    osc.frequency.setValueAtTime(up ? 587 : 440, ctx.currentTime + 0.09);
    gain.gain.setValueAtTime(deafened ? 0 : 0.05 * Math.min(1, prefs.outVol / 100), ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.26);
  } catch { /* sem som, sem problema */ }
}

// ---------- Pessoas (coluna da direita) ----------
function renderMembers() {
  const box = $('members');
  const row = (key, id, on) => {
    const b = button('member', '', () => openPerson(b, key, id));
    b.append(avatar(key), id ? nameWithDoing('vname', key, id) : el('span', 'vname', deviceName(key, id)));
    if (id) b.dataset.conn = id;
    if (isAdmin(key)) { b.classList.add('admin'); b.insertAdjacentHTML('beforeend', icon('crown')); b.title = isOwner(key) ? 'Dono do servidor' : 'Administra o Orbital'; }
    if (on) b.firstChild.classList.add('on');
    else b.classList.add('away');
    return b;
  };
  const nodes = [];
  const section = (label, list) => { if (list.length) nodes.push(el('h3', '', `${label} — ${list.length}`), ...list); };
  if (mode === 'code') {
    section('Na sala', [row(myId, myId, true), ...[...peers.keys()].map((id) => row(id, id, true))]);
  } else {
    const byName = (a, b) => person(a).name.localeCompare(person(b).name);
    const all = Object.keys(people).filter((k) => people[k].member || online.has(k)).sort(byName);
    const here = (list) => list.flatMap((k) => (online.get(k) || []).map((id) => row(k, String(id), true)));
    section('Donos e administradores', here(all.filter(isAdmin)));
    section('Online', here(all.filter((k) => !isAdmin(k))));
    section('Offline', all.filter((k) => !online.has(k)).map((k) => row(k, null, false)));
  }
  box.replaceChildren(...nodes);
}

function popover(anchor, ...content) {
  const pop = $('pop');
  pop.replaceChildren(...content);
  pop.hidden = false;
  const a = anchor.getBoundingClientRect();
  const { width: w, height: h } = pop.getBoundingClientRect();
  const z = prefs.zoom / 100; // as medidas vêm na escala da janela; left e top, na da interface
  const left = a.right + 8 + w < innerWidth ? a.right + 8 : Math.max(8, a.left - w - 8);
  pop.style.left = `${Math.min(left, innerWidth - w - 8) / z}px`;
  pop.style.top = `${Math.max(8, Math.min(a.top, innerHeight - h - 8)) / z}px`;
}

/// Pede um segundo clique antes de fazer.
function sureButton(cls, text, sure, act) {
  const b = button(cls, text, () => {
    if (b.classList.contains('danger')) { act(); return; }
    b.classList.add('danger');
    b.textContent = sure;
  });
  return b;
}

function openPerson(anchor, key, id) {
  const calling = Object.values(voiceRoster).flat().some((v) => v.id === id);
  if (key === myKey() && (!id || id === myId)) { openProfile(anchor); return; }
  const head = el('div', 'pop-head');
  head.append(avatar(key), el('b', '', deviceName(key, id)));
  const nodes = [head];
  const peer = peers.get(id);
  if (peer) {
    nodes.push(volumeControl(peer.vol, 'Volume da voz', () => applyVolume(peer)));
    if (peer.screen) nodes.push(volumeControl(peer.screenVol, 'Volume da tela', () => applyVolume(peer)));
    nodes.push(el('p', 'hint', 'Só muda o que você ouve.'));
  } else {
    nodes.push(el('p', 'hint', 'O volume aparece aqui quando vocês estão na mesma chamada.'));
  }
  if (isAdmin(key)) head.insertAdjacentHTML('beforeend', icon('crown'));
  if (manager() && calling) {
    nodes.push(sureButton('btn', 'Tirar da chamada', 'Tirar mesmo?', () => { send({ type: 'kick', conn: id }); closePopover(); }));
  }
  if (manager() && people[key]?.member && !isAdmin(key)) {
    nodes.push(sureButton('btn', 'Expulsar deste servidor', 'Expulsar mesmo?', () => { ask('server-kick', { key }); closePopover(); }));
  }
  if (admin && /^u\d+$/.test(key) && !people[key]?.admin) {
    nodes.push(sureButton('btn', 'Tirar o acesso ao Orbital', 'Tirar o acesso mesmo?', () => { send({ type: 'expel', key }); closePopover(); }));
  }
  popover(anchor, ...nodes);
}

function openProfile(anchor) {
  const head = el('div', 'pop-head');
  const photo = button('photo', '', () => $('pick-photo').click());
  photo.title = 'Trocar foto';
  photo.append(avatar(myKey()));
  head.append(photo);
  const nodes = [head];
  if (mode === 'guild') {
    const input = el('input', 'field');
    input.value = person(me).name;
    input.maxLength = 40;
    input.setAttribute('aria-label', 'Seu nome');
    const save = () => { const name = input.value.trim(); if (name && name !== person(me).name) send({ type: 'profile', name }); };
    input.onchange = save;
    input.onkeydown = (e) => { if (e.key === 'Enter') { save(); closePopover(); } };
    nodes.push(input);
    if (admin) nodes.push(button('btn', 'Pessoas e acessos', openAccess));
    nodes.push(button('btn danger', 'Sair da conta', logout));
  } else {
    head.append(el('b', '', myName));
    nodes.push(button('btn', 'Copiar código da sala', copyRoom), button('btn danger', 'Sair da sala', leave));
  }
  popover(anchor, ...nodes);
}

const closePopover = () => { $('pop').hidden = true; };

async function copyRoom() {
  try { await navigator.clipboard.writeText(myRoom); toast(`Código copiado: ${myRoom}`, 2500); } catch { toast(`Código da sala: ${myRoom}`); }
  closePopover();
}

// ---------- Fotos e imagens ----------
async function shrink(file, max, square, type = 'image/webp', q = 0.82) {
  const bmp = await createImageBitmap(file);
  const canvas = document.createElement('canvas');
  const side = Math.min(bmp.width, bmp.height);
  const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
  canvas.width = square ? max : Math.round(bmp.width * scale);
  canvas.height = square ? max : Math.round(bmp.height * scale);
  const from = square ? [(bmp.width - side) / 2, (bmp.height - side) / 2, side, side] : [0, 0, bmp.width, bmp.height];
  canvas.getContext('2d').drawImage(bmp, ...from, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((ok) => { canvas.toBlob(ok, type, q); });
  // Safari antigo não gera webp e devolve png
  return blob.type === type ? blob : new Promise((ok) => { canvas.toBlob(ok, 'image/jpeg', q); });
}

const upload = (blob) => api('/api/images', { method: 'POST', body: blob }).then((r) => r.name);

async function choosePhoto(file) {
  try {
    const blob = await shrink(file, 128, true);
    if (mode === 'guild') { send({ type: 'profile', photo: await upload(blob) }); closePopover(); return; }
    myPhoto = await new Promise((ok) => { const r = new FileReader(); r.onload = () => ok(r.result); r.readAsDataURL(blob); });
    localStorage.setItem('orbital-photo', myPhoto);
    paintJoinPhoto();
    if (myId) { paintMe(); closePopover(); broadcastState(); }
  } catch {
    toast('Não consegui usar essa imagem. Tente um JPG ou PNG.');
  }
}

function paintJoinPhoto() {
  const box = el('span', 'avatar');
  paintAvatar(box, '+', myPhoto);
  if (!myPhoto) box.textContent = 'Sua foto';
  $('btn-photo').replaceChildren(box);
}

function paintMe() {
  const { name, photo } = person(myKey());
  paintAvatar($('btn-me').querySelector('.avatar'), name, photo);
  $('btn-me').querySelector('b').textContent = deviceName(myKey(), myId);
  if ($('set-avatar')) paintAvatar($('set-avatar'), name, photo);
}

/// Imagem no servidor com login fica guardada no canal; o resto vai direto de PC para PC.
async function sendFiles(files) {
  const direct = [];
  for (const file of files) {
    if (mode !== 'guild' || !file.type.startsWith('image/')) { direct.push(file); continue; }
    const [to, from] = [view, server];
    try {
      const gif = file.type === 'image/gif' && file.size <= 1024 ** 2;
      let blob = gif ? file : await shrink(file, 1600, false);
      if (blob.size > 1024 ** 2) blob = await shrink(file, 1100, false, 'image/webp', 0.7);
      const image = await upload(blob);
      if (server !== from) toast(`"${file.name}" não foi enviado: você trocou de servidor.`);
      else send({ type: 'post', channel: to, text: '', image });
    } catch {
      toast(`Não consegui enviar "${file.name}".`);
    }
  }
  if (!direct.length) return;
  if (!inCall()) { toast('Arquivos vão direto de um PC para o outro: entre num canal de voz com a pessoa e envie por lá.', 7000); return; }
  shareFiles(direct);
  if (mode === 'guild' && view !== voiceChannel) toast(`Oferecido em ${channel(voiceChannel).name}.`);
}

// ---------- Texto formatado (sempre por nós de texto, nunca HTML) ----------
const RICH = /```(?:\w*\n)?([\s\S]+?)```|`([^`\n]+)`|\|\|([\s\S]+?)\|\||\*\*([\s\S]+?)\*\*|__([\s\S]+?)__|~~([\s\S]+?)~~|\*([^*\n]+)\*|(https?:\/\/[^\s<>"]+)|<@!?(\d+)>|<a?:(\w+):\d+>/g;

function rich(text, into = document.createDocumentFragment()) {
  let at = 0;
  for (const m of text.matchAll(RICH)) {
    into.append(text.slice(at, m.index));
    at = m.index + m[0].length;
    const [, block, code, spoiler, bold, under, strike, italic, url, mention, emote] = m;
    const inner = [[spoiler, 'span'], [bold, 'strong'], [under, 'u'], [strike, 's'], [italic, 'em']].find(([v]) => v !== undefined);
    if (block !== undefined) into.append(el('pre', '', block));
    else if (code !== undefined) into.append(el('code', '', code));
    else if (inner) {
      const node = el(inner[1], spoiler !== undefined ? 'spoiler' : '');
      if (spoiler !== undefined) { node.title = 'Clique para ver'; node.onclick = () => node.classList.add('shown'); }
      into.append(rich(inner[0], node));
    } else if (url) {
      const clean = url.replace(/[.,;:!?)\]]+$/, '');
      const a = el('a', '', clean);
      a.href = clean;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      into.append(a, url.slice(clean.length));
    } else if (mention) into.append(el('span', 'mention', `@${people[`d${mention}`]?.name || 'alguém'}`));
    else into.append(`:${emote}:`);
  }
  into.append(text.slice(at));
  return into;
}

// ---------- Mensagens ----------
const feeds = new Map(); // canal -> { el, oldest, more, present, busy }
const hhmm = (ts) => new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const dayOf = (ts) => new Date(ts).toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', year: 'numeric' });
const LEFT_BEHIND = { image: 'imagem', video: 'vídeo', audio: 'áudio' };

function when(ts) {
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(ts).setHours(0, 0, 0, 0)) / 864e5);
  return days === 0 ? `hoje às ${hhmm(ts)}` : days === 1 ? `ontem às ${hhmm(ts)}` : `${new Date(ts).toLocaleDateString('pt-BR')} ${hhmm(ts)}`;
}

function messageRow(m, prev) {
  const x = m.extra || {};
  const joined = prev && prev.author === m.author && m.ts - prev.ts < 7 * 60_000 && dayOf(prev.ts) === dayOf(m.ts) && !x.q;
  const row = el('div', joined ? 'msg joined' : 'msg');
  row._m = m;
  if (m.id) row.dataset.id = m.id;
  const body = el('div', 'body');
  if (joined) row.append(el('time', 'gutter', hhmm(m.ts)));
  else {
    const face = avatar(m.author, m.name ? { name: m.name, photo: m.photo } : undefined);
    row.append(face);
    if (x.q) { const q = el('div', 'quote'); q.append(el('b', '', x.q[0]), ` ${x.q[1]}`); body.append(q); }
    const meta = el('div', 'meta');
    meta.append(el('b', '', m.name || person(m.author).name), el('time', '', when(m.ts)));
    body.append(meta);
  }
  if (m.text) {
    const text = el('div', 'text');
    rich(m.text, text);
    if (/^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\uFE0F|\u200D|\s){1,24}$/u.test(m.text)) text.classList.add('jumbo');
    body.append(text);
  }
  if (m.card) body.append(m.card);
  if (IMAGE_NAME.test(x.img)) {
    const a = el('a', 'picture');
    a.href = `/img/${x.img}`;
    a.target = '_blank';
    const img = new Image();
    img.src = a.href;
    img.alt = 'imagem enviada';
    img.onload = () => { const f = feeds.get(view); if (f && f.stuck) toEnd(f); };
    a.append(img);
    body.append(a);
  }
  for (const [name, about, url] of Array.isArray(x.em) ? x.em : []) {
    const box = el('div', 'embed');
    if (/^https?:\/\//.test(url)) { const a = el('a', '', name || url); a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; box.append(a); }
    else if (name) box.append(el('b', '', name));
    if (about) box.append(el('p', '', about));
    body.append(box);
  }
  if (x.at) body.append(el('div', 'left-behind', `${LEFT_BEHIND[x.at] || 'arquivo'} no Discord`));
  if (Array.isArray(x.re)) {
    const line = el('div', 'reactions');
    for (const [name, count] of x.re) line.append(el('span', '', `${name} ${count}`));
    body.append(line);
  }
  row.append(body);
  if (m.id) {
    const tools = el('div', 'tools');
    const reply = button('ibtn', '', () => setReply(m));
    reply.title = 'Responder';
    reply.innerHTML = icon('reply');
    tools.append(reply);
    if (m.author === me || manager()) {
      const del = button('ibtn', '', () => {
        // o segundo clique confirma
        if (del.classList.contains('sure')) send({ type: 'delete', id: m.id });
        else { del.classList.add('sure'); del.title = 'Clique de novo para apagar'; setTimeout(() => del.classList.remove('sure'), 3000); }
      });
      del.title = 'Apagar';
      del.innerHTML = icon('trash');
      tools.append(del);
    }
    row.append(tools);
  }
  return row;
}

function rows(list, prev = null) {
  const out = document.createDocumentFragment();
  for (const m of list) {
    if (!prev || dayOf(prev.ts) !== dayOf(m.ts)) out.append(el('div', 'day', dayOf(m.ts)));
    out.append(messageRow(m, prev));
    prev = m;
  }
  return out;
}

const lastMessage = (f) => { const all = f.el.querySelectorAll('.msg'); return all.length ? all[all.length - 1]._m : null; };
const toEnd = (f) => { f.el.scrollTop = f.el.scrollHeight; };

function feedOf(id) {
  let f = feeds.get(id);
  if (f) return f;
  f = { id, el: el('div', 'feed'), oldest: null, more: false, present: true, busy: false, stuck: true, loaded: mode === 'code' };
  f.el.hidden = true;
  f.el.addEventListener('scroll', () => {
    if (f.el.hidden) return;
    f.stuck = f.el.scrollHeight - f.el.scrollTop - f.el.clientHeight < 80;
    if (f.stuck && f.present) $('btn-latest').hidden = true;
    if (f.el.scrollTop < 300 && f.more) loadOlder(f);
  });
  $('feeds').append(f.el);
  feeds.set(id, f);
  return f;
}

async function showFeed(id, around) {
  const f = feedOf(id);
  for (const other of feeds.values()) other.el.hidden = other !== f;
  // guarda os canais recentes; os mais antigos saem da memória
  for (const [key, other] of feeds) {
    if (feeds.size <= 8 || mode === 'code') break;
    if (key !== id && key !== voiceChannel) { other.el.remove(); feeds.delete(key); }
  }
  feeds.delete(id);
  feeds.set(id, f);
  $('btn-latest').hidden = f.present;
  if (!f.loaded || around) await loadFeed(f, around);
  else if (f.stuck) toEnd(f);
}

async function loadFeed(f, around) {
  if (f.busy) return;
  f.busy = true;
  try {
    const list = await api(`/api/channels/${f.id}/messages${around ? `?around=${around}` : ''}`);
    if (feeds.get(f.id) !== f) return; // troquei de servidor enquanto carregava
    // cartões da chamada (arquivos oferecidos) só existem aqui: ficam no fim
    const cards = [...f.el.querySelectorAll('.msg')].filter((n) => n._m.card);
    f.el.replaceChildren(rows(list), ...cards);
    f.loaded = true;
    f.oldest = list[0]?.id;
    f.more = list.length >= 60;
    if (!f.more) f.el.prepend(intro(f.id));
    f.present = !around || (channel(f.id)?.last || 0) <= (list[list.length - 1]?.id || 0);
    $('btn-latest').textContent = 'Voltar para as mensagens novas';
    if (f.id === view) $('btn-latest').hidden = f.present;
    const target = around && f.el.querySelector(`[data-id="${around}"]`);
    if (target) { target.scrollIntoView({ block: 'center' }); target.classList.add('found'); setTimeout(() => target.classList.remove('found'), 2500); }
    else toEnd(f);
  } catch {
    if (feeds.get(f.id) === f) toast('Não consegui carregar as mensagens. Tente abrir o canal de novo.');
  } finally {
    f.busy = false;
  }
}

function intro(id) {
  const c = channel(id);
  const box = el('div', 'intro');
  box.append(el('h2', '', c.name), el('p', '', mode === 'code' ? 'Passe o código da sala para os amigos. Nada fica guardado: ao sair, a conversa some.' : 'Este é o começo do canal.'));
  return box;
}

async function loadOlder(f) {
  if (f.busy) return;
  f.busy = true;
  try {
    const list = await api(`/api/channels/${f.id}/messages?before=${f.oldest}`);
    if (feeds.get(f.id) !== f) return;
    f.more = list.length >= 60;
    if (list.length) {
      f.oldest = list[0].id;
      // a primeira mensagem antiga pode passar a continuar a última da página nova
      const first = f.el.querySelector('.msg');
      const height = f.el.scrollHeight - f.el.scrollTop;
      f.el.querySelector('.day')?.remove();
      const again = first ? [first._m] : [];
      if (first) first.remove();
      f.el.prepend(rows([...list, ...again]));
      f.el.scrollTop = f.el.scrollHeight - height;
    }
    if (!f.more) f.el.prepend(intro(f.id));
  } catch { /* tenta de novo na próxima rolagem */ } finally {
    f.busy = false;
  }
}

function addMessage(id, m) {
  const f = feeds.get(id);
  if (!f || !f.loaded || !f.present) return;
  f.el.append(rows([m], lastMessage(f)));
  const mine = m.author === myKey();
  if (id !== view) return;
  if (f.stuck || mine) toEnd(f);
  else { $('btn-latest').textContent = 'Mensagens novas'; $('btn-latest').hidden = false; }
}

/// Cartão de arquivo oferecido na chamada.
function addCallCard(author, card) {
  const id = mode === 'code' ? TEXT : voiceChannel;
  const f = feedOf(id);
  // o autor pode sair depois: o nome e a foto ficam no próprio cartão
  const m = { author, ts: Date.now(), text: '', card, ...person(author) };
  f.el.append(rows([m], lastMessage(f)));
  if (id === view && f.stuck) toEnd(f);
}

function systemLine(text) {
  const f = feedOf(TEXT);
  f.el.append(el('div', 'sys', text));
  if (f.stuck) toEnd(f);
}

function removeMessage(id, mid) {
  const row = feeds.get(id)?.el.querySelector(`[data-id="${mid}"]`);
  if (!row) return;
  const { previousElementSibling: before, nextElementSibling: after } = row;
  row.remove();
  // quem vinha agrupado embaixo precisa voltar a mostrar nome e foto
  if (after?.classList.contains('joined')) after.replaceWith(messageRow(after._m, before?._m || null));
  else if (before?.classList.contains('day') && !after?.classList.contains('msg')) before.remove();
}

function setReply(m) {
  replying = m;
  $('replying').hidden = !m;
  if (!m) return;
  $('replying').querySelector('span').textContent = `Respondendo a ${person(m.author).name}`;
  $('chat-input').focus();
}

function growInput() {
  const input = $('chat-input');
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
}

function sendText() {
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  const quote = replying && [person(replying.author).name, replying.text.slice(0, 160)];
  const ok = mode === 'guild' ? send({ type: 'post', channel: view, text, quote }) : send({ type: 'chat', text });
  if (!ok) { toast('Sem conexão. Sua mensagem continua no campo.'); return; }
  input.value = '';
  drafts.delete(view);
  setReply(null);
  growInput();
}

// ---------- Busca, ir para canal, acessos ----------
async function search() {
  const q = $('search').value.trim();
  const box = $('results');
  if (q.length < 2) { box.hidden = true; return; }
  const from = server;
  let list;
  try { list = await api(`/api/search?server=${from}&q=${encodeURIComponent(q)}`); } catch { toast('A busca falhou. Tente de novo.'); return; }
  if (q !== $('search').value.trim() || from !== server) return;
  const nodes = [el('h3', '', list.length ? `${list.length}${list.length === 50 ? '+' : ''} resultados` : 'Nada encontrado')];
  for (const m of list) {
    const hit = button('hit', '', () => openChannel(m.channel, m.id));
    const meta = el('span', 'meta');
    meta.append(el('b', '', person(m.author).name), el('time', '', when(m.ts)));
    hit.append(el('span', 'where', `#${channel(m.channel)?.name || ''}`), meta, el('span', 'text', m.text.slice(0, 300)));
    nodes.push(hit);
  }
  box.replaceChildren(...nodes);
  box.hidden = false;
}

let repaint = null; // redesenha a janela aberta quando canais ou pessoas mudam
function dialog(...content) {
  const dlg = $('dlg');
  closePopover();
  stopMicTest();
  dlg.className = 'dlg';
  repaint = null;
  dlg.replaceChildren(...content);
  if (!dlg.open) dlg.showModal();
}

const plain = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function openJump() {
  const input = el('input', 'field');
  input.placeholder = 'Ir para qual canal?';
  input.setAttribute('aria-label', 'Ir para canal');
  const list = el('div', 'jump-list');
  let pick = 0;
  const paint = () => {
    const q = plain(input.value.trim());
    const found = channels.filter((c) => plain(c.name).includes(q)).sort((a, b) => (b.last || 0) - (a.last || 0)).slice(0, 9);
    pick = Math.max(0, Math.min(pick, found.length - 1));
    list.replaceChildren(...found.map((c, i) => {
      const row = channelRow(c);
      row.classList.toggle('active', i === pick);
      row.append(el('span', 'where', c.category));
      row.onclick = () => { $('dlg').close(); openChannel(c.id); };
      return row;
    }));
  };
  input.oninput = () => { pick = 0; paint(); };
  input.onkeydown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); pick += e.key === 'ArrowDown' ? 1 : -1; paint(); }
    if (e.key === 'Enter') { e.preventDefault(); list.children[pick]?.click(); }
  };
  paint();
  dialog(input, list);
  input.focus();
}

async function openAccess() {
  const change = (email, remove) => api('/api/members', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, remove }),
  });
  const paint = (data) => {
    const line = (email, note, ...actions) => {
      const row = el('div', 'access');
      const text = el('span', 'vname');
      text.append(el('b', '', email), el('span', '', note));
      row.append(text, ...actions);
      return row;
    };
    const act = (cls, label, email, remove) => button(cls, label, () => change(email, remove).then(paint, () => toast('Não deu certo. Confira o e-mail.')));
    const remove = (email) => sureButton('btn small', 'Tirar', 'Tirar mesmo?', () => change(email, true).then(paint, () => toast('Não consegui tirar.')));
    const form = el('form', 'access-form');
    const input = el('textarea', 'field');
    input.rows = 2;
    input.placeholder = 'E-mails do Google, um por linha ou separados por vírgula';
    form.append(input, el('button', 'btn primary', 'Liberar'));
    form.onsubmit = async (e) => {
      e.preventDefault();
      const bad = [];
      let last = data;
      for (const email of input.value.split(/[\s,;]+/).filter(Boolean)) {
        try { last = await change(email, false); } catch { bad.push(email); }
      }
      paint(last);
      if (bad.length) toast(`E-mail inválido: ${bad.join(', ')}`);
    };
    const nodes = [el('h2', '', 'Pessoas e acessos'), form];
    if (data.requests.length) {
      nodes.push(el('h3', '', 'Pedindo para entrar'));
      for (const r of data.requests) nodes.push(line(r.email, r.name, act('btn small primary', 'Liberar', r.email, false), act('btn small', 'Recusar', r.email, true)));
    }
    nodes.push(el('h3', '', 'Liberados'));
    for (const m of data.members) nodes.push(line(m.email, m.admin ? 'Administra o Orbital' : m.joined ? m.name : 'Ainda não entrou', ...(m.admin ? [] : [remove(m.email)])));
    nodes.push(button('btn', 'Fechar', () => $('dlg').close()));
    dialog(...nodes);
  };
  try { paint(await api('/api/members')); } catch { toast('Não consegui abrir a lista.'); }
}

// ---------- Servidores ----------
/// Pedido sobre o servidor aberto; o id vai junto para nunca valer em outro.
const ask = (type, more) => send({ type, server, ...more });

function renderRail() {
  $('rail-servers').replaceChildren(...servers.map((s) => {
    const b = button('rail-item', '', () => switchServer(s.id));
    if (s.id === 1) b.append(Object.assign(new Image(), { src: '/logo.png', alt: '' }));
    else b.append(el('span', '', s.name.split(/\s+/).slice(0, 2).map((w) => [...w][0] || '').join('').toUpperCase()));
    b.title = s.member ? s.name : `${s.name} (você não faz parte; vê por administrar o Orbital)`;
    b.setAttribute('aria-label', b.title);
    b.classList.toggle('active', s.id === server);
    b.classList.toggle('foreign', !s.member);
    if (s.id === server) b.setAttribute('aria-current', 'true');
    return b;
  }));
}

/// A chamada é de um servidor só: quem está nela confirma antes de sair.
function leavingCall(what, act) {
  if (voiceChannel === null) { act(); return; }
  dialog(el('h2', '', 'Sair da chamada?'), el('p', 'hint', `${what} encerra a sua voz e a sua tela em ${channel(voiceChannel)?.name || 'outro canal'}.`),
    button('btn primary', 'Continuar', () => { $('dlg').close(); act(); }), button('btn', 'Ficar na chamada', () => $('dlg').close()));
}

function switchServer(id) {
  if (id === server) { drawer(null); const f = feeds.get(view); if (f) toEnd(f); return; }
  leavingCall('Trocar de servidor', () => send({ type: 'server-switch', id }));
}

/// Formulário de um campo só, usado nas janelas de servidor.
function askForm(label, placeholder, action, act, value = '') {
  const form = el('form', 'access-form');
  const input = el('input', 'field');
  Object.assign(input, { placeholder, value, maxLength: 40, required: true });
  input.setAttribute('aria-label', label);
  form.append(el('h3', '', label), input, el('button', 'btn primary', action));
  form.onsubmit = (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (text) act(text);
  };
  return form;
}

function openAddServer() {
  const go = (msg) => { $('dlg').close(); leavingCall('Ir para outro servidor', () => { if (!send(msg)) toast('Sem conexão. Tente de novo.'); }); };
  dialog(el('h2', '', 'Adicionar servidor'),
    askForm('Criar um servidor', 'Nome do servidor', 'Criar', (nome) => go({ type: 'server-create', nome })),
    askForm('Entrar com um convite', 'Código que te passaram', 'Entrar', (convite) => go({ type: 'server-join', convite })),
    button('btn', 'Fechar', () => $('dlg').close()));
  $('dlg').querySelector('input').focus();
}

function openServerMenu() {
  const s = current();
  if (!s) return;
  const item = (text, act) => button('btn', text, () => { closePopover(); act(); });
  const head = el('div', 'pop-head');
  head.append(el('b', '', s.name));
  const nodes = [head, item('Membros', openServerMembers)];
  if (VARIOS) nodes.splice(1, 0, item('Convidar pessoas', () => ask('server-invite')));
  if (manager()) {
    nodes.push(item('Canais', openChannels), item('Renomear', () => {
      dialog(el('h2', '', 'Renomear servidor'), askForm('Nome do servidor', s.name, 'Salvar', (nome) => { ask('server-rename', { nome }); $('dlg').close(); }, s.name));
      $('dlg').querySelector('input').select();
    }));
  }
  if (admin) nodes.push(item('Pessoas e acessos', openAccess));
  if (VARIOS && s.member) nodes.push(sureButton('btn', 'Sair do servidor', 'Sair mesmo?', () => { closePopover(); ask('server-leave'); }));
  if (VARIOS && manager()) nodes.push(item('Excluir servidor', () => openDeleteServer(s)));
  popover($('server-head'), ...nodes);
}

/// Apaga tudo e não volta: pede o nome em vez de um segundo clique.
function openDeleteServer(s) {
  dialog(el('h2', '', `Excluir ${s.name}?`), el('p', 'hint', 'Os canais e todas as mensagens somem para todo mundo, e não dá para desfazer.'),
    askForm(`Escreva "${s.name}" para confirmar`, s.name, 'Excluir para sempre', (text) => {
      if (text !== s.name) { toast('O nome não confere.'); return; }
      send({ type: 'server-delete', server: s.id });
      $('dlg').close();
    }));
  $('dlg').querySelector('.primary').className = 'btn danger';
}

function openServerMembers() {
  const paint = () => {
    const keys = Object.keys(people).filter((k) => people[k].member).sort((a, b) => person(a).name.localeCompare(person(b).name));
    const lines = keys.map((key) => {
      const row = el('div', 'access');
      const text = el('span', 'vname');
      text.append(el('b', '', person(key).name), el('span', '', isOwner(key) ? 'Dono do servidor' : people[key].admin ? 'Administra o Orbital' : online.has(key) ? 'Online' : 'Offline'));
      row.append(avatar(key), text);
      if (manager() && !isAdmin(key)) row.append(sureButton('btn small', 'Expulsar', 'Expulsar mesmo?', () => ask('server-kick', { key })));
      return row;
    });
    dialog(el('h2', '', `Membros — ${lines.length}`), ...lines, button('btn', 'Fechar', () => $('dlg').close()));
    repaint = paint;
  };
  paint();
}

function openChannels() {
  const kind = el('select', 'field');
  kind.append(new Option('Texto', 'text'), new Option('Voz', 'voice'));
  kind.setAttribute('aria-label', 'Tipo do canal');
  const form = askForm('Criar canal', 'Nome do canal', 'Criar', (nome) => {
    if (ask('channel-create', { nome, kind: kind.value })) form.querySelector('input').value = '';
  });
  form.querySelector('input').after(kind);
  const paint = () => {
    const texts = channels.filter((c) => c.kind === 'text').length;
    const lines = channels.map((c) => {
      const row = el('div', 'access');
      row.innerHTML = icon(c.kind === 'voice' ? 'vol' : 'hash');
      row.append(el('span', 'vname', c.name));
      if (c.kind === 'voice' || texts > 1) row.append(sureButton('btn small', 'Apagar', 'Apagar com as mensagens?', () => ask('channel-delete', { id: c.id })));
      return row;
    });
    dialog(el('h2', '', 'Canais'), form, el('h3', '', 'Canais do servidor'), ...lines, button('btn', 'Fechar', () => $('dlg').close()));
    repaint = paint;
    form.querySelector('input').focus();
  };
  paint();
}

function openInvite(code) {
  const field = el('input', 'field');
  Object.assign(field, { value: code, readOnly: true });
  field.setAttribute('aria-label', 'Código do convite');
  field.onclick = () => field.select();
  const nodes = [el('h2', '', `Convite para ${title}`), field,
    el('p', 'hint', 'Quem já entra no Orbital usa este código no botão + da barra de servidores.'),
    button('btn primary', 'Copiar convite', async () => {
      try { await navigator.clipboard.writeText(code); toast('Convite copiado.', 2500); } catch { field.select(); toast('Não consegui copiar. Copie o código selecionado.'); }
    })];
  if (manager()) nodes.push(sureButton('btn', 'Trocar o código', 'O código atual para de valer. Trocar?', () => ask('server-invite', { trocar: true })));
  nodes.push(button('btn', 'Fechar', () => $('dlg').close()));
  dialog(...nodes);
}

/// Limpa da tela o que era do servidor anterior.
function clearServer() {
  closeGame();
  if (view !== null) drafts.set(view, $('chat-input').value);
  if (voiceChannel !== null) {
    voiceChannel = null; // antes do endCall, para ele não mandar estado ao servidor novo
    endCall();
    chime(false);
  }
  for (const f of feeds.values()) f.el.remove();
  feeds.clear();
  view = null;
  online = new Map();
  voiceRoster = {};
  setDoing(null);
  $('search').value = '';
  $('results').hidden = true;
  setReply(null);
  closePopover();
  if ($('dlg').open && !$('dlg').classList.contains('settings')) $('dlg').close();
}

/// Abre o canal de texto onde a pessoa parou neste servidor, ou o mais movimentado.
function openSomeChannel() {
  const texts = channels.filter((c) => c.kind === 'text');
  const last = store.get(`orbital-last-${server}`, store.get('orbital-last', null));
  openChannel((texts.find((c) => c.id === last) || texts.reduce((a, b) => ((b.last || 0) > (a.last || 0) ? b : a))).id);
}

// ---------- Atualização ----------
// No navegador, recarregar já traz a versão nova. Os apps não têm esse botão, então recebem um aviso.
const PAGINA = document.querySelector('meta[name=versao]').content;
/// versionCode do app do Android; 0 fora dele. As duas primeiras versões não se identificavam.
const APK = Number(navigator.userAgent.match(/OrbitalApp\/(\d+)/)?.[1]) || (/; wv\)/.test(navigator.userAgent) ? 2 : /Pixel 9\).* Chrome\/131\.0\.0\.0 /.test(navigator.userAgent) ? 1 : 0);
const NO_APP = APK > 0 || !!window.chrome?.webview;

async function checkUpdate() {
  if (!NO_APP) return;
  const v = await fetch('/api/versao', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
  if (!v) return;
  if (APK && v.apk > APK) offerUpdate('apk');
  else if (v.pagina !== PAGINA) offerUpdate('pagina');
}

function offerUpdate(what) {
  if (!NO_APP || $('update').dataset.what === 'apk') return;
  $('update').dataset.what = what;
  $('update').hidden = false;
}

$('btn-update').onclick = () => {
  if ($('update').dataset.what === 'pagina') { location.reload(); return; }
  $('btn-update').textContent = 'Baixando…';
  $('btn-update').disabled = true;
  setTimeout(() => { $('btn-update').textContent = 'Atualizar'; $('btn-update').disabled = false; }, 15000);
  location.href = '/baixar/OrbitalChat.apk';
};
checkUpdate();
setInterval(checkUpdate, 3 * 60 * 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkUpdate(); });

// ---------- Conexão ----------
function join(e) {
  e.preventDefault();
  myName = $('input-name').value.trim();
  myRoom = $('input-room').value.trim().toLowerCase();
  if (!myName || !myRoom) return;
  localStorage.setItem('orbital-name', myName);
  localStorage.setItem('orbital-room', myRoom);
  mode = 'code';
  connect();
}

function connect() {
  // o app Tauri abre a página do próprio disco e traz o servidor junto
  ws = new WebSocket(window.__TAURI__
    ? localStorage.getItem('orbital-server') || 'ws://localhost:3000'
    : `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`);
  ws.onopen = () => send(mode === 'guild' ? { type: 'enter', server: server ?? store.get('orbital-guild', null) } : { type: 'join', name: myName, room: myRoom });
  ws.onmessage = (event) => { const msg = JSON.parse(event.data); handlers[msg.type]?.(msg); };
  ws.onclose = async () => {
    if ($('app').hidden) {
      $('join-error').textContent = 'Não foi possível conectar ao servidor. Tente de novo.';
      $('join-error').hidden = false;
      return;
    }
    $('conn-status').textContent = 'reconectando…';
    closePeers();
    if (mode === 'guild') {
      // acesso retirado ou sessão vencida: volta para a entrada
      const who = await fetch('/api/me').then((r) => r.json()).catch(() => null);
      if (who && !who.user) { location.reload(); return; }
    }
    setTimeout(connect, 2000);
  };
}

function openApp() {
  $('join-screen').hidden = true;
  $('app').hidden = false;
  $('app').classList.toggle('code', mode === 'code');
  $('server-name').textContent = title;
  $('rail-home').title = title;
  $('rail-home').hidden = mode === 'guild';
  $('rail-servers').hidden = mode !== 'guild';
  $('rail-add').hidden = mode !== 'guild' || !VARIOS;
  $('conn-status').textContent = 'online';
  $('search-box').hidden = mode !== 'guild';
  paintMe();
}

let abriuJogo = false; // ?jogo=1 (app do Boteco) abre o jogo uma vez
const handlers = {
  // sala por código, ou a malha do canal de voz em que acabei de entrar
  joined(msg) {
    if (mode === 'guild' && String(voiceChannel) !== msg.room) return; // já mudei de canal
    const back = myId !== null;
    closePeers();
    myId = msg.id;
    relay = msg.relay || null;
    if (mode === 'code') {
      title = msg.room;
      channels = [{ id: TEXT, category: 'Texto', name: 'geral', kind: 'text' }, { id: VOICE, category: 'Voz', name: 'Órbita', kind: 'voice' }];
      if (!back) feedOf(TEXT).el.append(intro(TEXT));
      openApp();
      if (!back) openChannel(TEXT);
    } else chime(true);
    for (const p of msg.peers) createPeer(p);
    broadcastState();
  },
  'peer-joined'({ peer }) {
    createPeer(peer);
    broadcastState(); // para quem chegou ver nosso estado
    chime(true);
    notify(`${peer.name} entrou na chamada.`);
    if (mode === 'code') systemLine(`${peer.name} entrou na sala.`);
  },
  'peer-left'(msg) {
    closePeer(msg.id);
    callChanged();
    chime(false);
    if (mode === 'code') systemLine(`${msg.name || 'Alguém'} saiu da sala.`);
  },
  'peer-state'(msg) { peerState(msg.id, msg.state); },
  signal(msg) { handleSignal(msg.from, msg.data); },
  chat(msg) { addMessage(TEXT, { author: msg.from, ts: msg.at, text: msg.text, name: msg.name, photo: person(msg.from).photo }); },

  // servidores com login: chega ao entrar e a cada troca de servidor
  welcome(msg) {
    checkUpdate(); // subir versão derruba a conexão: ao voltar já se sabe
    const back = !$('app').hidden;
    const same = server === msg.server;
    if (back && !same) clearServer();
    ({ me, admin, server, servers, channels, people } = msg);
    title = current()?.name || 'Orbital';
    myId = msg.conn;
    store.set('orbital-guild', server);
    // primeira visita ao servidor: o histórico que já estava lá não conta como novidade
    const visited = store.get('orbital-visited', seen ? [1] : []);
    seen ||= {};
    if (!visited.includes(server)) {
      for (const c of channels) seen[c.id] = c.last || 0;
      store.set('orbital-seen', seen);
      store.set('orbital-visited', [...visited, server]);
    }
    if (!folded) { // categorias sem nenhuma mensagem começam fechadas
      const calls = channels.find((c) => c.kind === 'voice')?.category; // a voz fica sempre à mão
      const alive = new Set([calls, ...channels.filter((c) => c.last).map((c) => c.category)]);
      folded = [...new Set(channels.map((c) => c.category))].filter((c) => !alive.has(c));
    }
    openApp();
    renderRail();
    $('btn-stickers').hidden = false;
    loadStickers();
    pollGame();
    if (back && same) { // a conexão caiu e voltou
      for (const f of feeds.values()) f.loaded = false;
      if (voiceChannel !== null && !channel(voiceChannel)) lostCall();
      if (voiceChannel !== null) send({ type: 'voice', channel: voiceChannel });
      if (channel(view)) { showFeed(view); callChanged(); tellChannel(); } else openSomeChannel();
      return;
    }
    openSomeChannel();
    if (!abriuJogo && new URLSearchParams(location.search).get('jogo') === '1') { abriuJogo = true; toggleGame(); }
  },
  servers(msg) {
    servers = msg.servers;
    title = current()?.name || title;
    $('server-name').textContent = title;
    renderRail();
    callChanged();
    repaint?.();
  },
  channels(msg) {
    channels = msg.channels;
    for (const [id, f] of feeds) if (!channel(id)) { f.el.remove(); feeds.delete(id); }
    if (voiceChannel !== null && !channel(voiceChannel)) lostCall();
    if (!channel(view)) { view = null; openSomeChannel(); } else callChanged();
    repaint?.();
  },
  'server-invite'(msg) { if (msg.server === server) openInvite(msg.convite); },
  'server-error'(msg) { toast(msg.text); },
  roster(msg) {
    online = new Map(Object.entries(msg.online));
    voiceRoster = msg.voice;
    paintMe();
    callChanged();
  },
  person(msg) {
    people[msg.key] = msg;
    if (msg.key === me) paintMe();
    callChanged();
    repaint?.();
  },
  kicked({ by }) {
    hangUp();
    toast(`${by} tirou você da chamada.`);
  },
  'person-left'(msg) {
    if (people[msg.key]) people[msg.key].member = false;
    callChanged();
    repaint?.();
  },
  message({ message: m }) {
    const c = channel(m.channel);
    if (!c) return;
    c.last = m.id;
    addMessage(c.id, m);
    if (c.id === view) tellMessage(m);
    if ((c.id === view && !document.hidden) || m.author === me) markSeen(c.id);
    renderTree();
  },
  deleted(msg) { removeMessage(msg.channel, msg.id); if (msg.channel === view) tell({ saru: 'apagou', id: msg.id }); },
};

/// O canal de voz em que eu estava foi apagado.
function lostCall() {
  hangUp();
  toast('O canal de voz foi apagado.');
}

function leave() {
  closePopover();
  if (ws) { ws.onclose = null; ws.close(); }
  endCall();
  location.reload();
}

async function logout() {
  await fetch('/auth/logout', { method: 'POST' }).catch(() => {});
  leave();
}

// ---------- Ligações da interface ----------
function drawer(which) {
  for (const id of ['sidebar', 'rail']) $(id).classList.toggle('open', which === 'sidebar');
  $('members').classList.toggle('open', which === 'members');
  $('shade').hidden = !which;
}

$('join-form').addEventListener('submit', join);
$('btn-photo').onclick = () => $('pick-photo').click();
$('pick-photo').onchange = (e) => { if (e.target.files[0]) choosePhoto(e.target.files[0]); e.target.value = ''; };
$('btn-file').onclick = () => $('pick-file').click();
$('pick-file').onchange = (e) => { sendFiles([...e.target.files]); e.target.value = ''; };
$('btn-mic').onclick = toggleMute;
$('btn-deafen').onclick = toggleDeafen;
$('game-mic').onclick = toggleMute;
$('game-ear').onclick = toggleDeafen;
$('btn-stickers').onclick = openStickers;
for (const b of document.querySelectorAll('.near')) b.onclick = stopNearby;
$('btn-share').onclick = toggleShare;
$('btn-voice').onclick = startMic;
$('btn-hang').onclick = hangUp;
$('btn-jogo').onclick = toggleGame;
$('rail-jogo').onclick = toggleGame;
$('voice-where').onclick = () => { if (mode === 'guild') openChannel(voiceChannel); };
$('quality').onchange = changeQuality;
$('btn-me').onclick = () => openProfile($('btn-me'));
$('btn-gear').onclick = () => openSettings();
$('server-head').onclick = () => (mode === 'code' ? copyRoom() : openServerMenu());
$('rail-home').onclick = () => { const f = feeds.get(view); if (f) toEnd(f); };
$('rail-jump').onclick = openJump;
$('rail-add').onclick = openAddServer;
$('btn-menu').onclick = () => drawer('sidebar');
$('shade').onclick = () => drawer(null);
$('btn-members').onclick = () => {
  if (innerWidth <= 900) { drawer('members'); return; }
  const hide = $('app').classList.toggle('alone');
  store.set('orbital-alone', hide);
};
$('replying').querySelector('button').onclick = () => setReply(null);
$('btn-latest').onclick = () => {
  const f = feeds.get(view);
  $('btn-latest').hidden = true;
  if (f.present) toEnd(f);
  else loadFeed(f);
};
$('search').addEventListener('input', () => { clearTimeout(search.timer); search.timer = setTimeout(search, 250); });
$('chat-form').addEventListener('submit', (e) => { e.preventDefault(); sendText(); });
$('chat-input').addEventListener('input', growInput);
$('chat-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendText(); }
  if (e.key === 'Escape') setReply(null);
});
$('chat-input').addEventListener('paste', (e) => {
  if (e.clipboardData.files.length) { e.preventDefault(); sendFiles([...e.clipboardData.files]); }
});
$('dlg').addEventListener('close', () => { if ($('dlg').open) return; repaint = null; stopMicTest(); $('dlg').replaceChildren(); });
if (navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', fillDevices);
$('dlg').addEventListener('click', (e) => { if (e.target === $('dlg')) $('dlg').close(); });
document.addEventListener('pointerdown', (e) => {
  if (!$('pop').hidden && !$('pop').contains(e.target)) closePopover();
});
document.addEventListener('keydown', (e) => {
  if ($('app').hidden) return;
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (e.key === 'Escape') { closePopover(); drawer(null); if (focusedTile !== null) { focusedTile = null; layoutStage(); } }
  if (mod && key === 'k') { e.preventDefault(); openJump(); }
  if (mod && e.shiftKey && key === 'm') { e.preventDefault(); toggleMute(); }
  if (mod && e.shiftKey && key === 'd') { e.preventDefault(); toggleDeafen(); }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && view !== null) markSeen(view); });
const dragging = (e) => !$('app').hidden && e.dataTransfer?.types.includes('Files');
window.addEventListener('dragover', (e) => { e.preventDefault(); $('drop').hidden = !dragging(e); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('drop').hidden = true; });
window.addEventListener('drop', (e) => {
  e.preventDefault();
  $('drop').hidden = true;
  if (dragging(e)) sendFiles([...e.dataTransfer.files]);
});

// Oferece o app só no Windows, fora do próprio app e se o servidor tiver o arquivo
if (/Windows/.test(navigator.userAgent) && !(window.chrome && window.chrome.webview)) {
  fetch('/baixar/OrbitalChat.exe', { method: 'HEAD' }).then((r) => {
    if (!r.ok) return;
    const size = r.headers.get('content-length');
    for (const link of document.querySelectorAll('.download')) {
      const span = link.querySelector('span');
      if (span && size) span.textContent = ` (${Math.ceil(size / 1024)} KB)`;
      link.hidden = false;
    }
  }).catch(() => {});
}

$('input-name').value = localStorage.getItem('orbital-name') || '';
$('input-room').value = localStorage.getItem('orbital-room') || '';
$('app').classList.toggle('alone', store.get('orbital-alone', false));
new ResizeObserver(() => { if (tiles.size && !$('stage').hidden) layoutStage(); }).observe($('stage'));
paintJoinPhoto();
const savedQuality = localStorage.getItem('orbital-quality');
if (BITRATE[savedQuality]) $('quality').value = savedQuality;

// Quem já tem conta liberada entra direto; sem login configurado, só a sala por código.
fetch('/api/me').then((r) => (r.ok ? r.json() : {})).catch(() => ({})).then(({ login, user }) => {
  canLogin = !!login;
  $('google').hidden = !canLogin;
  $('join-form').hidden = canLogin;
  if (user) { mode = 'guild'; connect(); }
});
