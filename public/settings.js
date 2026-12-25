'use strict';

// Preferências deste aparelho (localStorage) e a janela de Configurações.
// Carrega antes de tudo para o tema e o zoom já valerem no primeiro desenho.

const prefs = {
  mic: '', sink: '', micVol: 100, outVol: 100, noise: true, echo: true,
  notify: false, theme: 'dark', zoom: 100,
};
try { Object.assign(prefs, JSON.parse(localStorage.getItem('orbital-prefs'))); } catch { /* fica o padrão */ }

function setPref(key, value) {
  prefs[key] = value;
  localStorage.setItem('orbital-prefs', JSON.stringify(prefs));
}

function applyLook() {
  const root = document.documentElement;
  root.dataset.theme = prefs.theme;
  root.style.zoom = prefs.zoom / 100;
  root.style.setProperty('--zoom', prefs.zoom / 100); // as medidas em dvh descontam o zoom
}
applyLook();

/// Avisa quem está com o Orbital em segundo plano.
function notify(text) {
  if (!prefs.notify || !document.hidden || !window.Notification || Notification.permission !== 'granted') return;
  try { new Notification(title, { body: text, icon: '/logo.png' }); } catch { /* alguns celulares não deixam */ }
}

// ---------- Peças ----------
function setting(label, control, hint) {
  const row = el('label', 'setting');
  row.append(el('span', '', label), control);
  if (hint) row.append(el('span', 'hint', hint));
  return row;
}

function choice(options, value, onchange) {
  const select = el('select', 'field');
  select.append(...options.map(([v, text]) => new Option(text, v)));
  select.value = options.some(([v]) => String(v) === String(value)) ? value : options[0][0];
  select.onchange = () => onchange(select.value);
  return select;
}

function toggle(label, hint, on, onchange) {
  const row = el('label', 'setting toggle');
  const text = el('span', '', label);
  text.append(el('span', 'hint', hint));
  const input = el('input', 'switch');
  input.type = 'checkbox';
  input.checked = on;
  input.onchange = () => onchange(input.checked, input);
  row.append(text, input);
  return row;
}

/// 0 a 200%, com encaixe em 100%.
function percent(label, key, onchange) {
  const box = el('div', 'volume');
  const top = el('div', 'volume-top');
  const out = el('output');
  top.append(el('span', '', label), out);
  const range = el('input');
  Object.assign(range, { type: 'range', min: 0, max: 200, step: 1, value: prefs[key] });
  range.setAttribute('aria-label', label);
  const paint = () => {
    out.textContent = `${prefs[key]}%`;
    range.value = prefs[key];
    range.style.setProperty('--pos', `${prefs[key] / 2}%`);
  };
  range.oninput = () => {
    const v = Number(range.value);
    setPref(key, Math.abs(v - 100) < 5 ? 100 : v);
    paint();
    onchange();
  };
  paint();
  box.append(top, range);
  return box;
}

// ---------- Teste do microfone ----------
let micTest = null; // { stream, node, timer }

function stopMicTest() {
  if (!micTest) return;
  clearInterval(micTest.timer);
  micTest.node.disconnect();
  for (const t of micTest.stream.getTracks()) t.stop();
  micTest = null;
}

async function startMicTest(bar) {
  // na chamada usa uma cópia: funciona mesmo com o microfone fechado e não abre o dela
  const stream = micRaw ? new MediaStream(micRaw.getAudioTracks().map((t) => t.clone())) : await captureMic();
  if (!bar.isConnected) { for (const t of stream.getTracks()) t.stop(); return; }
  stopMicTest();
  for (const t of stream.getTracks()) t.enabled = true;
  const node = audio().createMediaStreamSource(stream);
  audioCtx.resume();
  const meter = meterFor(node);
  micTest = { stream, node, timer: setInterval(() => { bar.value = Math.min(1, level(meter) * prefs.micVol / 100 / 30); }, 60) };
}

// ---------- Páginas ----------
function accountPage() {
  const face = el('div', 'set-face');
  const photo = button('photo', '', () => $('pick-photo').click());
  photo.title = 'Trocar foto';
  const pic = avatar(myKey());
  pic.id = 'set-avatar';
  photo.append(pic);
  face.append(photo, button('btn', 'Trocar foto', () => $('pick-photo').click()));

  const form = el('form', 'set-name');
  const input = el('input', 'field');
  input.value = person(myKey()).name;
  input.maxLength = 40;
  input.required = true;
  input.setAttribute('aria-label', 'Nome exibido');
  form.append(input, el('button', 'btn primary', 'Salvar'));
  form.onsubmit = (e) => {
    e.preventDefault();
    const name = input.value.trim();
    if (!name) return;
    if (mode === 'guild') { send({ type: 'profile', name }); toast('Nome salvo.'); return; }
    localStorage.setItem('orbital-name', name);
    toast('Nome salvo. Vale na próxima vez que você entrar na sala.');
  };
  const row = el('div', 'setting');
  row.append(el('span', '', 'Nome exibido'), form);
  const nodes = [face, row];
  if (mode === 'guild') {
    if (admin) nodes.push(button('btn', 'Pessoas e acessos', openAccess));
    nodes.push(button('btn danger', 'Sair da conta', logout));
  } else {
    nodes.push(button('btn', 'Copiar código da sala', copyRoom), button('btn danger', 'Sair da sala', leave));
  }
  return nodes;
}

function voicePage() {
  const bar = el('progress', 'mic-bar');
  bar.max = 1;
  bar.value = 0;
  // microfone ou filtro trocado: a chamada e o teste passam a usar o novo
  const remic = async () => {
    const testing = !!micTest;
    stopMicTest();
    await restartMic();
    if (testing) await startMicTest(bar).catch(micError);
  };
  const mic = choice([['', 'Padrão do sistema']], '', (v) => { setPref('mic', v); remic(); });
  const sink = choice([['', 'Padrão do sistema']], '', (v) => { setPref('sink', v); applySinks(); });
  mic.id = 'set-mic';
  sink.id = 'set-sink';
  const canSink = 'setSinkId' in HTMLMediaElement.prototype;
  sink.disabled = !canSink;

  const test = button('btn', 'Testar microfone', async () => {
    if (micTest) stopMicTest();
    else {
      try { await startMicTest(bar); fillDevices(); } catch (err) { micError(err); }
    }
    test.textContent = micTest ? 'Parar teste' : 'Testar microfone';
    if (!micTest) bar.value = 0;
  });
  const tester = el('div', 'mic-test');
  tester.append(test, bar);

  const quality = choice([...$('quality').options].map((o) => [o.value, `${o.textContent} FPS`]), $('quality').value, (v) => {
    $('quality').value = v;
    changeQuality();
  });
  queueMicrotask(fillDevices);
  return [
    setting('Microfone', mic),
    percent('Volume do microfone', 'micVol', micVolumeChanged),
    tester,
    toggle('Reduzir ruído', 'Corta ventilador, teclado e barulho de fundo.', prefs.noise, (on) => { setPref('noise', on); remic(); }),
    toggle('Cancelar eco', 'Evita que os outros ouçam a própria voz. Deixe ligado se usar caixa de som.', prefs.echo, (on) => { setPref('echo', on); remic(); }),
    setting('Fone ou caixa de som', sink, canSink ? '' : 'Este navegador só usa a saída padrão do sistema.'),
    percent('Volume geral da chamada', 'outVol', applyVolumes),
    setting('Qualidade da sua tela', quality, 'Vale na hora, mesmo com a tela já aberta.'),
  ];
}

async function fillDevices() {
  if (!$('set-mic')) return;
  let found = [];
  try { found = await navigator.mediaDevices.enumerateDevices(); } catch { /* sem HTTPS */ }
  for (const [id, kind, key, word] of [['set-mic', 'audioinput', 'mic', 'Microfone'], ['set-sink', 'audiooutput', 'sink', 'Saída']]) {
    const select = $(id);
    if (!select) continue;
    // 'default' e 'communications' repetem aparelhos; sem permissão o id vem vazio
    const list = found.filter((d) => d.kind === kind && d.deviceId && !['default', 'communications'].includes(d.deviceId));
    select.replaceChildren(new Option('Padrão do sistema', ''), ...list.map((d, i) => new Option(d.label || `${word} ${i + 1}`, d.deviceId)));
    select.value = list.some((d) => d.deviceId === prefs[key]) ? prefs[key] : '';
  }
}

function peoplePage() {
  const nodes = [];
  for (const peer of peers.values()) {
    const card = el('div', 'set-person');
    const head = el('div', 'pop-head');
    head.append(avatar(peer.key), el('b', '', peerName(peer)));
    card.append(head, volumeControl(peer.vol, 'Volume da voz', () => applyVolume(peer)));
    if (peer.screen) card.append(volumeControl(peer.screenVol, 'Volume da tela', () => applyVolume(peer)));
    nodes.push(card);
  }
  const hint = nodes.length
    ? 'Só muda o que você ouve. Também dá para clicar na pessoa durante a chamada.'
    : 'Entre numa chamada para ajustar o volume de cada pessoa.';
  return [el('p', 'hint', hint), ...nodes];
}

function noticePage() {
  const on = prefs.notify && !!window.Notification && Notification.permission === 'granted';
  return [toggle('Avisar quando alguém entrar na chamada', 'Aparece quando o Orbital está em segundo plano.', on, async (want, input) => {
    if (want && (!window.Notification || await Notification.requestPermission() !== 'granted')) {
      input.checked = false;
      toast('As notificações estão bloqueadas. Libere no cadeado ao lado do endereço.');
      return;
    }
    setPref('notify', want);
  })];
}

function lookPage() {
  return [
    setting('Tema', choice([['dark', 'Escuro'], ['light', 'Claro']], prefs.theme, (v) => { setPref('theme', v); applyLook(); })),
    setting('Tamanho da interface', choice([80, 90, 100, 110, 120, 130].map((v) => [v, `${v}%`]), prefs.zoom, (v) => { setPref('zoom', Number(v)); applyLook(); })),
  ];
}

const PAGES = {
  conta: ['Minha conta', accountPage],
  voz: ['Voz e vídeo', voicePage],
  volumes: ['Volumes', peoplePage],
  avisos: ['Notificações', noticePage],
  aparencia: ['Aparência', lookPage],
};

function openSettings(first = 'conta') {
  const nav = el('nav', 'set-nav');
  nav.setAttribute('aria-label', 'Configurações');
  const body = el('div', 'set-body');
  const show = (id) => {
    stopMicTest();
    for (const b of nav.children) {
      b.classList.toggle('active', b.dataset.page === id);
      b.setAttribute('aria-current', b.dataset.page === id);
    }
    body.replaceChildren(el('h2', '', PAGES[id][0]), ...PAGES[id][1]());
    body.scrollTop = 0;
  };
  for (const [id, [name]] of Object.entries(PAGES)) {
    const b = button('channel', '', () => show(id));
    b.append(el('span', '', name));
    b.dataset.page = id;
    nav.append(b);
  }
  const close = button('ibtn set-close', '', () => $('dlg').close());
  close.title = 'Fechar';
  close.innerHTML = icon('x');
  dialog(nav, body, close);
  $('dlg').classList.add('settings');
  show(first);
  nav.querySelector('.active').focus();
}
