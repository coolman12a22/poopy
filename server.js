const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const N = 9;
const PUB = path.join(__dirname, 'public');
const PORT = process.env.PORT || 3000;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/healthz') return res.end('ok');
  const f = path.join(PUB, url === '/' ? 'index.html' : url);
  if (!f.startsWith(PUB)) return res.writeHead(403).end();
  fs.readFile(f, (err, data) => {
    if (err) return res.writeHead(404).end('not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server });
const now = () => Date.now();
const rnd = n => Math.floor(Math.random() * n);
const inb = (c, r) => c >= 0 && r >= 0 && c < N && r < N;
const pin = (x, y) => x >= 0 && y >= 0 && x <= N && y <= N;
const D = { R: [1, 0], L: [-1, 0], D: [0, 1], U: [0, -1] };
const SHAPES = ['RR', 'DD', 'RRR', 'DDD', 'RRRR', 'DDDD', 'RRD', 'RDD', 'RDR', 'DRD', 'RRDD', 'DDRR', 'RDRD'];
const ABL = ['draw2', 'draw1', 'take1', 'phase'];
const DV = { R: [1, 0], L: [-1, 0], D: [0, 1], U: [0, -1] };
const WEAPONS = {
  pistol: { name: 'PISTOL', range: 4, push: 2, diag: true, desc: 'Fires in 8 directions up to 4 tiles. A hit pushes the rival 2 tiles along the shot.' },
  shotgun: { name: 'SHOTGUN', range: 2, push: 3, diag: true, desc: 'Short range, heavy push: 3 tiles along the shot.' },
  sniper: { name: 'SNIPER', range: 8, push: 1, diag: false, desc: 'Long range, straight lines only. Pushes 1 tile.' },
  sword: { name: 'SWORD', range: 1, push: 2, diag: true, desc: 'Strikes the adjacent tile only. Pushes 2 tiles.' },
  teleport: { name: 'TELEPORT GUN', range: 3, push: 0, tele: true, diag: true, desc: 'Teleports you along the aim up to 3 tiles, stopping before any rival.' }
};
const WEAP = Object.keys(WEAPONS);
function makeWeapon(k) { return { t: 'weapon', k, ...WEAPONS[k] }; }
const start = i => ({ c: 4, r: i ? 0 : 8 });
const goalRow = i => (i ? 8 : 0);

let queue = [];
const rooms = new Set();
const pending = new Map(); // code -> host socket waiting for a friend

function newCode() {
  const A = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c;
  do {
    c = '';
    for (let i = 0; i < 4; i++) c += A[rnd(A.length)];
  } while (pending.has(c));
  return c;
}

const RARITY = { common: 2000, uncommon: 4000, rare: 6000, legendary: 8000 }; // unused for durations now
let moveSeq = 0;
function rollRar() {
  const r = Math.random();
  return r < 0.55 ? 'common' : r < 0.8 ? 'uncommon' : r < 0.95 ? 'rare' : 'legendary';
}
function randomCard() {
  const c = baseCard();
  c.rar = rollRar();
  if (c.t === 'move') c.dur = (2 + (moveSeq++ % 11)) * 1000; // 2s, 3s ... 12s, then repeat
  return c;
}
function baseCard() {
  const r = Math.random();
  if (r < 0.35) return { t: 'wall', dirs: SHAPES[rnd(SHAPES.length)] };
  if (r < 0.6) {
    let dx, dy;
    do { dx = rnd(7) - 3; dy = rnd(7) - 3; } while (Math.abs(dx) + Math.abs(dy) < 2 || Math.abs(dx) + Math.abs(dy) > 4);
    const label = (dx ? Math.abs(dx) + (dx > 0 ? ' right' : ' left') : '') + (dx && dy ? ', ' : '') + (dy ? Math.abs(dy) + (dy > 0 ? ' down' : ' up') : '');
    return { t: 'move', label, dirs: (dx > 0 ? 'R' : 'L').repeat(Math.abs(dx)) + (dy > 0 ? 'D' : 'U').repeat(Math.abs(dy)) };
  }
  if (r < 0.85) return { t: 'ability', k: ABL[rnd(4)] };
  return makeWeapon(WEAP[rnd(WEAP.length)]);
}

function send(ws, o) { if (ws.readyState === 1) ws.send(JSON.stringify(o)); }

const TURN = 3000; // one wall "turn" in ms; a full cycle is 4 turns

// position in the 4-turn cycle: 0 = dark, 3 = hatched/transparent
function wallFrac(m) { return ((now() - m.t0) / TURN) % 4; }

// a wall blocks movement in its solid stages (dark to light), not while hatched
function solid(room, k) {
  if (!room.walls.has(k)) return false;
  if (room.mode !== 'fading') return true;
  const m = room.wmeta.get(k);
  return !m || wallFrac(m) < 3;
}

function blocked(room, c, r, d) {
  if (d === 'R') return solid(room, 'v' + (c + 1) + ',' + r);
  if (d === 'L') return solid(room, 'v' + c + ',' + r);
  if (d === 'D') return solid(room, 'h' + c + ',' + (r + 1));
  return solid(room, 'h' + c + ',' + r);
}

// one step for player p; avail = phase charges still usable this move
function step(room, p, d, avail) {
  const [dc, dr] = D[d];
  const from = p.pos, t = { c: from.c + dc, r: from.r + dr };
  if (!inb(t.c, t.r)) return null;
  let used = 0;
  if (blocked(room, from.c, from.r, d)) { if (avail < 1) return null; used = 1; }
  const o = room.p[1 - p.idx].pos;
  if (t.c === o.c && t.r === o.r) {
    const t2 = { c: t.c + dc, r: t.r + dr };
    if (!inb(t2.c, t2.r)) return null;
    if (blocked(room, t.c, t.r, d)) { if (avail - used < 1) return null; used++; }
    return { to: t2, used };
  }
  return { to: t, used };
}

function run(room, p, dirs) {
  let pos = p.pos, n = 0;
  const tmp = { ...p };
  for (const d of dirs) {
    tmp.pos = pos;
    const r = step(room, tmp, d, p.phase - n);
    if (!r) return null;
    n += r.used;
    pos = r.to;
  }
  return { to: pos, used: n };
}

function segs(x, y, dirs) {
  const out = [];
  if (!pin(x, y)) return null;
  for (const d of dirs) {
    let k;
    if (d === 'R') { k = 'h' + x + ',' + y; x++; }
    else if (d === 'L') { x--; k = 'h' + x + ',' + y; }
    else if (d === 'D') { k = 'v' + x + ',' + y; y++; }
    else { y--; k = 'v' + x + ',' + y; }
    if (!pin(x, y)) return null;
    out.push(k);
  }
  return out;
}

function hasPath(room, p) {
  const g = goalRow(p.idx), s = p.pos;
  const seen = new Set([s.c + ',' + s.r]), q = [s];
  while (q.length) {
    const c = q.shift();
    if (c.r === g) return true;
    for (const d of 'RLUD') {
      const [dc, dr] = D[d], t = { c: c.c + dc, r: c.r + dr };
      if (inb(t.c, t.r) && !blocked(room, c.c, c.r, d) && !seen.has(t.c + ',' + t.r)) {
        seen.add(t.c + ',' + t.r);
        q.push(t);
      }
    }
  }
  return false;
}

// returns array of added segment keys, or an error string
function tryPlace(room, p, x, y, dirs) {
  if (p.left <= 0) return 'No walls left';
  const s = segs(x, y, dirs);
  if (!s) return 'Off the board';
  if (s.some(k => room.walls.has(k))) return 'Overlaps a wall';
  s.forEach(k => room.walls.add(k));
  if (!(hasPath(room, room.p[0]) && hasPath(room, room.p[1]))) {
    s.forEach(k => room.walls.delete(k));
    return 'Would block every path';
  }
  return s;
}

function shiftSeg(k, [dx, dy]) {
  const t = k[0];
  const [x, y] = k.slice(1).split(',').map(Number);
  const nx = x + dx, ny = y + dy;
  if (!(pin(nx, ny) && (t === 'h' ? pin(nx + 1, ny) : pin(nx, ny + 1)))) return null;
  return t + nx + ',' + ny;
}

function spawnMed(room) {
  for (let t = 0; t < 100; t++) {
    const c = rnd(N), r = 1 + rnd(N - 2);
    if (room.med.some(m => m.c === c && m.r === r)) continue;
    if (room.p.some(p => p.pos.c === c && p.pos.r === r)) continue;
    room.med.push({ c, r, col: rnd(5) });
    return;
  }
}

function drawN(p, n) {
  for (let i = 0; i < n && p.hand.length < 6; i++) p.hand.push(randomCard());
}

function fall(room, p) {
  if (p.off) return;
  p.off = true;
  p.down = now() + 1800;
  room.fx.push({ k: 'fall', p: p.idx });
}

function afterMove(room, p) {
  const mi = room.med.findIndex(x => x.c === p.pos.c && x.r === p.pos.r);
  if (mi >= 0) {
    room.med.splice(mi, 1);
    const cd = { t: 'ability', k: ABL[rnd(4)] };
    if (p.hand.length < 6) p.hand.push(cd);
    room.fx.push({ k: 'collect', c: cd.k, p: p.idx });
    setTimeout(() => { if (!room.over) spawnMed(room); }, 15000);
  }
  if (p.pos.r === goalRow(p.idx) && !room.over) {
    room.over = { winner: p.idx, name: p.name };
    room.fx.push({ k: 'win', p: p.idx });
  }
}

function knock(room, tg, d) {
  const other = room.p[1 - tg.idx];
  for (let s = 0; s < 2; s++) {
    if (blocked(room, tg.pos.c, tg.pos.r, d)) break;
    const [dc, dr] = D[d], t = { c: tg.pos.c + dc, r: tg.pos.r + dr };
    if (!inb(t.c, t.r)) { fall(room, tg); return; }
    if (t.c === other.pos.c && t.r === other.pos.r) break;
    tg.pos = t;
  }
  afterMove(room, tg);
}

function onMove(room, p, d) {
  if (room.over || p.off || p.cool > now() || p.moveUntil < now() || !D[d]) return;
  p.facing = d;
  const r = run(room, p, d);
  if (!r) { p.cool = now() + 120; return; }
  p.pos = r.to;
  p.phase -= r.used;
  p.cool = now() + 1000;
  afterMove(room, p);
}

function onCard(room, p, m) {
  if (room.over || p.off || p.cool > now()) return;
  const c = p.hand[m.i];
  if (!c) return;
  const opp = room.p[1 - p.idx];
  const deny = msg => room.fx.push({ k: 'deny', p: p.idx, msg });
  let ok = false, cd = 500;

  if (c.t === 'wall') {
    const dirs = typeof m.dirs === 'string' && m.dirs.length === c.dirs.length && /^[RDLU]+$/.test(m.dirs) ? m.dirs : c.dirs;
    const res = tryPlace(room, p, m.x | 0, m.y | 0, dirs);
    if (typeof res === 'string') return deny(res);
    p.left--; p.placed++;
    res.forEach(k => room.wmeta.set(k, { o: p.idx, t0: now() }));
    room.fx.push({ k: 'wall', p: p.idx });
    ok = true;
  } else if (c.t === 'move') {
    p.moveUntil = Math.max(now(), p.moveUntil) + c.dur;
    room.fx.push({ k: 'move', p: p.idx, dur: c.dur });
    ok = true; cd = 0;
  } else if (c.t === 'ability') {
    if (c.k === 'draw2') drawN(p, 2);
    else if (c.k === 'draw1') drawN(p, 1);
    else if (c.k === 'take1') {
      if (opp.hand.length && p.hand.length < 6) p.hand.push(opp.hand.splice(rnd(opp.hand.length), 1)[0]);
    } else p.phase++;
    ok = true; cd = 400;
  } else if (c.t === 'weapon') {
    if (c.k === 'hammer') {
      const [dc, dr] = D[p.facing];
      const tc = { c: p.pos.c + dc, r: p.pos.r + dr };
      if (!opp.off && opp.pos.c === tc.c && opp.pos.r === tc.r && !blocked(room, p.pos.c, p.pos.r, p.facing)) {
        room.fx.push({ k: 'hammer', p: p.idx, d: p.facing });
        knock(room, opp, p.facing);
        ok = true; cd = 600;
      } else return deny('Nothing to hit');
    } else if (c.k === 'tele') {
      const x = m.x, y = m.y;
      if (!inb(x, y) || Math.abs(x - p.pos.c) + Math.abs(y - p.pos.r) > 3) return deny('Out of range');
      if (opp.pos.c === x && opp.pos.r === y) return deny('Occupied');
      room.fx.push({ k: 'tele', p: p.idx, from: { ...p.pos }, to: { c: x, r: y } });
      p.pos = { c: x, r: y };
      afterMove(room, p);
      ok = true; cd = 500;
    } else if (c.k === 'shove') {
      const k = m.k;
      if (typeof k !== 'string' || !room.walls.has(k)) return deny('Pick a wall');
      const nk = shiftSeg(k, D[p.facing]);
      if (!nk || room.walls.has(nk)) return deny('Cannot shove there');
      const meta = room.wmeta.get(k) || { o: p.idx, t0: now() };
      room.walls.delete(k); room.walls.add(nk);
      room.wmeta.delete(k); room.wmeta.set(nk, meta);
      if (!(hasPath(room, room.p[0]) && hasPath(room, room.p[1]))) {
        room.walls.delete(nk); room.walls.add(k);
        room.wmeta.delete(nk); room.wmeta.set(k, meta);
        return deny('Would block every path');
      }
      room.fx.push({ k: 'shove', p: p.idx });
      ok = true;
    }
  }
  if (ok) {
    const i = p.hand.indexOf(c);
    if (i >= 0) p.hand.splice(i, 1);
    p.cool = now() + cd;
  }
}

// one step along (dx,dy); a diagonal goes through the corner, checking walls on each axis
function mv(room, c, r, dx, dy) {
  if (dx) { if (blocked(room, c, r, dx > 0 ? 'R' : 'L')) return null; c += dx; }
  if (dy) { if (blocked(room, c, r, dy > 0 ? 'D' : 'U')) return null; r += dy; }
  return inb(c, r) ? { c, r } : null;
}

function push(room, tg, dx, dy, n) {
  const other = room.p[1 - tg.idx];
  let c = tg.pos.c, r = tg.pos.r;
  for (let s = 0; s < n; s++) {
    if (!inb(c + dx, r + dy)) { tg.pos = { c, r }; return fall(room, tg); }
    const t = mv(room, c, r, dx, dy);
    if (!t || (t.c === other.pos.c && t.r === other.pos.r)) break;
    c = t.c; r = t.r;
  }
  tg.pos = { c, r };
  afterMove(room, tg);
}

// returns an error string, or null when the shot was fired
function doFire(room, p, w, dx, dy) {
  const other = room.p[1 - p.idx];
  if (w.tele) {
    let c = p.pos.c, r = p.pos.r;
    for (let s = 0; s < w.range; s++) {
      const t = mv(room, c, r, dx, dy);
      if (!t || (t.c === other.pos.c && t.r === other.pos.r)) break;
      c = t.c; r = t.r;
    }
    if (c === p.pos.c && r === p.pos.r) return 'Blocked';
    room.fx.push({ k: 'tele', p: p.idx, from: { ...p.pos }, to: { c, r } });
    p.pos = { c, r };
    afterMove(room, p);
    return null;
  }
  let c = p.pos.c, r = p.pos.r, hit = false;
  for (let s = 0; s < w.range && !hit; s++) {
    const t = mv(room, c, r, dx, dy);
    if (!t) break;
    c = t.c; r = t.r;
    if (!other.off && other.pos.c === c && other.pos.r === r) hit = true;
  }
  room.fx.push({ k: 'shot', p: p.idx, from: { ...p.pos }, to: { c, r }, hit });
  if (hit) push(room, other, dx, dy, w.push);
  return null;
}

function onFire(room, p, m) {
  if (room.over || p.off) return;
  const c = p.hand[m.i];
  if (!c || c.t !== 'weapon') return;
  const dx = m.dx | 0, dy = m.dy | 0;
  if (![-1, 0, 1].includes(dx) || ![-1, 0, 1].includes(dy) || (!dx && !dy)) return;
  if (!c.diag && dx && dy) return room.fx.push({ k: 'deny', p: p.idx, msg: 'NO DIAGONAL' });
  const err = doFire(room, p, c, dx, dy);
  if (err) return room.fx.push({ k: 'deny', p: p.idx, msg: err });
}

function makeRoom(list) {
  const room = {
    mode: list[0].mode === 'fading' ? 'fading' : 'classic',
    p: list.map((x, i) => ({
      ws: x.ws, name: x.name, idx: i, pos: start(i), hand: [],
      left: 20, placed: 0, phase: 0, cool: 0, moveUntil: 0, facing: 'D', off: false, down: 0, room: null
    })),
    walls: new Set(), wmeta: new Map(), med: [], fx: [], over: null, nextDraw: now() + 5000
  };
  room.p.forEach(p => {
    p.room = room;
    p.ws.player = p;
    p.hand.push(makeWeapon('pistol'));
  });
  for (let k = 0; k < 6; k++) spawnMed(room);
  rooms.add(room);
  return room;
}

function tryMatch() {
  queue = queue.filter(ws => ws.readyState === 1);
  for (const mode of ['classic', 'fading']) {
    let list = queue.filter(w => (w.mode || 'classic') === mode);
    while (list.length >= 2) {
      const [a, b] = list.splice(0, 2);
      queue = queue.filter(w => w !== a && w !== b);
      makeRoom([{ ws: a, name: a.name, mode }, { ws: b, name: b.name, mode }]);
    }
  }
  queue.forEach((ws, i) => send(ws, { type: 'queued', pos: i + 1 }));
}

function broadcast(room) {
  const fx = room.fx.splice(0);
  room.p.forEach((p, i) => {
    send(p.ws, {
      type: 'state', you: i, over: room.over, fx,
      walls: [...room.walls].map(k => {
        const m = room.wmeta.get(k) || { o: 0, t0: now() };
        return { k, o: m.o, f: room.mode === 'fading' ? wallFrac(m) : 0 };
      }),
      med: room.med,
      players: room.p.map(q => ({
        name: q.name, pos: q.pos, off: q.off, left: q.left, placed: q.placed,
        phase: q.phase, cool: Math.max(0, q.cool - now()), move: Math.max(0, q.moveUntil - now()), facing: q.facing, hand: q.hand.length
      })),
      hand: p.hand,
      offer: p.offer || null
    });
  });
}

wss.on('connection', ws => {
  ws.on('message', raw => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type === 'queue') {
      if (ws.player) return;
      ws.name = String(m.name || 'Player').slice(0, 12);
      ws.mode = m.mode === 'fading' ? 'fading' : 'classic';
      if (!queue.includes(ws)) queue.push(ws);
      tryMatch();
      return;
    }
    if (m.type === 'create') {
      if (ws.player || ws.code) return;
      ws.name = String(m.name || 'Player').slice(0, 12);
      ws.mode = m.mode === 'fading' ? 'fading' : 'classic';
      const code = newCode();
      ws.code = code;
      pending.set(code, ws);
      send(ws, { type: 'code', code });
      return;
    }
    if (m.type === 'join') {
      if (ws.player) return;
      const code = String(m.code || '').toUpperCase().trim();
      const host = pending.get(code);
      if (!host || host === ws || host.readyState !== 1) return send(ws, { type: 'joinerr' });
      pending.delete(code);
      host.code = null;
      ws.name = String(m.name || 'Player').slice(0, 12);
      makeRoom([{ ws: host, name: host.name, mode: host.mode }, { ws, name: ws.name, mode: host.mode }]);
      return;
    }
    if (m.type === 'requeue') {
      const old = ws.player;
      if (!old || !old.room.over) return;
      ws.player = null;
      if (!queue.includes(ws)) queue.push(ws);
      tryMatch();
      return;
    }
    const p = ws.player;
    if (!p) return;
    if (m.type === 'move') onMove(p.room, p, m.d);
    else if (m.type === 'card') onCard(p.room, p, m);
    else if (m.type === 'fire') onFire(p.room, p, m);
    else if (m.type === 'pick') {
      if (!p.offer || p.hand.length >= 6) return;
      const n = m.n | 0;
      if (p.offer[n]) p.hand.push(p.offer[n]);
      p.offer = null;
    }
  });
  ws.on('close', () => {
    queue = queue.filter(x => x !== ws);
    if (ws.code) { pending.delete(ws.code); ws.code = null; }
    const p = ws.player;
    if (p && !p.room.over) {
      p.room.over = { winner: 1 - p.idx, name: p.room.p[1 - p.idx].name, forfeit: true };
    }
  });
});

setInterval(() => {
  for (const room of rooms) {
    if (room.p.every(p => p.ws.readyState !== 1)) { rooms.delete(room); continue; }
    for (const p of room.p) {
      if (p.off && now() >= p.down) { p.off = false; p.pos = start(p.idx); p.facing = 'D'; }
    }
    if (!room.over && now() >= room.nextDraw) {
      room.p.forEach(p => { if (!p.offer) p.offer = [randomCard(), randomCard(), randomCard()]; });
      room.nextDraw = now() + 4000;
    }
    broadcast(room);
  }
}, 100);

server.listen(PORT, () => console.log('Ultimate Blockade listening on ' + PORT));
