// Granite & Ice — an original top-down curling game. Plain canvas + ES module, no assets,
// no network. ?seed=N fixes randomness; ?shot=start|play|end stages deterministic scenes
// for screenshots and sets window.__shotReady once painted.
const W = 1280, H = 720;
const SHEET = { x: 120, y: 96, w: 1040, h: 528 };
const HOUSE = { x: 952, y: 360, r: 152 };
const HACK = { x: 238, y: 360 };
const HOG_FAR = 792, BACK = 1128, CENTER_Y = 360;
const STONE_R = 19;
const ENDS = 4, STONES_PER_END = 6;
const FRICTION = 38;            // px/s^2 deceleration on unswept ice
const CURL = 0.020;             // lateral accel per unit spin per px/s of speed
const TEAMS = [
  { name: 'YOU', color: '#e23b3b', dark: '#8f1d1d', light: '#ff8a7a' },
  { name: 'RIVALS', color: '#f2c230', dark: '#9a7410', light: '#ffe08a' },
];

const params = new URLSearchParams(location.search);
const shot = params.get('shot');
let seed = Number.parseInt(params.get('seed') ?? '', 10);
if (!Number.isInteger(seed)) seed = Math.floor(Math.random() * 4294967296);
function rng() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
function gauss() { return (rng() + rng() + rng() - 1.5) / 1.5; }

const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const statusEl = document.getElementById('status');
let scale = 1, offX = 0, offY = 0;
function resize() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = innerWidth * dpr; canvas.height = innerHeight * dpr;
  scale = Math.min(canvas.width / W, canvas.height / H);
  offX = (canvas.width - W * scale) / 2; offY = (canvas.height - H * scale) / 2;
}
addEventListener('resize', resize); resize();

// ---------- audio (synthesised, no assets) ----------
let AC = null, slideGain = null, sweepGain = null;
function audio() {
  if (AC) { if (AC.state === 'suspended') AC.resume(); return AC; }
  try {
    AC = new (window.AudioContext || window.webkitAudioContext)();
    const len = AC.sampleRate * 2, buf = AC.createBuffer(1, len, AC.sampleRate);
    const d = buf.getChannelData(0); let last = 0;
    for (let i = 0; i < len; i++) { const w = Math.random() * 2 - 1; last = (last + 0.02 * w) / 1.02; d[i] = last * 3.2; }
    const mk = (freq, q) => {
      const src = AC.createBufferSource(); src.buffer = buf; src.loop = true;
      const f = AC.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = freq; f.Q.value = q;
      const g = AC.createGain(); g.gain.value = 0;
      src.connect(f).connect(g).connect(AC.destination); src.start(); return g;
    };
    slideGain = mk(420, 0.7); sweepGain = mk(2400, 1.4);
  } catch { AC = null; }
  return AC;
}
function clack(strength) {
  if (!AC) return;
  const t = AC.currentTime, o = AC.createOscillator(), g = AC.createGain();
  o.type = 'triangle'; o.frequency.setValueAtTime(1900, t);
  o.frequency.exponentialRampToValueAtTime(700, t + 0.07);
  g.gain.setValueAtTime(Math.min(0.5, strength), t);
  g.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
  o.connect(g).connect(AC.destination); o.start(t); o.stop(t + 0.13);
}
function chime(win) {
  if (!AC) return;
  [523, 659, 784, win ? 1047 : 392].forEach((f, i) => {
    const t = AC.currentTime + i * 0.14, o = AC.createOscillator(), g = AC.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0.16, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
    o.connect(g).connect(AC.destination); o.start(t); o.stop(t + 0.55);
  });
}

// ---------- game state ----------
const G = {
  screen: 'title',           // title | play | endSummary | matchEnd
  end: 1, hammer: 1,         // team index with last stone (rivals first)
  scores: [0, 0], endScores: [],
  stones: [],                // {x,y,vx,vy,spin,team,active,angle}
  thrown: [0, 0], turn: 0,
  phase: 'aim',              // aim | charge | sliding | aiThink
  aimAngle: 0, power: 0, chargeDir: 1, spin: 1,
  sweeping: false, brush: [], // {x,y,life}
  message: '', messageT: 0, aiTimer: 0, settleTimer: 0,
  lastEndText: '', winner: -1, time: 0,
};
const mouse = { x: 700, y: 360, down: false };
const keys = new Set();

function say(text) { G.message = text; G.messageT = 3.2; statusEl.textContent = text; }
function newMatch() {
  G.end = 1; G.hammer = 1; G.scores = [0, 0]; G.endScores = []; G.winner = -1;
  startEnd();
}
function startEnd() {
  G.stones = []; G.thrown = [0, 0]; G.brush = [];
  G.turn = 1 - G.hammer;               // hammer team throws last
  G.phase = G.turn === 0 ? 'aim' : 'aiThink'; G.aiTimer = 1.1;
  G.power = 0; G.spin = 1; G.aimAngle = 0;
  say(`End ${G.end} of ${ENDS} — ${TEAMS[G.hammer].name} hold the hammer`);
}
function stonesLeft(team) { return STONES_PER_END - G.thrown[team]; }
function moving() { return G.stones.some(s => s.active && (s.vx || s.vy)); }

function deliver(team, angle, speed, spin) {
  const s = { x: HACK.x, y: HACK.y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
              spin, team, active: true, angle: rng() * 6.28, delivered: true };
  G.stones.push(s); G.thrown[team]++; G.phase = 'sliding'; G.settleTimer = 0;
  return s;
}
// Speed that stops a stone at distance d on unswept ice.
const speedFor = d => Math.sqrt(2 * FRICTION * Math.max(0, d));

// ---------- physics ----------
function stepPhysics(dt) {
  const sub = 4, h = dt / sub;
  for (let n = 0; n < sub; n++) {
    for (const s of G.stones) {
      if (!s.active) continue;
      const sp = Math.hypot(s.vx, s.vy);
      if (sp > 0) {
        const swept = G.sweeping && s.delivered && sp > 30;
        const fr = FRICTION * (swept ? 0.5 : 1);
        // curl: lateral acceleration, stronger as the stone slows; sweeping straightens it
        const lat = CURL * s.spin * sp * (swept ? 0.45 : 1) * (1 + 60 / (sp + 60));
        const px = -s.vy / sp, py = s.vx / sp;
        s.vx += px * lat * h; s.vy += py * lat * h;
        const ns = Math.max(0, sp - fr * h);
        const cur = Math.hypot(s.vx, s.vy) || 1;
        s.vx *= ns / cur; s.vy *= ns / cur;
        if (ns < 2.2) { s.vx = 0; s.vy = 0; }
        s.angle += s.spin * h * (0.4 + sp / 220);
      }
      s.x += s.vx * h; s.y += s.vy * h;
      // out of play: past back line, off the sides, or short of the far hog line once stopped
      if (s.x > BACK + STONE_R || s.y < SHEET.y - 6 || s.y > SHEET.y + SHEET.h + 6) s.active = false;
    }
    // elastic collisions, equal mass
    for (let i = 0; i < G.stones.length; i++) for (let j = i + 1; j < G.stones.length; j++) {
      const a = G.stones[i], b = G.stones[j];
      if (!a.active || !b.active) continue;
      let dx = b.x - a.x, dy = b.y - a.y;
      const d2 = dx * dx + dy * dy, min = STONE_R * 2;
      if (d2 >= min * min || d2 === 0) continue;
      const d = Math.sqrt(d2); dx /= d; dy /= d;
      const overlap = (min - d) / 2;
      a.x -= dx * overlap; a.y -= dy * overlap; b.x += dx * overlap; b.y += dy * overlap;
      const rel = (a.vx - b.vx) * dx + (a.vy - b.vy) * dy;
      if (rel > 0) {
        const e = 0.92, imp = rel * (1 + e) / 2;
        a.vx -= imp * dx; a.vy -= imp * dy; b.vx += imp * dx; b.vy += imp * dy;
        a.delivered = b.delivered = false;
        if (rel > 14) clack(Math.min(0.55, rel / 260));
      }
    }
  }
  // hog-line rule: a delivered stone that stops short of the far hog line without touching
  // another stone is removed (simplified free-guard handling)
  for (const s of G.stones) {
    if (s.active && s.delivered && !s.vx && !s.vy && s.x + STONE_R < HOG_FAR) s.active = false;
  }
  if (G.sweeping) {
    const s = G.stones[G.stones.length - 1];
    if (s && s.active && (s.vx || s.vy)) {
      const sp = Math.hypot(s.vx, s.vy) || 1;
      for (let k = 0; k < 3; k++) G.brush.push({
        x: s.x + s.vx / sp * (STONE_R + 8) + gauss() * 9,
        y: s.y + s.vy / sp * (STONE_R + 8) + gauss() * 13, life: 1 });
    }
  }
  for (const b of G.brush) b.life -= dt * 0.55;
  G.brush = G.brush.filter(b => b.life > 0);
}

// ---------- scoring ----------
function scoreEnd() {
  const inHouse = G.stones.filter(s => s.active &&
    Math.hypot(s.x - HOUSE.x, s.y - HOUSE.y) <= HOUSE.r + STONE_R * 0.4)
    .map(s => ({ team: s.team, d: Math.hypot(s.x - HOUSE.x, s.y - HOUSE.y) }))
    .sort((a, b) => a.d - b.d);
  if (!inHouse.length) return { team: -1, points: 0 };
  const best = inHouse[0].team;
  const oppBest = inHouse.find(s => s.team !== best);
  const points = inHouse.filter(s => s.team === best && (!oppBest || s.d < oppBest.d)).length;
  return { team: best, points };
}
function finishEnd() {
  const { team, points } = scoreEnd();
  G.endScores.push(team === -1 ? [0, 0] : team === 0 ? [points, 0] : [0, points]);
  if (team >= 0) { G.scores[team] += points; G.hammer = 1 - team; }
  G.lastEndText = team === -1 ? 'Blank end — no score'
    : `${TEAMS[team].name} score ${points} in end ${G.end}`;
  say(G.lastEndText);
  if (G.end >= ENDS) {
    G.screen = 'matchEnd';
    G.winner = G.scores[0] === G.scores[1] ? -1 : G.scores[0] > G.scores[1] ? 0 : 1;
    chime(G.winner === 0);
  } else G.screen = 'endSummary';
}
function nextTurn() {
  if (stonesLeft(0) === 0 && stonesLeft(1) === 0) { finishEnd(); return; }
  G.turn = 1 - G.turn;
  if (stonesLeft(G.turn) === 0) G.turn = 1 - G.turn;
  G.power = 0; G.aimAngle = 0;
  if (G.turn === 0) { G.phase = 'aim'; say('Your stone — aim, hold to charge, release'); }
  else { G.phase = 'aiThink'; G.aiTimer = 1.0 + rng() * 0.7; say('Rivals to play…'); }
}

// ---------- AI ----------
function aiDeliver() {
  const mine = G.stones.filter(s => s.active && s.team === 1);
  const theirs = G.stones.filter(s => s.active && s.team === 0)
    .sort((a, b) => Math.hypot(a.x - HOUSE.x, a.y - HOUSE.y) - Math.hypot(b.x - HOUSE.x, b.y - HOUSE.y));
  const shotStone = theirs[0];
  const lastStone = stonesLeft(1) === 1;
  let tx, ty, weight; // target point + extra distance factor
  const iAmShot = mine.some(s => Math.hypot(s.x - HOUSE.x, s.y - HOUSE.y) <
    (shotStone ? Math.hypot(shotStone.x - HOUSE.x, shotStone.y - HOUSE.y) : 1e9));
  if (shotStone && !iAmShot && Math.hypot(shotStone.x - HOUSE.x, shotStone.y - HOUSE.y) < HOUSE.r) {
    // takeout: hit the shot stone with hack weight
    tx = shotStone.x; ty = shotStone.y; weight = 1.32;
  } else if (!lastStone && G.thrown[1] === 0 && rng() < 0.55) {
    tx = HOUSE.x - 215; ty = CENTER_Y + (rng() < 0.5 ? -46 : 46); weight = 1; // guard
  } else {
    tx = HOUSE.x + gauss() * 26; ty = CENTER_Y + gauss() * 30; weight = 1;  // draw
  }
  const spin = ty > CENTER_Y ? -1 : 1;
  // aim off to allow for curl: offset the line opposite the curl direction
  const dist = Math.hypot(tx - HACK.x, ty - HACK.y);
  const curlOffset = 15 * spin;
  const angle = Math.atan2(ty - curlOffset - HACK.y, tx - HACK.x) + gauss() * 0.0062;
  const speed = speedFor(dist * weight) * (1 + gauss() * 0.021);
  deliver(1, angle, speed, spin);
}

// ---------- rendering ----------
function rr(x, y, w, h, r) {
  ctx.beginPath(); ctx.roundRect(x, y, w, h, r);
}
function text(str, x, y, size, color, align = 'center', weight = 700) {
  ctx.font = `${weight} ${size}px "Segoe UI", system-ui, sans-serif`;
  ctx.textAlign = align; ctx.textBaseline = 'middle'; ctx.fillStyle = color;
  ctx.fillText(str, x, y);
}
// deterministic ice speckle
const speckle = [];
{ let s = 1234567; const r = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < 900; i++) speckle.push([SHEET.x + r() * SHEET.w, SHEET.y + r() * SHEET.h, r()]); }

function drawSheet() {
  // arena backdrop
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#13273d'); bg.addColorStop(1, '#0a1521');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  // boards + ice
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,.55)'; ctx.shadowBlur = 34; ctx.shadowOffsetY = 10;
  rr(SHEET.x - 14, SHEET.y - 14, SHEET.w + 28, SHEET.h + 28, 26);
  ctx.fillStyle = '#274b6e'; ctx.fill(); ctx.restore();
  const ice = ctx.createLinearGradient(SHEET.x, 0, SHEET.x + SHEET.w, 0);
  ice.addColorStop(0, '#dceef8'); ice.addColorStop(0.5, '#eef7fc'); ice.addColorStop(1, '#d7e9f4');
  rr(SHEET.x, SHEET.y, SHEET.w, SHEET.h, 16); ctx.fillStyle = ice; ctx.fill();
  ctx.save(); rr(SHEET.x, SHEET.y, SHEET.w, SHEET.h, 16); ctx.clip();
  // pebble speckle + skate sheen bands
  for (const [x, y, r] of speckle) {
    ctx.fillStyle = r > 0.5 ? 'rgba(255,255,255,.5)' : 'rgba(150,185,210,.28)';
    ctx.fillRect(x, y, 2.2, 2.2);
  }
  for (let i = 0; i < 7; i++) {
    ctx.fillStyle = `rgba(255,255,255,${0.05 + i * 0.012})`;
    ctx.fillRect(SHEET.x, SHEET.y + i * 78 + 12, SHEET.w, 30);
  }
  // house rings
  const ring = (r, c) => { ctx.beginPath(); ctx.arc(HOUSE.x, HOUSE.y, r, 0, 6.284); ctx.fillStyle = c; ctx.fill(); };
  ring(HOUSE.r, '#2f6fb4'); ring(HOUSE.r * 0.66, '#f4f9fc'); ring(HOUSE.r * 0.34, '#c93a3a'); ring(17, '#f4f9fc');
  ctx.beginPath(); ctx.arc(HOUSE.x, HOUSE.y, HOUSE.r, 0, 6.284);
  ctx.strokeStyle = 'rgba(20,50,80,.35)'; ctx.lineWidth = 2; ctx.stroke();
  // lines: centre, tee, hog lines, back line
  ctx.strokeStyle = 'rgba(31,79,122,.55)'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(SHEET.x + 8, CENTER_Y); ctx.lineTo(SHEET.x + SHEET.w - 8, CENTER_Y); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(HOUSE.x, SHEET.y + 8); ctx.lineTo(HOUSE.x, SHEET.y + SHEET.h - 8); ctx.stroke();
  ctx.strokeStyle = '#c93a3a'; ctx.lineWidth = 7;
  for (const x of [452, HOG_FAR]) { ctx.beginPath(); ctx.moveTo(x, SHEET.y + 6); ctx.lineTo(x, SHEET.y + SHEET.h - 6); ctx.stroke(); }
  ctx.strokeStyle = 'rgba(31,79,122,.8)'; ctx.lineWidth = 4;
  ctx.beginPath(); ctx.moveTo(BACK, SHEET.y + 6); ctx.lineTo(BACK, SHEET.y + SHEET.h - 6); ctx.stroke();
  // hack
  ctx.fillStyle = '#33475c'; rr(HACK.x - 26, HACK.y - 30, 16, 60, 5); ctx.fill();
  ctx.fillStyle = '#5b7a99'; rr(HACK.x - 26, HACK.y - 30, 6, 60, 3); ctx.fill();
  text('HOG LINE', HOG_FAR, SHEET.y + 24, 15, 'rgba(160,40,40,.75)');
  text('TEE', HOUSE.x, SHEET.y + SHEET.h - 22, 15, 'rgba(31,79,122,.7)');
  ctx.restore();
}
function drawBrush() {
  for (const b of G.brush) {
    ctx.beginPath(); ctx.ellipse(b.x, b.y, 17, 8, 0, 0, 6.284);
    ctx.fillStyle = `rgba(255,255,255,${0.5 * b.life})`; ctx.fill();
    ctx.strokeStyle = `rgba(140,180,205,${0.35 * b.life})`; ctx.lineWidth = 1.5; ctx.stroke();
  }
}
function drawStone(s, ghost = false) {
  const t = TEAMS[s.team];
  ctx.save(); if (ghost) ctx.globalAlpha = 0.92;
  ctx.beginPath(); ctx.ellipse(s.x + 4, s.y + 7, STONE_R, STONE_R * 0.82, 0, 0, 6.284);
  ctx.fillStyle = 'rgba(25,55,85,.30)'; ctx.fill();
  const body = ctx.createRadialGradient(s.x - 7, s.y - 8, 3, s.x, s.y, STONE_R + 2);
  body.addColorStop(0, '#9fb2c2'); body.addColorStop(0.55, '#66798c'); body.addColorStop(1, '#3c4c5e');
  ctx.beginPath(); ctx.arc(s.x, s.y, STONE_R, 0, 6.284); ctx.fillStyle = body; ctx.fill();
  ctx.strokeStyle = 'rgba(20,35,50,.6)'; ctx.lineWidth = 1.5; ctx.stroke();
  // running band + coloured top + handle
  ctx.beginPath(); ctx.arc(s.x, s.y, STONE_R * 0.78, 0, 6.284);
  ctx.strokeStyle = 'rgba(230,242,250,.55)'; ctx.lineWidth = 3; ctx.stroke();
  const top = ctx.createRadialGradient(s.x - 4, s.y - 5, 2, s.x, s.y, STONE_R * 0.62);
  top.addColorStop(0, t.light); top.addColorStop(1, t.color);
  ctx.beginPath(); ctx.arc(s.x, s.y, STONE_R * 0.62, 0, 6.284); ctx.fillStyle = top; ctx.fill();
  ctx.save(); ctx.translate(s.x, s.y); ctx.rotate(s.angle || 0);
  ctx.fillStyle = t.dark; rr(-11, -3.4, 22, 6.8, 3.4); ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,.35)'; rr(-11, -3.4, 22, 2.4, 1.2); ctx.fill();
  ctx.restore();
  ctx.beginPath(); ctx.arc(s.x - 6, s.y - 8, 4.5, 0, 6.284);
  ctx.fillStyle = 'rgba(255,255,255,.5)'; ctx.fill();
  ctx.restore();
}
function drawAim() {
  if (G.screen !== 'play' || G.turn !== 0 || (G.phase !== 'aim' && G.phase !== 'charge')) return;
  drawStone({ x: HACK.x, y: HACK.y, team: 0, angle: 0 }, true);
  // predicted path with curl, dotted
  const speed = speedFor(560 + G.power * 620);
  let x = HACK.x, y = HACK.y, vx = Math.cos(G.aimAngle) * speed, vy = Math.sin(G.aimAngle) * speed;
  ctx.fillStyle = 'rgba(20,70,120,.75)';
  for (let i = 0; i < 260; i++) {
    const sp = Math.hypot(vx, vy); if (sp < 4) break;
    const lat = CURL * G.spin * sp * (1 + 60 / (sp + 60));
    vx += -vy / sp * lat * 0.05; vy += vx / sp * lat * 0.05;
    const ns = Math.max(0, sp - FRICTION * 0.05), cur = Math.hypot(vx, vy) || 1;
    vx *= ns / cur; vy *= ns / cur; x += vx * 0.05; y += vy * 0.05;
    if (i % 4 === 0) { ctx.beginPath(); ctx.arc(x, y, 3.4, 0, 6.284); ctx.fill(); }
    if (x > BACK) break;
  }
  ctx.beginPath(); ctx.arc(x, y, STONE_R, 0, 6.284);
  ctx.strokeStyle = 'rgba(226,59,59,.8)'; ctx.lineWidth = 2.5; ctx.setLineDash([6, 5]); ctx.stroke(); ctx.setLineDash([]);
  // power + spin panel
  const px = 150, py = 648;
  text('POWER', px, py - 2, 15, '#bcd6ea', 'left');
  rr(px + 78, py - 11, 300, 20, 10); ctx.fillStyle = 'rgba(255,255,255,.14)'; ctx.fill();
  const grad = ctx.createLinearGradient(px + 78, 0, px + 378, 0);
  grad.addColorStop(0, '#57c785'); grad.addColorStop(0.65, '#f2c230'); grad.addColorStop(1, '#e23b3b');
  rr(px + 78, py - 11, 300 * G.power, 20, 10); ctx.fillStyle = grad; ctx.fill();
  text(G.spin > 0 ? 'CURL ⟳  (Q/E)' : 'CURL ⟲  (Q/E)', px + 420, py - 2, 16, '#bcd6ea', 'left');
  text('Mouse aim · hold & release to deliver · hold while sliding to sweep',
    W / 2, 694, 16, 'rgba(188,214,234,.75)');
}
function drawHud() {
  // scoreboard
  rr(330, 14, 620, 62, 14); ctx.fillStyle = 'rgba(8,22,38,.82)'; ctx.fill();
  ctx.strokeStyle = 'rgba(140,190,230,.35)'; ctx.lineWidth = 1.5; ctx.stroke();
  text('YOU', 430, 34, 17, TEAMS[0].light);
  text(String(G.scores[0]), 430, 60, 26, '#fff');
  text('RIVALS', 850, 34, 17, TEAMS[1].light);
  text(String(G.scores[1]), 850, 60, 26, '#fff');
  text(`END ${Math.min(G.end, ENDS)} / ${ENDS}`, 640, 32, 17, '#bcd6ea');
  text(G.hammer === 0 ? '⚒ your hammer' : '⚒ rivals’ hammer', 640, 58, 15, '#8fb4d4');
  for (let e = 0; e < ENDS; e++) {
    const sc = G.endScores[e];
    text(sc ? `${sc[0]}–${sc[1]}` : '·', 560 + e * 54, 58, 14, 'rgba(188,214,234,.0)');
  }
  // stones remaining pips
  for (let team = 0; team < 2; team++) {
    const x0 = team === 0 ? 150 : 1006, y = 45;
    text(TEAMS[team].name, x0 + 62, 22, 14, TEAMS[team].light);
    for (let i = 0; i < STONES_PER_END; i++) {
      ctx.beginPath(); ctx.arc(x0 + i * 25, y, 9, 0, 6.284);
      ctx.fillStyle = i < stonesLeft(team) ? TEAMS[team].color : 'rgba(255,255,255,.13)'; ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.4)'; ctx.lineWidth = 1; ctx.stroke();
    }
  }
  if (G.messageT > 0 && G.message) {
    ctx.save(); ctx.globalAlpha = Math.min(1, G.messageT);
    rr(340, 86, 600, 36, 18); ctx.fillStyle = 'rgba(8,22,38,.78)'; ctx.fill();
    text(G.message, W / 2, 105, 19, '#eaf4fc'); ctx.restore();
  }
}
function panel(title, lines, footer) {
  ctx.fillStyle = 'rgba(6,16,28,.55)'; ctx.fillRect(0, 0, W, H);
  rr(290, 128, 700, 464, 26); ctx.fillStyle = 'rgba(10,28,47,.94)'; ctx.fill();
  ctx.strokeStyle = 'rgba(140,190,230,.45)'; ctx.lineWidth = 2; ctx.stroke();
  text(title, W / 2, 196, 54, '#f2f8fd');
  lines.forEach((l, i) => text(l, W / 2, 262 + i * 38, 21, '#c4dcee', 'center', 500));
  text(footer, W / 2, 548, 20, '#ffd76a');
}
function draw() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#0b1622'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(scale, 0, 0, scale, offX, offY);
  drawSheet(); drawBrush();
  const sorted = [...G.stones].filter(s => s.active).sort((a, b) => a.y - b.y);
  for (const s of sorted) drawStone(s);
  if (G.screen === 'play') { drawAim(); drawHud(); }
  if (G.screen === 'title') {
    drawHud();
    // decorative stones in the house
    panel('GRANITE & ICE', [
      'A four-end curling duel against the Rivals.',
      'Aim with the mouse · Q/E sets the curl',
      'Hold to charge power, release to deliver',
      'Hold again while it slides to sweep —',
      'sweeping carries the stone farther and straighter.',
      'Closest stone to the button scores the end.',
    ], 'Click or press Enter to play');
  }
  if (G.screen === 'endSummary') {
    drawHud();
    panel(`END ${G.end} COMPLETE`, [
      G.lastEndText, '',
      `YOU  ${G.scores[0]}   —   ${G.scores[1]}  RIVALS`,
      G.hammer === 0 ? 'You hold the hammer next end.' : 'Rivals hold the hammer next end.',
    ], 'Click or press Enter for the next end');
  }
  if (G.screen === 'matchEnd') {
    drawHud();
    panel(G.winner === 0 ? '🏆 YOU WIN' : G.winner === 1 ? 'RIVALS WIN' : 'A DRAW', [
      `Final score   YOU ${G.scores[0]} — ${G.scores[1]} RIVALS`, '',
      ...G.endScores.map((s, i) => `End ${i + 1}:   ${s[0]} – ${s[1]}`),
    ], 'Click or press Enter to play again');
  }
}

// ---------- input & loop ----------
function toGame(e) {
  const r = canvas.getBoundingClientRect();
  mouse.x = ((e.clientX - r.left) * (canvas.width / r.width) - offX) / scale;
  mouse.y = ((e.clientY - r.top) * (canvas.height / r.height) - offY) / scale;
}
canvas.addEventListener('pointermove', toGame);
canvas.addEventListener('pointerdown', e => {
  toGame(e); audio(); mouse.down = true;
  if (G.screen === 'title' || G.screen === 'matchEnd') { G.screen = 'play'; newMatch(); return; }
  if (G.screen === 'endSummary') { G.end++; G.screen = 'play'; startEnd(); return; }
  if (G.phase === 'aim' && G.turn === 0) { G.phase = 'charge'; G.power = 0; G.chargeDir = 1; }
  else if (G.phase === 'sliding') G.sweeping = true;
});
addEventListener('pointerup', () => {
  mouse.down = false;
  if (G.screen === 'play' && G.phase === 'charge' && G.turn === 0) {
    deliver(0, G.aimAngle, speedFor(560 + G.power * 620), G.spin);
    say('Sweep! Hold mouse or Space to carry it');
  }
  G.sweeping = false;
});
addEventListener('keydown', e => {
  audio();
  if (e.code === 'Enter' || e.code === 'Space') {
    if (G.screen === 'title' || G.screen === 'matchEnd') { G.screen = 'play'; newMatch(); e.preventDefault(); return; }
    if (G.screen === 'endSummary') { G.end++; G.screen = 'play'; startEnd(); e.preventDefault(); return; }
  }
  keys.add(e.code);
  if (e.code === 'KeyQ') G.spin = -1;
  if (e.code === 'KeyE') G.spin = 1;
  if (e.code === 'Space') {
    e.preventDefault();
    if (G.phase === 'aim' && G.turn === 0 && G.screen === 'play') { G.phase = 'charge'; G.power = 0; G.chargeDir = 1; }
    else if (G.phase === 'sliding') G.sweeping = true;
  }
  if (e.code === 'KeyR' && G.screen !== 'title') { G.screen = 'play'; newMatch(); }
});
addEventListener('keyup', e => {
  keys.delete(e.code);
  if (e.code === 'Space') {
    if (G.screen === 'play' && G.phase === 'charge' && G.turn === 0)
      deliver(0, G.aimAngle, speedFor(560 + G.power * 620), G.spin);
    G.sweeping = false;
  }
});

function update(dt) {
  G.time += dt;
  if (G.messageT > 0) G.messageT -= dt;
  if (G.screen !== 'play') return;
  if (G.phase === 'aim' || G.phase === 'charge') {
    const target = Math.atan2(mouse.y - HACK.y, Math.max(60, mouse.x - HACK.x));
    G.aimAngle = Math.max(-0.30, Math.min(0.30, target));
    if (keys.has('ArrowUp')) G.aimAngle -= dt * 0.12;
    if (keys.has('ArrowDown')) G.aimAngle += dt * 0.12;
    if (G.phase === 'charge') {
      G.power += G.chargeDir * dt * 0.85;
      if (G.power >= 1) { G.power = 1; G.chargeDir = -1; }
      if (G.power <= 0) { G.power = 0; G.chargeDir = 1; }
    }
  }
  if (G.phase === 'aiThink') {
    G.aiTimer -= dt;
    if (G.aiTimer <= 0) aiDeliver();
  }
  if (G.phase === 'sliding') {
    stepPhysics(dt);
    const s = G.stones[G.stones.length - 1];
    const speed = s && s.active ? Math.hypot(s.vx, s.vy) : 0;
    if (slideGain) slideGain.gain.value += ((speed > 8 ? Math.min(0.20, speed / 1600) : 0) - slideGain.gain.value) * 0.12;
    if (sweepGain) sweepGain.gain.value += ((G.sweeping && speed > 30 ? 0.10 : 0) - sweepGain.gain.value) * 0.2;
    if (!moving()) {
      G.settleTimer += dt;
      if (G.settleTimer > 0.55) { G.sweeping = false; nextTurn(); }
    } else G.settleTimer = 0;
  } else {
    if (slideGain) slideGain.gain.value *= 0.9;
    if (sweepGain) sweepGain.gain.value *= 0.9;
  }
}

// ---------- screenshot scenes ----------
function stageShot(name) {
  G.screen = 'play'; G.end = 3; G.hammer = 0; G.scores = [3, 2];
  G.endScores = [[2, 0], [1, 2]]; G.message = ''; G.messageT = 0;
  const put = (x, y, team, angle) => G.stones.push(
    { x, y, vx: 0, vy: 0, spin: 1, team, active: true, angle, delivered: false });
  if (name === 'start') {
    G.screen = 'title'; G.end = 1; G.scores = [0, 0]; G.endScores = []; G.hammer = 1;
    put(HOUSE.x - 28, HOUSE.y - 34, 0, 0.6); put(HOUSE.x + 44, HOUSE.y + 30, 1, 2.4);
    put(HOUSE.x - 96, HOUSE.y + 62, 1, 1.2); put(HOUSE.x - 190, HOUSE.y - 40, 0, 2.9);
    G.thrown = [0, 0];
  } else if (name === 'play') {
    put(HOUSE.x - 22, HOUSE.y - 26, 0, 0.7); put(HOUSE.x + 52, HOUSE.y + 44, 1, 2.2);
    put(HOUSE.x - 88, HOUSE.y + 58, 1, 1.1); put(HOUSE.x - 132, HOUSE.y - 72, 0, 2.8);
    put(HOUSE.x - 215, HOUSE.y + 18, 1, 0.3); put(716, 292, 0, 1.9);
    G.thrown = [3, 3]; G.turn = 0; G.phase = 'aim'; G.power = 0.42; G.aimAngle = -0.035; G.spin = 1;
    for (let i = 0; i < 46; i++) {
      const t = i / 46;
      G.brush.push({ x: 560 + t * 150 + Math.sin(t * 9) * 7, y: 322 - t * 26 + gauss() * 8, life: 0.25 + t * 0.75 });
    }
    G.message = 'Your stone — aim, hold to charge, release'; G.messageT = 3;
  } else if (name === 'end') {
    G.screen = 'matchEnd'; G.end = 4; G.scores = [6, 4]; G.winner = 0;
    G.endScores = [[2, 0], [1, 2], [0, 2], [3, 0]];
    put(HOUSE.x - 18, HOUSE.y - 20, 0, 0.7); put(HOUSE.x + 38, HOUSE.y + 30, 0, 2.0);
    put(HOUSE.x - 70, HOUSE.y + 52, 0, 1.3); put(HOUSE.x + 96, HOUSE.y - 58, 1, 2.6);
    put(HOUSE.x - 150, HOUSE.y - 84, 1, 0.4);
    G.thrown = [6, 6];
  }
  draw(); draw();
  window.__shotReady = true;
}

window.__game = G;
if (shot) stageShot(shot);
else {
  let last = performance.now();
  const frame = now => {
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    update(dt); draw();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
