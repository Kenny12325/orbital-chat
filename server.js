// Orbital Chat — servidor simples: arquivos estáticos + sinalização WebSocket.
// Sem build, sem banco de dados. Salas e mensagens vivem só na memória.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Proibido'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Não encontrado'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// rooms: Map<roomCode, Map<peerId, { ws, name }>>
const rooms = new Map();
let nextId = 1;

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function broadcast(roomCode, obj, exceptId) {
  const room = rooms.get(roomCode);
  if (!room) return;
  for (const [id, peer] of room) {
    if (id !== exceptId) send(peer.ws, obj);
  }
}

function peersList(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return [];
  return [...room.entries()].map(([id, p]) => ({ id, name: p.name }));
}

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  let myId = null;
  let myRoom = null;
  let myName = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'join') {
      const name = String(msg.name || 'Sem nome').slice(0, 40).trim() || 'Sem nome';
      const roomCode = String(msg.room || 'geral').slice(0, 40).trim().toLowerCase() || 'geral';
      myId = String(nextId++);
      myRoom = roomCode;
      myName = name;
      if (!rooms.has(roomCode)) rooms.set(roomCode, new Map());
      const existing = peersList(roomCode);
      rooms.get(roomCode).set(myId, { ws, name });
      send(ws, { type: 'joined', id: myId, room: roomCode, peers: existing });
      broadcast(roomCode, { type: 'peer-joined', peer: { id: myId, name } }, myId);
      return;
    }

    if (!myId || !myRoom) return;

    if (msg.type === 'chat') {
      const text = String(msg.text || '').slice(0, 2000).trim();
      if (!text) return;
      broadcast(myRoom, { type: 'chat', from: myId, name: myName, text, at: Date.now() });
      return;
    }

    // Sinalização WebRTC repassada para um par específico: offer/answer/ice
    if (msg.type === 'signal' && msg.to) {
      const room = rooms.get(myRoom);
      const target = room && room.get(String(msg.to));
      if (target) send(target.ws, { type: 'signal', from: myId, data: msg.data });
      return;
    }

    // Recursos sociais (menções já vão no chat; stickers, GIFs, soundboard,
    // cargos e perfil): o servidor só repassa para a sala, com teto de tamanho.
    if (msg.type === 'ext' && typeof msg.kind === 'string') {
      if (JSON.stringify(msg.data || {}).length > 2_200_000) return;
      broadcast(myRoom, { type: 'ext', from: myId, name: myName, kind: msg.kind.slice(0, 30), data: msg.data || {} }, myId);
      return;
    }

    // Estado (microfone ligado, compartilhando tela) para a lista de participantes
    if (msg.type === 'state') {
      broadcast(myRoom, { type: 'peer-state', id: myId, state: msg.state || {} }, myId);
    }
  });

  const leave = () => {
    if (!myId || !myRoom) return;
    const room = rooms.get(myRoom);
    if (room) {
      room.delete(myId);
      if (room.size === 0) rooms.delete(myRoom);
      else broadcast(myRoom, { type: 'peer-left', id: myId, name: myName });
    }
    myId = null; myRoom = null;
  };
  ws.on('close', leave);
  ws.on('error', leave);
});

server.listen(PORT, () => {
  console.log(`Orbital Chat rodando em http://localhost:${PORT}`);
});
