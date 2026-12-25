'use strict';
/* Orbital Chat — camada de recursos sociais.
   Estende o cliente do Gapigo sem reescrever o que ele fez: usa os mesmos
   globais (ws, peers, myName, toast, addMessage) e um canal "ext" que o
   servidor apenas repassa para a sala. Preferências, stickers, soundboard,
   favoritos e cargos ficam salvos neste aparelho (sem servidor de contas). */
(() => {
  const $f = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { toast('Espaço local cheio: apague stickers ou sons antigos.'); } },
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const DATA_IMG = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;
  const DATA_AUDIO = /^data:audio\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+$/i;

  // ---------- canal ext ----------
  let hookedWs = null;
  function sendExt(kind, data) {
    if (typeof ws !== 'undefined' && ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'ext', kind, data }));
      return true;
    }
    return false;
  }
  setInterval(() => {
    if (typeof ws !== 'undefined' && ws && ws !== hookedWs) {
      hookedWs = ws;
      ws.addEventListener('message', (ev) => {
        let msg; try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'ext') onExt(msg);
        if (msg.type === 'joined') { sendProfile(); sendExt('roles-sync-req', {}); }
        if (msg.type === 'peer-joined') { sendProfile(); }
      });
    }
  }, 400);

  function beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = 880; g.gain.setValueAtTime(.12, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(.001, ctx.currentTime + .35);
      o.connect(g).connect(ctx.destination); o.start(); o.stop(ctx.currentTime + .36);
    } catch {}
  }
  function notify(title, body) {
    beep();
    if (settings.notifications && 'Notification' in window) {
      if (Notification.permission === 'granted') { try { new Notification(title, { body }); } catch {} }
      else if (Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    }
    toast(`${title}: ${body}`);
  }

  // ---------- 1. Menções ----------
  const input = $f('chat-input');
  const pop = document.createElement('div');
  pop.className = 'mention-pop'; pop.hidden = true;
  $f('chat-form').appendChild(pop);
  let popItems = []; let popSel = 0;
  function mentionNames() {
    const names = ['todos', 'all'];
    for (const p of peers.values()) names.push(p.name);
    return names;
  }
  input.addEventListener('input', () => {
    const m = input.value.slice(0, input.selectionStart).match(/@([\p{L}\p{N}_-]*)$/u);
    if (!m) { pop.hidden = true; return; }
    const q = m[1].toLowerCase();
    popItems = mentionNames().filter((n) => n.toLowerCase().startsWith(q)).slice(0, 8);
    if (!popItems.length) { pop.hidden = true; return; }
    popSel = 0;
    pop.innerHTML = popItems.map((n, i) =>
      `<button type="button" data-i="${i}" class="${i === 0 ? 'sel' : ''}">@${esc(n)}${n === 'todos' || n === 'all' ? ' <small>· marca todo mundo</small>' : ''}</button>`).join('');
    pop.hidden = false;
    pop.querySelectorAll('button').forEach((b) => b.addEventListener('mousedown', (e) => {
      e.preventDefault(); pickMention(popItems[Number(b.dataset.i)]);
    }));
  });
  function pickMention(name) {
    const pos = input.selectionStart;
    input.value = input.value.slice(0, pos).replace(/@([\p{L}\p{N}_-]*)$/u, `@${name} `) + input.value.slice(pos);
    pop.hidden = true; input.focus();
  }
  input.addEventListener('keydown', (e) => {
    if (pop.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      popSel = (popSel + (e.key === 'ArrowDown' ? 1 : -1) + popItems.length) % popItems.length;
      pop.querySelectorAll('button').forEach((b, i) => b.classList.toggle('sel', i === popSel));
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault(); e.stopPropagation(); pickMention(popItems[popSel]);
    } else if (e.key === 'Escape') pop.hidden = true;
  }, true);

  // destaca menções nas mensagens e avisa quando marcam você
  const seenMsg = new WeakSet();
  new MutationObserver(() => {
    document.querySelectorAll('#messages .msg').forEach((msg) => {
      if (seenMsg.has(msg)) return; seenMsg.add(msg);
      const textEl = msg.querySelector('.text');
      const author = msg.querySelector('.meta strong')?.textContent || '';
      if (textEl) {
        const raw = textEl.textContent;
        textEl.innerHTML = esc(raw).replace(/@([\p{L}\p{N}_-]+)/gu, (all, n) => {
          const mine = n.toLowerCase() === (myName || '').toLowerCase() || ['todos', 'all'].includes(n.toLowerCase());
          return `<span class="mention${mine ? ' me' : ''}">@${esc(n)}</span>`;
        });
        const mentionsMe = new RegExp(`@(${['todos', 'all', (myName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')].join('|')})\\b`, 'iu').test(raw);
        if (mentionsMe && author && author !== myName) {
          msg.classList.add('mentioned');
          notify(`@${author} marcou você`, raw.slice(0, 120));
        }
      }
      // clicar no autor/avatar abre o cartão de perfil
      msg.querySelector('.avatar')?.addEventListener('click', () => openProfile(author));
      msg.querySelector('.meta strong')?.addEventListener('click', () => openProfile(author));
    });
    decorateTiles(); decorateRows();
  }).observe($f('messages'), { childList: true });

  // ---------- painel de expressão (emojis, stickers, soundboard) ----------
  const panel = document.createElement('div');
  panel.className = 'fx-panel'; panel.hidden = true;
  panel.innerHTML = `
    <div class="fx-tabs">
      <button data-tab="emoji" class="on">😀 Emojis</button>
      <button data-tab="sticker">🖼 Stickers</button>
      <button data-tab="sound">🔊 Soundboard</button>
      <button data-tab="roles">🏷 Cargos</button>
    </div>
    <div data-pane="emoji"><div class="fx-grid" id="fx-emojis"></div></div>
    <div data-pane="sticker" hidden>
      <div class="fx-stickers" id="fx-stickers"></div>
      <div class="fx-row"><button class="btn" id="fx-sticker-add">＋ Subir imagem como sticker</button></div>
      <p class="fx-hint">PNG, JPG, WebP ou GIF até 512 KB. Fica salvo neste aparelho e é enviado para a sala ao clicar.</p>
    </div>
    <div data-pane="sound" hidden>
      <div class="sb-grid" id="fx-sounds"></div>
      <div class="fx-row"><button class="btn" id="fx-sound-add">＋ Subir áudio</button></div>
      <p class="fx-hint">MP3, WAV ou OGG até 1,5 MB. Ao clicar, toca para todo mundo na call.</p>
    </div>
    <div data-pane="roles" hidden>
      <div id="fx-roles"></div>
      <div class="fx-row">
        <input type="text" id="fx-role-name" placeholder="Nome do cargo (ex.: Admin)" style="flex:1">
        <input type="color" id="fx-role-color" value="#2dd4bf">
        <button class="btn primary" id="fx-role-add">Criar cargo</button>
      </div>
      <p class="fx-hint">Depois de criar, escolha o cargo de cada pessoa na lista. A divisão aparece agrupada em “Na sala” e sincroniza com a turma.</p>
    </div>`;
  document.body.appendChild(panel);
  panel.querySelectorAll('.fx-tabs button').forEach((b) => b.addEventListener('click', () => {
    panel.querySelectorAll('.fx-tabs button').forEach((x) => x.classList.toggle('on', x === b));
    panel.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== b.dataset.tab; });
    if (b.dataset.tab === 'roles') renderRolesPanel();
  }));
  function togglePanel(tab) {
    const was = panel.hidden;
    panel.hidden = !was ? true : false;
    if (!panel.hidden && tab) panel.querySelector(`[data-tab="${tab}"]`)?.click();
  }
  const emojiBtn = document.createElement('button');
  emojiBtn.type = 'button'; emojiBtn.className = 'fx-btn'; emojiBtn.textContent = '😀';
  emojiBtn.title = 'Emojis, stickers, soundboard e cargos';
  emojiBtn.addEventListener('click', () => togglePanel('emoji'));
  $f('chat-form').insertBefore(emojiBtn, $f('chat-form').querySelector('.send'));
  const sbBtn = document.createElement('button');
  sbBtn.type = 'button'; sbBtn.className = 'btn'; sbBtn.innerHTML = '<span>🔊 Soundboard</span>';
  sbBtn.addEventListener('click', () => togglePanel('sound'));
  document.querySelector('.callbar')?.appendChild(sbBtn);
  document.addEventListener('click', (e) => {
    if (!panel.hidden && !panel.contains(e.target) && e.target !== emojiBtn && !sbBtn.contains(e.target)) panel.hidden = true;
  });

  // ---------- 2. Emojis ----------
  const EMOJIS = '😀 😂 🤣 😊 😍 😘 😎 🤩 🥳 😴 🤔 🙄 😬 😱 😭 😡 🥺 😴 🤯 🫡 👍 👎 👏 🙏 💪 🔥 ✨ 🎉 ❤️ 💙 💚 💛 🧡 💜 🖤 🤍 💯 ✅ ❌ ⚠️ 👀 💀 🤡 👻 🎮 🎧 🎵 🚀 🌙 ⭐ ☕ 🍕 🍔 🐱 🐶 🐸 🦊 🐼 🌸 🌊 ⚡ 💥 🎯 🏆'.split(' ');
  $f('fx-emojis').innerHTML = EMOJIS.map((e) => `<button type="button">${e}</button>`).join('');
  $f('fx-emojis').addEventListener('click', (e) => {
    if (e.target.tagName !== 'BUTTON') return;
    input.value += e.target.textContent; input.focus();
  });

  // ---------- 4. Stickers ----------
  let stickers = store.get('orbital-stickers', []);
  function renderStickers() {
    $f('fx-stickers').innerHTML = stickers.length
      ? stickers.map((s, i) => `<button type="button" data-i="${i}" title="${esc(s.name)}"><img alt="${esc(s.name)}" src="${s.data}"></button>`).join('')
      : '<p class="fx-hint">Nenhum sticker ainda. Suba uma imagem para começar.</p>';
  }
  renderStickers();
  const pickSticker = document.createElement('input');
  pickSticker.type = 'file'; pickSticker.accept = 'image/*'; pickSticker.hidden = true;
  document.body.appendChild(pickSticker);
  $f('fx-sticker-add').addEventListener('click', () => pickSticker.click());
  pickSticker.addEventListener('change', () => {
    const file = pickSticker.files[0]; pickSticker.value = '';
    if (!file) return;
    if (file.size > 512 * 1024) { toast('Sticker passa de 512 KB. Use uma imagem menor.'); return; }
    const r = new FileReader();
    r.onload = () => {
      stickers.push({ name: file.name.slice(0, 40), data: r.result });
      store.set('orbital-stickers', stickers); renderStickers();
      toast('Sticker salvo. Clique nele para enviar.');
    };
    r.readAsDataURL(file);
  });
  $f('fx-stickers').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-i]'); if (!b) return;
    const s = stickers[Number(b.dataset.i)];
    showMedia(myName, s.data, 'sticker-img');
    sendExt('sticker', { data: s.data });
    panel.hidden = true;
  });
  function showMedia(name, src, cls) {
    const body = addMessage(name, null);
    const img = document.createElement('img');
    img.className = cls; img.src = src; img.alt = '';
    body.appendChild(img); scrollMessages();
  }

  // ---------- 3. Soundboard ----------
  let sounds = store.get('orbital-soundboard', []);
  function renderSounds() {
    $f('fx-sounds').innerHTML = sounds.length
      ? sounds.map((s, i) => `<button type="button" data-i="${i}" title="${esc(s.name)}">🔊 ${esc(s.name.replace(/\.[^.]+$/, ''))}</button>`).join('')
      : '<p class="fx-hint">Nenhum som ainda. Suba um áudio curto para começar.</p>';
  }
  renderSounds();
  const pickSound = document.createElement('input');
  pickSound.type = 'file'; pickSound.accept = 'audio/*'; pickSound.hidden = true;
  document.body.appendChild(pickSound);
  $f('fx-sound-add').addEventListener('click', () => pickSound.click());
  pickSound.addEventListener('change', () => {
    const file = pickSound.files[0]; pickSound.value = '';
    if (!file) return;
    if (file.size > 1.5 * 1024 * 1024) { toast('Áudio passa de 1,5 MB. Use um trecho mais curto.'); return; }
    const r = new FileReader();
    r.onload = () => {
      sounds.push({ name: file.name.slice(0, 40), data: r.result });
      store.set('orbital-soundboard', sounds); renderSounds();
      toast('Som salvo no soundboard.');
    };
    r.readAsDataURL(file);
  });
  function playSound(data, who) {
    if (!DATA_AUDIO.test(data) || data.length > 2_200_000) return;
    const a = new Audio(data);
    a.volume = Math.min(1, (settings.masterVol / 100) * (settings.outVol / 100));
    applySink(a); a.play().catch(() => {});
    if (who) addSystem(`🔊 ${who} tocou um som do soundboard.`);
  }
  $f('fx-sounds').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-i]'); if (!b) return;
    const s = sounds[Number(b.dataset.i)];
    playSound(s.data, null);
    sendExt('sound', { data: s.data, name: s.name });
  });

  // ---------- 7. Cargos ----------
  let roles = store.get('orbital-roles', []);        // [{name,color}]
  let roleOf = store.get('orbital-role-of', {});     // nome -> cargo
  function saveRoles() { store.set('orbital-roles', roles); store.set('orbital-role-of', roleOf); }
  function renderRolesPanel() {
    const people = [myName, ...[...peers.values()].map((p) => p.name)].filter(Boolean);
    $f('fx-roles').innerHTML =
      (roles.length ? roles.map((r) => `<div class="fx-row"><span class="role-badge" style="background:${esc(r.color)}">${esc(r.name)}</span></div>`).join('')
        : '<p class="fx-hint">Nenhum cargo ainda.</p>') +
      people.map((name) => `<div class="fx-row"><span style="flex:1">${esc(name)}</span>
        <select data-person="${esc(name)}"><option value="">Sem cargo</option>
        ${roles.map((r) => `<option value="${esc(r.name)}" ${roleOf[name] === r.name ? 'selected' : ''}>${esc(r.name)}</option>`).join('')}
        </select></div>`).join('');
    $f('fx-roles').querySelectorAll('select').forEach((sel) => sel.addEventListener('change', () => {
      if (sel.value) roleOf[sel.dataset.person] = sel.value; else delete roleOf[sel.dataset.person];
      saveRoles(); sendExt('roles', { roles, roleOf }); decorateRows(true);
    }));
  }
  $f('fx-role-add').addEventListener('click', () => {
    const name = $f('fx-role-name').value.trim().slice(0, 30);
    if (!name || roles.some((r) => r.name === name)) { toast('Dê um nome novo ao cargo.'); return; }
    roles.push({ name, color: $f('fx-role-color').value });
    $f('fx-role-name').value = '';
    saveRoles(); sendExt('roles', { roles, roleOf }); renderRolesPanel(); decorateRows(true);
  });
  // selo do cargo + agrupamento na lista de membros
  let decorating = false;
  function decorateRows(force) {
    const list = $f('peer-list'); if (!list || decorating) return;
    decorating = true;
    try {
      list.querySelectorAll('.role-head').forEach((h) => h.remove());
      const rows = [...list.querySelectorAll('li:not(.role-head)')];
      rows.forEach((li) => {
        const name = (li.querySelector('.pname')?.textContent || '').replace(/ \(você\)$/, '');
        li.dataset.person = name;
        li.querySelector('.role-badge')?.remove();
        const role = roles.find((r) => r.name === roleOf[name]);
        if (role) {
          const badge = document.createElement('span');
          badge.className = 'role-badge'; badge.style.background = role.color; badge.textContent = role.name;
          li.querySelector('.pname')?.after(badge);
        }
        if (!li._profileHook) {
          li._profileHook = true;
          li.querySelector('.avatar')?.addEventListener('click', () => openProfile(li.dataset.person));
          li.querySelector('.pname')?.addEventListener('click', () => openProfile(li.dataset.person));
        }
      });
      if (roles.length && rows.length) {
        const order = [...roles.map((r) => r.name), ''];
        rows.sort((a, b) => order.indexOf(roleOf[a.dataset.person] || '') - order.indexOf(roleOf[b.dataset.person] || ''));
        let lastGroup = null;
        rows.forEach((li) => {
          const group = roleOf[li.dataset.person] || 'Sem cargo';
          if (group !== lastGroup) {
            lastGroup = group;
            const head = document.createElement('li');
            head.className = 'role-head'; head.textContent = group;
            list.appendChild(head);
          }
          list.appendChild(li);
        });
      }
    } finally { decorating = false; }
  }
  new MutationObserver(() => decorateRows()).observe($f('peer-list'), { childList: true });

  // ---------- 5. Janela flutuante (PiP) ----------
  function decorateTiles() {
    document.querySelectorAll('#stage .tile').forEach((tile) => {
      if (tile._pipHook) return; tile._pipHook = true;
      const bar = tile.querySelector('.tile-bar'); const video = tile.querySelector('video');
      if (!bar || !video) return;
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'vbtn pip-btn'; btn.textContent = '🗗';
      btn.title = 'Minimizar para janela flutuante';
      btn.addEventListener('click', async () => {
        try {
          if (document.pictureInPictureElement) await document.exitPictureInPicture();
          else if (video.requestPictureInPicture) await video.requestPictureInPicture();
          else if (window.documentPictureInPicture) {
            const pip = await documentPictureInPicture.requestWindow({ width: 480, height: 300 });
            pip.document.body.style.margin = '0';
            const v = pip.document.createElement('video');
            v.srcObject = video.srcObject; v.autoplay = true; v.muted = true;
            v.style.width = '100%'; v.style.height = '100%';
            pip.document.body.appendChild(v);
          } else toast('Janela flutuante não é suportada neste navegador.');
        } catch { toast('Não consegui abrir a janela flutuante agora.'); }
      });
      bar.appendChild(btn);
    });
  }
  new MutationObserver(decorateTiles).observe($f('stage'), { childList: true, subtree: true });

  // ---------- 10. Perfil: foto GIF + banner ----------
  const profiles = {}; // nome -> {avatarGif, banner}
  let myProfile = store.get('orbital-profile', { avatarGif: '', banner: '' });
  if (myName) profiles[myName] = myProfile;
  function sendProfile() {
    if (myName) { profiles[myName] = myProfile; sendExt('profile', { avatarGif: myProfile.avatarGif, banner: myProfile.banner }); }
    applyGifAvatars();
  }
  function applyGifAvatars() {
    document.querySelectorAll('#peer-list li').forEach((li) => {
      const name = li.dataset.person;
      const gif = profiles[name]?.avatarGif;
      const av = li.querySelector('.avatar');
      if (gif && av && DATA_IMG.test(gif) && av.dataset.gif !== gif) {
        av.dataset.gif = gif;
        av.innerHTML = `<img alt="" src="${gif}">`;
      }
    });
    if (myProfile.avatarGif && DATA_IMG.test(myProfile.avatarGif)) {
      const mine = $f('my-avatar');
      if (mine && mine.dataset.gif !== myProfile.avatarGif) {
        mine.dataset.gif = myProfile.avatarGif;
        mine.innerHTML = `<img alt="" src="${myProfile.avatarGif}">`;
      }
    }
  }
  const card = document.createElement('div');
  card.className = 'profile-card'; card.hidden = true;
  document.body.appendChild(card);
  function openProfile(name) {
    if (!name) return;
    const p = profiles[name] || {};
    const role = roles.find((r) => r.name === roleOf[name]);
    card.innerHTML = `
      <div class="profile-banner" ${p.banner && DATA_IMG.test(p.banner) ? `style="background-image:url(${p.banner})"` : ''}></div>
      <div class="profile-body">
        <div class="profile-avatar">${p.avatarGif && DATA_IMG.test(p.avatarGif) ? `<img alt="" src="${p.avatarGif}">` : esc(name.slice(0, 1).toUpperCase())}</div>
        <h3>${esc(name)}</h3>
        ${role ? `<span class="role-badge" style="background:${esc(role.color)}">${esc(role.name)}</span>` : '<p class="fx-hint">Sem cargo</p>'}
        <p class="fx-hint">${name === myName ? 'Este é você. Troque foto GIF e banner em Configurações → Conta.' : 'Na sala agora.'}</p>
        <div class="fx-row"><button class="btn" id="fx-profile-close">Fechar</button>
        ${name !== myName ? `<button class="btn primary" id="fx-profile-mention">Marcar @${esc(name)}</button>` : ''}</div>
      </div>`;
    card.hidden = false;
    card.style.left = '50%'; card.style.top = '50%'; card.style.transform = 'translate(-50%,-50%)';
    card.querySelector('#fx-profile-close').addEventListener('click', () => { card.hidden = true; });
    card.querySelector('#fx-profile-mention')?.addEventListener('click', () => {
      input.value += `@${name} `; card.hidden = true; input.focus();
    });
  }
  document.addEventListener('click', (e) => {
    if (!card.hidden && !card.contains(e.target) && !e.target.closest('.avatar,.pname,.meta strong')) card.hidden = true;
  });

  // campos de foto GIF e banner dentro de Configurações → Conta
  const conta = $f('set-sec-conta');
  if (conta) {
    const extra = document.createElement('div');
    extra.innerHTML = `
      <div class="btn-row">
        <button id="fx-set-gif" type="button" class="btn">Foto de perfil em GIF</button>
        <button id="fx-set-banner" type="button" class="btn">Banner do perfil</button>
      </div>
      <p class="hint">GIF animado até 512 KB; banner em foto ou GIF até 1 MB. Aparecem no seu cartão de perfil ao clicar no seu nome.</p>`;
    conta.appendChild(extra);
    const pick = document.createElement('input');
    pick.type = 'file'; pick.accept = 'image/*'; pick.hidden = true;
    document.body.appendChild(pick);
    let pickKind = '';
    extra.querySelector('#fx-set-gif').addEventListener('click', () => { pickKind = 'avatarGif'; pick.click(); });
    extra.querySelector('#fx-set-banner').addEventListener('click', () => { pickKind = 'banner'; pick.click(); });
    pick.addEventListener('change', () => {
      const file = pick.files[0]; pick.value = '';
      if (!file) return;
      const max = pickKind === 'avatarGif' ? 512 * 1024 : 1024 * 1024;
      if (file.size > max) { toast(`Arquivo passa de ${max / 1024} KB.`); return; }
      const r = new FileReader();
      r.onload = () => {
        myProfile[pickKind] = r.result;
        store.set('orbital-profile', myProfile);
        sendProfile();
        toast(pickKind === 'avatarGif' ? 'Foto GIF salva.' : 'Banner salvo.');
      };
      r.readAsDataURL(file);
    });
  }

  // ---------- recepção ext ----------
  function onExt(msg) {
    const d = msg.data || {};
    if (msg.kind === 'sticker' && DATA_IMG.test(d.data || '') && d.data.length < 900_000) {
      showMedia(msg.name, d.data, 'sticker-img');
    } else if (msg.kind === 'sound') {
      playSound(d.data, msg.name);
    } else if (msg.kind === 'roles') {
      if (Array.isArray(d.roles)) roles = d.roles.slice(0, 30).filter((r) => r && r.name && r.color);
      if (d.roleOf && typeof d.roleOf === 'object') roleOf = d.roleOf;
      saveRoles(); decorateRows(true);
    } else if (msg.kind === 'roles-sync-req') {
      if (roles.length) sendExt('roles', { roles, roleOf });
      sendProfile();
    } else if (msg.kind === 'profile') {
      profiles[msg.name] = {
        avatarGif: DATA_IMG.test(d.avatarGif || '') && d.avatarGif.length < 900_000 ? d.avatarGif : '',
        banner: DATA_IMG.test(d.banner || '') && d.banner.length < 1_800_000 ? d.banner : '',
      };
      applyGifAvatars();
    }
  }
  decorateRows(); decorateTiles();
})();
