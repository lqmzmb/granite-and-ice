// Granite & Ice v2 — an original top-down curling game. Plain canvas + ES module, no assets,
// no network. ?seed=N fixes randomness; ?shot=start|play|end stages deterministic scenes
// for screenshots and sets window.__shotReady once painted.
const W = 1280, H = 720;
const SHEET = { x: 120, y: 104, w: 1040, h: 512 };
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
const DIFFS = {
  easy:   { label: 'EASY',   angleErr: 0.015, speedErr: 0.046, takeout: 0.45, guard: 0.25 },
  normal: { label: 'NORMAL', angleErr: 0.0062, speedErr: 0.021, takeout: 0.9,  guard: 0.55 },
  hard:   { label: 'HARD',   angleErr: 0.003, speedErr: 0.011, takeout: 1,    guard: 0.78 },
};

const params = new URLSearchParams(location.search);
const shot = params.get('shot');
let seed = Number.parseInt(params.get('seed') ?? '', 10);
if (!Number.isInteger(seed)) seed = Math.floor(Math.random() * 4294967296);
function rng() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }
function gauss() { return (rng() + rng() + rng() - 1.5) / 1.5; }
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const distHouse = s => Math.hypot(s.x - HOUSE.x, s.y - HOUSE.y);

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
function tone(freq, dur, vol, type = 'sine', slideTo = 0, delay = 0) {
  if (!AC) return;
  const t = AC.currentTime + delay, o = AC.createOscillator(), g = AC.createGain();
  o.type = type; o.frequency.setValueAtTime(freq, t);
  if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  o.connect(g).connect(AC.destination); o.start(t); o.stop(t + dur + 0.02);
}
const clack = s => tone(1900, 0.12, Math.min(0.5, s), 'triangle', 700);
const chime = win => [523, 659, 784, win ? 1047 : 392].forEach((f, i) => tone(f, 0.5, 0.16, 'sine', 0, i * 0.14));
const uiClick = () => tone(880, 0.07, 0.08, 'sine', 660);

// ---------- game state ----------
const G = {
  screen: 'title',           // title | play | endSummary | matchEnd
  end: 1, hammer: 1,
  scores: [0, 0], endScores: [],
  stones: [], thrown: [0, 0], turn: 0,
  phase: 'aim',              // aim | charge | sliding | aiThink
  aimAngle: 0, power: 0, chargeDir: 1, spin: 1,
  sweeping: false, brush: [], particles: [], trail: [],
  message: '', messageT: 0, aiTimer: 0, settleTimer: 0,
  lastEndText: '', winner: -1, time: 0,
  difficulty: 'normal', paused: false,
  tutorial: 0,               // 0 aim, 1 charge, 2 sweep, 3 done
  shake: 0, slowmo: 0, slowmoUsed: false, panelT: 0, confetti: [],
  hint: null,
};
const mouse = { x: 700, y: 360, down: false };
const keys = new Set();
let buttons = [];            // rebuilt every draw: {x,y,w,h,label,action,primary,selected}

function say(text) { G.message = text; G.messageT = 3.2; statusEl.textContent = text; }
function newMatch() {
  G.end = 1; G.hammer = 1; G.scores = [0, 0]; G.endScores = []; G.winner = -1;
  G.paused = false; G.confetti = [];
  startEnd();
}
function startEnd() {
  G.stones = []; G.thrown = [0, 0]; G.brush = []; G.particles = []; G.trail = [];
  G.turn = 1 - G.hammer;
  G.phase = G.turn === 0 ? 'aim' : 'aiThink'; G.aiTimer = 1.1;
  G.power = 0; G.spin = 1; G.aimAngle = 0; G.slowmo = 0;
  say(`End ${G.end} of ${ENDS} — ${TEAMS[G.hammer].name} hold the hammer`);
}
const stonesLeft = team => STONES_PER_END - G.thrown[team];
const moving = () => G.stones.some(s => s.active && (s.vx || s.vy));
const speedFor = d => Math.sqrt(2 * FRICTION * Math.max(0, d));

function deliver(team, angle, speed, spin) {
  const s = { x: HACK.x, y: HACK.y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
              spin, team, active: true, angle: rng() * 6.28, delivered: true };
  G.stones.push(s); G.thrown[team]++; G.phase = 'sliding'; G.settleTimer = 0;
  G.trail = []; G.slowmoUsed = false; G.slowmo = 0;
  burst(HACK.x + 10, HACK.y, 10, 'rgba(220,240,255,', 60);
  return s;
}
function burst(x, y, n, colorPrefix, speed = 120) {
  for (let i = 0; i < n; i++) {
    const a = rng() * 6.284, v = speed * (0.3 + rng());
    G.particles.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 30,
      life: 1, decay: 1.6 + rng(), color: colorPrefix, size: 1.6 + rng() * 2.6 });
  }
}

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
      if (s.x > BACK + STONE_R || s.y < SHEET.y - 6 || s.y > SHEET.y + SHEET.h + 6) s.active = false;
    }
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
        if (rel > 14) {
          clack(rel / 260);
          burst((a.x + b.x) / 2, (a.y + b.y) / 2, Math.min(22, 4 + rel / 9), 'rgba(255,214,120,', 90 + rel);
          if (rel > 130) { G.shake = Math.min(7, rel / 32); maybeSlowmo('Big hit!'); }
        }
      }
    }
  }
  for (const s of G.stones) {
    if (s.active && s.delivered && !s.vx && !s.vy && s.x + STONE_R < HOG_FAR) s.active = false;
  }
  const cur = G.stones[G.stones.length - 1];
  if (cur && cur.active && (cur.vx || cur.vy)) {
    G.trail.push({ x: cur.x, y: cur.y, team: cur.team, life: 1 });
    if (G.trail.length > 90) G.trail.shift();
    // key-stone slow motion: entering the house slowly, once per delivery
    if (!G.slowmoUsed && distHouse(cur) < HOUSE.r + 30 && Math.hypot(cur.vx, cur.vy) < 150)
      maybeSlowmo('Into the house…');
  }
  if (G.sweeping && cur && cur.active && (cur.vx || cur.vy)) {
    const sp = Math.hypot(cur.vx, cur.vy) || 1;
    for (let k = 0; k < 3; k++) G.brush.push({
      x: cur.x + cur.vx / sp * (STONE_R + 8) + gauss() * 9,
      y: cur.y + cur.vy / sp * (STONE_R + 8) + gauss() * 13, life: 1 });
    if (rng() < 0.7) G.particles.push({
      x: cur.x + cur.vx / sp * STONE_R, y: cur.y + cur.vy / sp * STONE_R + gauss() * 14,
      vx: -cur.vx / sp * 40 + gauss() * 50, vy: gauss() * 70 - 20,
      life: 1, decay: 2.4, color: 'rgba(235,248,255,', size: 1.8 + rng() * 2 });
  }
  for (const b of G.brush) b.life -= dt * 0.55;
  G.brush = G.brush.filter(b => b.life > 0);
  for (const t of G.trail) t.life -= dt * 0.5;
  G.trail = G.trail.filter(t => t.life > 0);
}
function maybeSlowmo(label) {
  if (G.slowmoUsed || shot) return;
  G.slowmoUsed = true; G.slowmo = 1.15; say(`${label}  (click to skip slow-mo)`);
}
function stepParticles(dt) {
  for (const p of G.particles) {
    p.x += p.vx * dt; p.y += p.vy * dt; p.vy += 260 * dt; p.life -= p.decay * dt;
  }
  G.particles = G.particles.filter(p => p.life > 0);
  for (const c of G.confetti) {
    c.x += c.vx * dt; c.y += c.vy * dt; c.vy += 130 * dt; c.rot += c.vr * dt;
    if (c.y > H + 20) { c.y = -20; c.x = rng() * W; c.vy = 40 + rng() * 80; }
  }
}

// ---------- scoring & strategy ----------
function houseStones() {
  return G.stones.filter(s => s.active && distHouse(s) <= HOUSE.r + STONE_R * 0.4)
    .sort((a, b) => distHouse(a) - distHouse(b));
}
function scoreEnd() {
  const inHouse = houseStones();
  if (!inHouse.length) return { team: -1, points: 0 };
  const best = inHouse[0].team;
  const opp = inHouse.find(s => s.team !== best);
  const points = inHouse.filter(s => s.team === best && (!opp || distHouse(s) < distHouse(opp))).length;
  return { team: best, points };
}
function scoringStones() {           // stones currently counting, for highlight
  const inHouse = houseStones();
  if (!inHouse.length) return [];
  const best = inHouse[0].team, opp = inHouse.find(s => s.team !== best);
  return inHouse.filter(s => s.team === best && (!opp || distHouse(s) < distHouse(opp)));
}
function strategyHint() {
  const inHouse = houseStones();
  const mine = inHouse.filter(s => s.team === 0), theirs = inHouse.filter(s => s.team === 1);
  const guard = G.stones.some(s => s.active && s.x > HOG_FAR - 170 && s.x < HOUSE.x - HOUSE.r - 6
    && Math.abs(s.y - CENTER_Y) < 80);
  const last = stonesLeft(0) === 1;
  if (!G.stones.some(s => s.active))
    return { title: 'DRAW', text: 'Empty house — draw to the button and set the tone.' };
  if (theirs.length && (!mine.length || distHouse(theirs[0]) < distHouse(mine[0]))) {
    if (guard) return { title: 'DRAW AROUND', text: 'A guard blocks the takeout — curl around it into the house.' };
    return { title: 'TAKEOUT', text: 'Rivals hold shot (marked !). Hit it with extra weight to remove it.' };
  }
  if (mine.length && last)
    return { title: 'PROTECT', text: 'Last stone and you hold shot — guard it or add a counter.' };
  if (mine.length)
    return { title: 'GUARD / ADD', text: 'You hold shot (gold ring). Guard it, or draw a second counter.' };
  return { title: 'DRAW', text: 'Nobody is counting — draw into the house, closer than theirs.' };
}
function finishEnd() {
  const { team, points } = scoreEnd();
  G.endScores.push(team === -1 ? [0, 0] : team === 0 ? [points, 0] : [0, points]);
  if (team >= 0) { G.scores[team] += points; G.hammer = 1 - team; }
  G.lastEndText = team === -1 ? 'Blank end — no score'
    : `${TEAMS[team].name} score ${points} in end ${G.end}`;
  say(G.lastEndText); G.panelT = 0;
  if (G.end >= ENDS) {
    G.screen = 'matchEnd';
    G.winner = G.scores[0] === G.scores[1] ? -1 : G.scores[0] > G.scores[1] ? 0 : 1;
    chime(G.winner === 0);
    if (G.winner === 0) for (let i = 0; i < 130; i++) G.confetti.push({
      x: rng() * W, y: -rng() * H, vx: gauss() * 60, vy: 50 + rng() * 110,
      rot: rng() * 6.28, vr: gauss() * 7, color: ['#e23b3b', '#f2c230', '#57c785', '#7ec3ee'][i % 4] });
  } else G.screen = 'endSummary';
}
function nextTurn() {
  if (G.tutorial === 2) G.tutorial = 3;
  if (stonesLeft(0) === 0 && stonesLeft(1) === 0) { finishEnd(); return; }
  G.turn = 1 - G.turn;
  if (stonesLeft(G.turn) === 0) G.turn = 1 - G.turn;
  G.power = 0; G.aimAngle = 0;
  if (G.turn === 0) { G.phase = 'aim'; say('Your stone — aim, hold to charge, release'); }
  else { G.phase = 'aiThink'; G.aiTimer = 1.0 + rng() * 0.7; say('Rivals to play…'); }
}

// ---------- AI ----------
function aiDeliver() {
  const D = DIFFS[G.difficulty];
  const mine = G.stones.filter(s => s.active && s.team === 1);
  const theirs = G.stones.filter(s => s.active && s.team === 0)
    .sort((a, b) => distHouse(a) - distHouse(b));
  const shotStone = theirs[0];
  const lastStone = stonesLeft(1) === 1;
  let tx, ty, weight;
  const iAmShot = mine.some(s => distHouse(s) < (shotStone ? distHouse(shotStone) : 1e9));
  if (shotStone && !iAmShot && distHouse(shotStone) < HOUSE.r && rng() < D.takeout) {
    tx = shotStone.x; ty = shotStone.y; weight = 1.32;                    // takeout
  } else if (!lastStone && G.thrown[1] === 0 && rng() < D.guard) {
    tx = HOUSE.x - 215; ty = CENTER_Y + (rng() < 0.5 ? -46 : 46); weight = 1; // guard
  } else if (iAmShot && G.difficulty === 'hard' && shotStone) {
    tx = shotStone.x - 44; ty = shotStone.y; weight = 1;                  // freeze
  } else {
    tx = HOUSE.x + gauss() * 26; ty = CENTER_Y + gauss() * 30; weight = 1; // draw
  }
  const spin = ty > CENTER_Y ? -1 : 1;
  const dist = Math.hypot(tx - HACK.x, ty - HACK.y);
  const angle = Math.atan2(ty - 15 * spin - HACK.y, tx - HACK.x) + gauss() * D.angleErr;
  const speed = speedFor(dist * weight) * (1 + gauss() * D.speedErr);
  deliver(1, angle, speed, spin);
}

// ---------- rendering ----------
function rr(x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); }
function text(str, x, y, size, color, align = 'center', weight = 700) {
  ctx.font = `${weight} ${size}px "Segoe UI", system-ui, sans-serif`;
  ctx.textAlign = align; ctx.textBaseline = 'middle'; ctx.fillStyle = color;
  ctx.fillText(str, x, y);
}
const speckle = [];
{ let s = 1234567; const r = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < 1400; i++) speckle.push([SHEET.x + r() * SHEET.w, SHEET.y + r() * SHEET.h, r()]); }
const crowd = [];
{ let s = 987654; const r = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < 260; i++) crowd.push([r() * W, r() < 0.5 ? r() * 52 : H - r() * 40, r()]); }

function drawArena() {
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#1a3350'); bg.addColorStop(0.5, '#0e2036'); bg.addColorStop(1, '#081423');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  for (const [x, y, r] of crowd) {           // arena crowd bokeh
    ctx.beginPath(); ctx.arc(x, y, 2 + r * 3.4, 0, 6.284);
    ctx.fillStyle = `hsla(${200 + r * 140},45%,${38 + r * 30}%,.35)`; ctx.fill();
  }
  for (const lx of [300, 640, 980]) {        // spotlight cones
    const cone = ctx.createLinearGradient(lx, 0, lx, SHEET.y + SHEET.h);
    cone.addColorStop(0, 'rgba(190,225,255,.16)'); cone.addColorStop(1, 'rgba(190,225,255,0)');
    ctx.fillStyle = cone; ctx.beginPath();
    ctx.moveTo(lx - 26, 0); ctx.lineTo(lx + 26, 0);
    ctx.lineTo(lx + 300, SHEET.y + SHEET.h); ctx.lineTo(lx - 300, SHEET.y + SHEET.h);
    ctx.closePath(); ctx.fill();
  }
}
function drawSheet() {
  drawArena();
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 40; ctx.shadowOffsetY = 14;
  rr(SHEET.x - 16, SHEET.y - 16, SHEET.w + 32, SHEET.h + 32, 28);
  const board = ctx.createLinearGradient(0, SHEET.y - 16, 0, SHEET.y + SHEET.h + 16);
  board.addColorStop(0, '#35648f'); board.addColorStop(1, '#1d3f5e');
  ctx.fillStyle = board; ctx.fill(); ctx.restore();
  text('G R A N I T E   &   I C E', W / 2, SHEET.y + SHEET.h + 9, 13, 'rgba(210,235,255,.55)');
  const ice = ctx.createLinearGradient(SHEET.x, SHEET.y, SHEET.x + SHEET.w, SHEET.y + SHEET.h);
  ice.addColorStop(0, '#cfe6f4'); ice.addColorStop(0.45, '#f2f9fd');
  ice.addColorStop(0.75, '#e2f0f9'); ice.addColorStop(1, '#c9e0f0');
  rr(SHEET.x, SHEET.y, SHEET.w, SHEET.h, 16); ctx.fillStyle = ice; ctx.fill();
  ctx.save(); rr(SHEET.x, SHEET.y, SHEET.w, SHEET.h, 16); ctx.clip();
  for (const [x, y, r] of speckle) {
    ctx.fillStyle = r > 0.5 ? 'rgba(255,255,255,.55)' : 'rgba(140,178,205,.30)';
    ctx.fillRect(x, y, 2.2, 2.2);
  }
  for (let i = 0; i < 8; i++) {              // sheen bands
    const g = ctx.createLinearGradient(0, SHEET.y + i * 66, 0, SHEET.y + i * 66 + 40);
    g.addColorStop(0, 'rgba(255,255,255,0)');
    g.addColorStop(0.5, `rgba(255,255,255,${0.10 + i * 0.012})`);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.fillRect(SHEET.x, SHEET.y + i * 66, SHEET.w, 40);
  }
  // house with radial shading
  const ring = (r, c0, c1) => {
    const g = ctx.createRadialGradient(HOUSE.x - r * 0.3, HOUSE.y - r * 0.3, r * 0.1, HOUSE.x, HOUSE.y, r);
    g.addColorStop(0, c0); g.addColorStop(1, c1);
    ctx.beginPath(); ctx.arc(HOUSE.x, HOUSE.y, r, 0, 6.284); ctx.fillStyle = g; ctx.fill();
  };
  ring(HOUSE.r, '#4a8cc9', '#25609c'); ring(HOUSE.r * 0.66, '#ffffff', '#dcebf5');
  ring(HOUSE.r * 0.34, '#e05252', '#a82c2c'); ring(17, '#ffffff', '#d7e6f0');
  ctx.beginPath(); ctx.arc(HOUSE.x, HOUSE.y, HOUSE.r, 0, 6.284);
  ctx.strokeStyle = 'rgba(20,50,80,.4)'; ctx.lineWidth = 2; ctx.stroke();
  ctx.strokeStyle = 'rgba(31,79,122,.5)'; ctx.lineWidth = 3;
  ctx.beginPath(); ctx.moveTo(SHEET.x + 8, CENTER_Y); ctx.lineTo(SHEET.x + SHEET.w - 8, CENTER_Y); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(HOUSE.x, SHEET.y + 8); ctx.lineTo(HOUSE.x, SHEET.y + SHEET.h - 8); ctx.stroke();
  ctx.strokeStyle = 'rgba(201,58,58,.9)'; ctx.lineWidth = 7;
  for (const x of [452, HOG_FAR]) { ctx.beginPath(); ctx.moveTo(x, SHEET.y + 6); ctx.lineTo(x, SHEET.y + SHEET.h - 6); ctx.stroke(); }
  ctx.strokeStyle = 'rgba(31,79,122,.85)'; ctx.lineWidth = 4;
  ctx.beginPath(); ctx.moveTo(BACK, SHEET.y + 6); ctx.lineTo(BACK, SHEET.y + SHEET.h - 6); ctx.stroke();
  ctx.fillStyle = '#2c4156'; rr(HACK.x - 28, HACK.y - 32, 17, 64, 5); ctx.fill();
  ctx.fillStyle = '#6d8fab'; rr(HACK.x - 28, HACK.y - 32, 6, 64, 3); ctx.fill();
  text('HOG LINE', HOG_FAR, SHEET.y + 24, 15, 'rgba(160,40,40,.8)');
  text('TEE', HOUSE.x, SHEET.y + SHEET.h - 22, 15, 'rgba(31,79,122,.75)');
  // glass reflection streak + vignette inside the sheet
  const streak = ctx.createLinearGradient(SHEET.x + 200, 0, SHEET.x + 620, 0);
  streak.addColorStop(0, 'rgba(255,255,255,0)'); streak.addColorStop(0.5, 'rgba(255,255,255,.13)');
  streak.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.save(); ctx.translate(W / 2, H / 2); ctx.rotate(0.32); ctx.fillStyle = streak;
  ctx.fillRect(-W, -H, W * 2, H * 2); ctx.restore();
  const vig = ctx.createRadialGradient(W / 2, H / 2, H * 0.42, W / 2, H / 2, W * 0.62);
  vig.addColorStop(0, 'rgba(10,30,55,0)'); vig.addColorStop(1, 'rgba(10,30,55,.20)');
  ctx.fillStyle = vig; ctx.fillRect(SHEET.x, SHEET.y, SHEET.w, SHEET.h);
  ctx.restore();
}
function drawBrushTrail() {
  for (const t of G.trail) {
    ctx.beginPath(); ctx.arc(t.x, t.y, STONE_R * 0.55 * t.life + 2, 0, 6.284);
    ctx.fillStyle = TEAMS[t.team].color + Math.round(46 * t.life).toString(16).padStart(2, '0');
    ctx.fill();
  }
  for (const b of G.brush) {
    ctx.beginPath(); ctx.ellipse(b.x, b.y, 18, 8.5, 0, 0, 6.284);
    ctx.fillStyle = `rgba(255,255,255,${0.55 * b.life})`; ctx.fill();
    ctx.strokeStyle = `rgba(130,175,205,${0.4 * b.life})`; ctx.lineWidth = 1.5; ctx.stroke();
  }
}
function drawStone(s, ghost = false, scaleUp = 1) {
  const t = TEAMS[s.team], R = STONE_R * scaleUp;
  ctx.save(); if (ghost) ctx.globalAlpha = 0.94;
  const shX = 3 + (s.x - W / 2) / 260, shY = 7 + (s.y - CENTER_Y) / 90;
  ctx.beginPath(); ctx.ellipse(s.x + shX, s.y + shY, R, R * 0.8, 0, 0, 6.284);
  ctx.fillStyle = 'rgba(22,50,80,.34)'; ctx.fill();
  const body = ctx.createRadialGradient(s.x - R * 0.38, s.y - R * 0.42, R * 0.15, s.x, s.y, R * 1.08);
  body.addColorStop(0, '#b3c4d4'); body.addColorStop(0.5, '#71859a'); body.addColorStop(1, '#35485c');
  ctx.beginPath(); ctx.arc(s.x, s.y, R, 0, 6.284); ctx.fillStyle = body; ctx.fill();
  ctx.strokeStyle = 'rgba(18,32,48,.65)'; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.beginPath(); ctx.arc(s.x, s.y, R * 0.79, 0, 6.284);
  ctx.strokeStyle = 'rgba(235,245,252,.6)'; ctx.lineWidth = 3; ctx.stroke();
  const top = ctx.createRadialGradient(s.x - R * 0.2, s.y - R * 0.26, 2, s.x, s.y, R * 0.62);
  top.addColorStop(0, t.light); top.addColorStop(1, t.color);
  ctx.beginPath(); ctx.arc(s.x, s.y, R * 0.62, 0, 6.284); ctx.fillStyle = top; ctx.fill();
  ctx.strokeStyle = t.dark; ctx.lineWidth = 1.2; ctx.stroke();
  ctx.save(); ctx.translate(s.x, s.y); ctx.rotate(s.angle || 0);
  ctx.fillStyle = t.dark; rr(-R * 0.58, -R * 0.18, R * 1.16, R * 0.36, R * 0.18); ctx.fill();
  ctx.fillStyle = 'rgba(255,255,255,.4)'; rr(-R * 0.58, -R * 0.18, R * 1.16, R * 0.13, R * 0.06); ctx.fill();
  ctx.restore();
  ctx.beginPath(); ctx.ellipse(s.x - R * 0.34, s.y - R * 0.44, R * 0.26, R * 0.15, -0.6, 0, 6.284);
  ctx.fillStyle = 'rgba(255,255,255,.65)'; ctx.fill();
  ctx.restore();
}
function drawHighlights() {
  if (G.screen !== 'play' && G.screen !== 'endSummary') return;
  const pulse = 0.5 + 0.5 * Math.sin(G.time * 4.2);
  for (const s of scoringStones()) {
    ctx.beginPath(); ctx.arc(s.x, s.y, STONE_R + 6 + pulse * 3, 0, 6.284);
    ctx.strokeStyle = `rgba(255,190,40,${0.65 + pulse * 0.35})`; ctx.lineWidth = 3; ctx.stroke();
    text('+1', s.x, s.y - STONE_R - 16, 15, '#b97e08');
  }
  const inHouse = houseStones();
  const danger = inHouse.find(s => s.team === 1);
  if (danger && G.turn === 0 && G.phase !== 'sliding' &&
      (!inHouse[0] || inHouse[0].team === 1)) {
    ctx.beginPath(); ctx.arc(danger.x, danger.y, STONE_R + 11 + pulse * 4, 0, 6.284);
    ctx.strokeStyle = `rgba(226,59,59,${0.55 + pulse * 0.4})`; ctx.lineWidth = 2.5;
    ctx.setLineDash([7, 6]); ctx.stroke(); ctx.setLineDash([]);
    ctx.beginPath(); ctx.arc(danger.x + STONE_R + 8, danger.y - STONE_R - 8, 11, 0, 6.284);
    ctx.fillStyle = '#e23b3b'; ctx.fill();
    text('!', danger.x + STONE_R + 8, danger.y - STONE_R - 8, 16, '#fff');
  }
}
function drawParticles() {
  for (const p of G.particles) {
    ctx.beginPath(); ctx.arc(p.x, p.y, p.size, 0, 6.284);
    ctx.fillStyle = p.color + clamp(p.life, 0, 1).toFixed(2) + ')'; ctx.fill();
  }
  for (const c of G.confetti) {
    ctx.save(); ctx.translate(c.x, c.y); ctx.rotate(c.rot);
    ctx.fillStyle = c.color; ctx.fillRect(-5, -3, 10, 6); ctx.restore();
  }
}

function drawAim() {
  if (G.screen !== 'play' || G.turn !== 0 || (G.phase !== 'aim' && G.phase !== 'charge')) return;
  const charging = G.phase === 'charge';
  const wobble = charging ? Math.sin(G.time * 26) * G.power * 1.6 : 0;
  if (charging) {                       // expanding charge ring
    const r = STONE_R + 8 + (G.time * 90 % 34);
    ctx.beginPath(); ctx.arc(HACK.x, HACK.y, r, 0, 6.284);
    ctx.strokeStyle = `rgba(255,190,40,${0.75 * (1 - (r - STONE_R - 8) / 34)})`;
    ctx.lineWidth = 3; ctx.stroke();
  }
  drawStone({ x: HACK.x + wobble, y: HACK.y, team: 0, angle: G.spin * G.time * (charging ? 2.2 : 0.4) },
    true, 1 + (charging ? G.power * 0.07 : 0));
  const speed = speedFor(560 + G.power * 620);
  let x = HACK.x, y = HACK.y, vx = Math.cos(G.aimAngle) * speed, vy = Math.sin(G.aimAngle) * speed;
  for (let i = 0; i < 260; i++) {
    const sp = Math.hypot(vx, vy); if (sp < 4) break;
    const lat = CURL * G.spin * sp * (1 + 60 / (sp + 60));
    vx += -vy / sp * lat * 0.05; vy += vx / sp * lat * 0.05;
    const ns = Math.max(0, sp - FRICTION * 0.05), cur = Math.hypot(vx, vy) || 1;
    vx *= ns / cur; vy *= ns / cur; x += vx * 0.05; y += vy * 0.05;
    if (i % 4 === 0) {
      ctx.beginPath(); ctx.arc(x, y, 3.6, 0, 6.284);
      ctx.fillStyle = `rgba(18,66,116,${0.85 - i / 340})`; ctx.fill();
    }
    if (x > BACK) break;
  }
  ctx.beginPath(); ctx.arc(x, y, STONE_R, 0, 6.284);
  ctx.strokeStyle = 'rgba(226,59,59,.85)'; ctx.lineWidth = 2.5;
  ctx.setLineDash([6, 5]); ctx.stroke(); ctx.setLineDash([]);
  // strategy hint card
  const hint = strategyHint(); G.hint = hint;
  rr(128, 626, 470, 58, 14); ctx.fillStyle = 'rgba(8,24,42,.88)'; ctx.fill();
  ctx.strokeStyle = 'rgba(255,190,40,.55)'; ctx.lineWidth = 1.5; ctx.stroke();
  text('💡 ' + hint.title, 148, 645, 16, '#ffd76a', 'left');
  text(hint.text, 148, 668, 14.5, '#cfe4f4', 'left', 500);
  // power + spin
  const px = 640, py = 652;
  text('POWER', px, py, 15, '#bcd6ea', 'left');
  rr(px + 72, py - 11, 280, 22, 11); ctx.fillStyle = 'rgba(255,255,255,.14)'; ctx.fill();
  const grad = ctx.createLinearGradient(px + 72, 0, px + 352, 0);
  grad.addColorStop(0, '#57c785'); grad.addColorStop(0.65, '#f2c230'); grad.addColorStop(1, '#e23b3b');
  if (G.power > 0.01) { rr(px + 72, py - 11, 280 * G.power, 22, 11); ctx.fillStyle = grad; ctx.fill(); }
  for (const [f, label] of [[0.52, 'draw'], [0.78, 'hit']]) {
    ctx.fillStyle = 'rgba(255,255,255,.75)'; ctx.fillRect(px + 72 + 280 * f, py - 14, 2, 28);
    text(label, px + 72 + 280 * f, py + 24, 12, 'rgba(188,214,234,.8)');
  }
  text(G.spin > 0 ? 'CURL ⟳ (Q/E)' : 'CURL ⟲ (Q/E)', px + 386, py, 16, '#bcd6ea', 'left');
  if (G.tutorial < 3) drawTutorial();
}
function drawTutorial() {
  const steps = ['1 · Aim with the mouse — the dots show the curl',
    '2 · Hold mouse / Space to charge, release to deliver',
    '3 · Hold again while it slides to sweep it farther'];
  rr(128, 540, 470, 76, 14); ctx.fillStyle = 'rgba(10,34,58,.92)'; ctx.fill();
  ctx.strokeStyle = 'rgba(126,195,238,.6)'; ctx.lineWidth = 1.5; ctx.stroke();
  steps.forEach((s, i) => text(s, 148, 560 + i * 22, 15.5,
    i === G.tutorial ? '#ffd76a' : 'rgba(160,195,225,.55)', 'left', i === G.tutorial ? 700 : 500));
}
function drawHud() {
  rr(316, 10, 648, 80, 16); ctx.fillStyle = 'rgba(7,20,36,.88)'; ctx.fill();
  ctx.strokeStyle = 'rgba(140,190,230,.4)'; ctx.lineWidth = 1.5; ctx.stroke();
  text('YOU', 424, 30, 16, TEAMS[0].light);
  text(String(G.scores[0]), 424, 58, 30, '#fff');
  text('RIVALS', 856, 30, 16, TEAMS[1].light);
  text(String(G.scores[1]), 856, 58, 30, '#fff');
  text(`END ${Math.min(G.end, ENDS)} / ${ENDS}`, 640, 28, 17, '#dceef9');
  text(G.hammer === 0 ? '⚒ your hammer' : '⚒ rivals’ hammer', 640, 50, 14.5, '#9fc2de');
  for (let e = 0; e < ENDS; e++) {       // per-end history
    const sc = G.endScores[e], x = 556 + e * 56;
    rr(x - 24, 64, 48, 20, 6);
    ctx.fillStyle = sc ? 'rgba(126,195,238,.18)' : 'rgba(255,255,255,.06)'; ctx.fill();
    text(sc ? `${sc[0]}–${sc[1]}` : `E${e + 1}`, x, 74, 13, sc ? '#eaf4fc' : 'rgba(160,195,225,.6)');
  }
  for (let team = 0; team < 2; team++) {
    const x0 = team === 0 ? 142 : 1014, y = 52;
    text(TEAMS[team].name + ' STONES', x0 + 62, 26, 13, TEAMS[team].light);
    for (let i = 0; i < STONES_PER_END; i++) {
      ctx.beginPath(); ctx.arc(x0 + i * 25, y, 9.5, 0, 6.284);
      const g = ctx.createRadialGradient(x0 + i * 25 - 3, y - 3, 1, x0 + i * 25, y, 10);
      g.addColorStop(0, TEAMS[team].light); g.addColorStop(1, TEAMS[team].color);
      ctx.fillStyle = i < stonesLeft(team) ? g : 'rgba(255,255,255,.12)'; ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,.45)'; ctx.lineWidth = 1; ctx.stroke();
    }
  }
  text(`${DIFFS[G.difficulty].label} · Esc pause`, 1152, 80, 13, 'rgba(160,195,225,.75)', 'right', 500);
  if (G.messageT > 0 && G.message && G.screen === 'play') {
    ctx.save(); ctx.globalAlpha = Math.min(1, G.messageT);
    rr(350, 98, 580, 34, 17); ctx.fillStyle = 'rgba(8,24,42,.82)'; ctx.fill();
    text(G.message, W / 2, 116, 18, '#eaf4fc'); ctx.restore();
  }
  if (G.slowmo > 0) text('SLOW-MO', W / 2, 148, 17, 'rgba(255,215,106,.95)');
}
function button(x, y, w, h, label, action, opts = {}) {
  const hover = mouse.x >= x && mouse.x <= x + w && mouse.y >= y && mouse.y <= y + h;
  rr(x, y, w, h, h / 2);
  ctx.fillStyle = opts.selected ? '#f2c230' : opts.primary ? (hover ? '#ff5a4d' : '#e23b3b')
    : hover ? 'rgba(90,150,205,.85)' : 'rgba(46,88,130,.8)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,.5)'; ctx.lineWidth = 1.5; ctx.stroke();
  text(label, x + w / 2, y + h / 2 + 1, opts.size ?? 19,
    opts.selected ? '#3a2c04' : '#ffffff');
  buttons.push({ x, y, w, h, action });
}
function panel(title, lines, footer) {
  const t = clamp(G.panelT * 2.4, 0, 1), ease = 1 - Math.pow(1 - t, 3);
  ctx.fillStyle = `rgba(5,14,26,${0.58 * ease})`; ctx.fillRect(0, 0, W, H);
  ctx.save(); ctx.translate(0, (1 - ease) * 46); ctx.globalAlpha = ease;
  rr(280, 116, 720, 488, 28);
  const g = ctx.createLinearGradient(0, 116, 0, 604);
  g.addColorStop(0, 'rgba(16,42,70,.97)'); g.addColorStop(1, 'rgba(8,24,44,.97)');
  ctx.fillStyle = g; ctx.fill();
  ctx.strokeStyle = 'rgba(140,190,230,.5)'; ctx.lineWidth = 2; ctx.stroke();
  text(title, W / 2, 182, 52, '#f4f9fd');
  lines.forEach((l, i) => text(l, W / 2, 244 + i * 36, 20.5, '#c9e0f2', 'center', 500));
  if (footer) text(footer, W / 2, 566, 18, '#ffd76a');
  ctx.restore();
  return ease;
}
function draw() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#081423'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  const shX = G.shake ? gauss() * G.shake : 0, shY = G.shake ? gauss() * G.shake : 0;
  ctx.setTransform(scale, 0, 0, scale, offX + shX * scale, offY + shY * scale);
  buttons = [];
  drawSheet(); drawBrushTrail();
  const sorted = [...G.stones].filter(s => s.active).sort((a, b) => a.y - b.y);
  for (const s of sorted) drawStone(s);
  drawHighlights(); drawParticles();
  if (G.screen === 'play') { drawAim(); drawHud(); }
  if (G.screen === 'title') {
    drawHud();
    panel('GRANITE & ICE', [
      'A four-end curling duel against the Rivals.',
      'Aim with the mouse · Q/E sets the curl',
      'Hold to charge power, release to deliver —',
      'hold again while it slides to sweep it farther.',
      'Gold ring = counting · red ! = their shot stone.',
      'Closest stone to the button scores the end.',
    ], '');
    text('DIFFICULTY', W / 2, 492, 15, '#9fc2de');
    ['easy', 'normal', 'hard'].forEach((d, i) =>
      button(430 + i * 148, 512, 132, 42, DIFFS[d].label,
        () => { G.difficulty = d; uiClick(); }, { selected: G.difficulty === d, size: 16 }));
    button(520, 566, 240, 50, '▶  PLAY', startMatch, { primary: true, size: 22 });
  }
  if (G.screen === 'endSummary') {
    drawHud();
    panel(`END ${G.end} COMPLETE`, [
      G.lastEndText, '',
      `YOU  ${G.scores[0]}   —   ${G.scores[1]}  RIVALS`,
      ...G.endScores.map((s, i) => `End ${i + 1}:   ${s[0]} – ${s[1]}`),
      G.hammer === 0 ? 'You hold the hammer next end.' : 'Rivals hold the hammer next end.',
    ], '');
    button(505, 540, 270, 50, 'NEXT END  ▶', nextEnd, { primary: true, size: 20 });
  }
  if (G.screen === 'matchEnd') {
    drawHud();
    panel(G.winner === 0 ? '🏆 YOU WIN' : G.winner === 1 ? 'RIVALS WIN' : 'A DRAW', [
      `Final score   YOU ${G.scores[0]} — ${G.scores[1]} RIVALS`,
      `Difficulty: ${DIFFS[G.difficulty].label}`, '',
      ...G.endScores.map((s, i) => `End ${i + 1}:   ${s[0]} – ${s[1]}`),
    ], '');
    button(495, 540, 290, 50, '▶  PLAY AGAIN', startMatch, { primary: true, size: 20 });
    drawParticles();               // confetti over the panel
  }
  if (G.paused && G.screen === 'play') {
    ctx.fillStyle = 'rgba(5,14,26,.66)'; ctx.fillRect(0, 0, W, H);
    rr(440, 208, 400, 304, 26); ctx.fillStyle = 'rgba(12,34,58,.97)'; ctx.fill();
    ctx.strokeStyle = 'rgba(140,190,230,.5)'; ctx.lineWidth = 2; ctx.stroke();
    text('⏸ PAUSED', W / 2, 268, 40, '#f4f9fd');
    button(505, 312, 270, 48, 'RESUME', () => { G.paused = false; uiClick(); }, { primary: true });
    button(505, 376, 270, 48, 'RESTART MATCH', () => { G.paused = false; startMatch(); });
    text('Esc / P to resume · R to restart', W / 2, 468, 15, '#9fc2de', 'center', 500);
  }
}
function startMatch() { G.screen = 'play'; G.panelT = 0; newMatch(); }
function nextEnd() { G.end++; G.screen = 'play'; G.panelT = 0; startEnd(); }

// ---------- input & loop ----------
function toGame(e) {
  const r = canvas.getBoundingClientRect();
  mouse.x = ((e.clientX - r.left) * (canvas.width / r.width) - offX) / scale;
  mouse.y = ((e.clientY - r.top) * (canvas.height / r.height) - offY) / scale;
}
function hitButton() {
  const b = buttons.find(b => mouse.x >= b.x && mouse.x <= b.x + b.w &&
    mouse.y >= b.y && mouse.y <= b.y + b.h);
  if (b) { b.action(); return true; }
  return false;
}
canvas.addEventListener('pointermove', toGame);
canvas.addEventListener('pointerdown', e => {
  toGame(e); audio(); mouse.down = true;
  if (hitButton()) return;
  if (G.paused) return;
  if (G.screen !== 'play') return;
  if (G.slowmo > 0) { G.slowmo = 0; return; }        // click skips slow-mo
  if (G.phase === 'aim' && G.turn === 0) {
    G.phase = 'charge'; G.power = 0; G.chargeDir = 1;
    if (G.tutorial === 0) G.tutorial = 1;
  } else if (G.phase === 'sliding') {
    G.sweeping = true;
    if (G.tutorial === 2) { /* completes when the stone settles */ }
  }
});
function releaseDeliver() {
  if (G.screen === 'play' && !G.paused && G.phase === 'charge' && G.turn === 0) {
    deliver(0, G.aimAngle, speedFor(560 + G.power * 620), G.spin);
    if (G.tutorial === 1) G.tutorial = 2;
    say('Sweep! Hold mouse or Space to carry it');
  }
}
addEventListener('pointerup', () => { mouse.down = false; releaseDeliver(); G.sweeping = false; });
addEventListener('keydown', e => {
  audio();
  if (e.code === 'Escape' || e.code === 'KeyP') {
    if (G.screen === 'play') G.paused = !G.paused;
    return;
  }
  if (['Digit1', 'Digit2', 'Digit3'].includes(e.code) && G.screen === 'title')
    G.difficulty = ['easy', 'normal', 'hard'][Number(e.code.slice(-1)) - 1];
  if (e.code === 'Enter') {
    if (G.screen === 'title' || G.screen === 'matchEnd') { startMatch(); e.preventDefault(); return; }
    if (G.screen === 'endSummary') { nextEnd(); e.preventDefault(); return; }
  }
  if (G.paused) return;
  keys.add(e.code);
  if (e.code === 'KeyQ') G.spin = -1;
  if (e.code === 'KeyE') G.spin = 1;
  if (e.code === 'Space') {
    e.preventDefault();
    if (G.screen !== 'play') return;
    if (G.slowmo > 0) { G.slowmo = 0; return; }
    if (G.phase === 'aim' && G.turn === 0) {
      G.phase = 'charge'; G.power = 0; G.chargeDir = 1;
      if (G.tutorial === 0) G.tutorial = 1;
    } else if (G.phase === 'sliding') G.sweeping = true;
  }
  if (e.code === 'KeyR' && G.screen !== 'title') startMatch();
});
addEventListener('keyup', e => {
  keys.delete(e.code);
  if (e.code === 'Space') { releaseDeliver(); G.sweeping = false; }
});

function update(dt) {
  G.time += dt; G.panelT += dt;
  if (G.messageT > 0) G.messageT -= dt;
  if (G.shake > 0) G.shake = Math.max(0, G.shake - dt * 22);
  stepParticles(dt);
  if (G.screen !== 'play' || G.paused) return;
  if (G.phase === 'aim' || G.phase === 'charge') {
    const target = Math.atan2(mouse.y - HACK.y, Math.max(60, mouse.x - HACK.x));
    G.aimAngle = clamp(target, -0.30, 0.30);
    if (keys.has('ArrowUp')) G.aimAngle -= dt * 0.12;
    if (keys.has('ArrowDown')) G.aimAngle += dt * 0.12;
    G.aimAngle = clamp(G.aimAngle, -0.30, 0.30);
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
    const ts = G.slowmo > 0 ? 0.32 : 1;
    if (G.slowmo > 0) G.slowmo -= dt;
    stepPhysics(dt * ts);
    const s = G.stones[G.stones.length - 1];
    const speed = s && s.active ? Math.hypot(s.vx, s.vy) : 0;
    if (slideGain) slideGain.gain.value += ((speed > 8 ? Math.min(0.20, speed / 1600) : 0) - slideGain.gain.value) * 0.12;
    if (sweepGain) sweepGain.gain.value += ((G.sweeping && speed > 30 ? 0.10 : 0) - sweepGain.gain.value) * 0.2;
    if (!moving()) {
      G.settleTimer += dt;
      if (G.settleTimer > 0.55) { G.sweeping = false; G.slowmo = 0; nextTurn(); }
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
  G.difficulty = 'normal'; G.tutorial = 3; G.panelT = 10; G.time = 2.4;
  const put = (x, y, team, angle) => G.stones.push(
    { x, y, vx: 0, vy: 0, spin: 1, team, active: true, angle, delivered: false });
  if (name === 'start') {
    G.screen = 'title'; G.end = 1; G.scores = [0, 0]; G.endScores = []; G.hammer = 1;
    put(HOUSE.x - 28, HOUSE.y - 34, 0, 0.6); put(HOUSE.x + 44, HOUSE.y + 30, 1, 2.4);
    put(HOUSE.x - 96, HOUSE.y + 62, 1, 1.2); put(HOUSE.x - 190, HOUSE.y - 40, 0, 2.9);
    G.thrown = [0, 0];
  } else if (name === 'play') {
    put(HOUSE.x - 22, HOUSE.y - 26, 1, 0.7); put(HOUSE.x + 52, HOUSE.y + 44, 0, 2.2);
    put(HOUSE.x - 88, HOUSE.y + 58, 1, 1.1); put(HOUSE.x - 132, HOUSE.y - 72, 0, 2.8);
    put(HOUSE.x - 215, HOUSE.y + 18, 1, 0.3); put(716, 292, 0, 1.9);
    G.thrown = [3, 3]; G.turn = 0; G.phase = 'aim'; G.power = 0.42; G.aimAngle = -0.035; G.spin = 1;
    for (let i = 0; i < 46; i++) {
      const t = i / 46;
      G.brush.push({ x: 560 + t * 150 + Math.sin(t * 9) * 7, y: 322 - t * 26 + gauss() * 8, life: 0.25 + t * 0.75 });
      G.trail.push({ x: 520 + t * 196, y: 330 - t * 38, team: 0, life: 0.2 + t * 0.8 });
    }
    for (let i = 0; i < 26; i++) G.particles.push({
      x: 690 + gauss() * 26, y: 296 + gauss() * 20, vx: 0, vy: 0,
      life: 0.5 + rng() * 0.5, decay: 1, color: 'rgba(235,248,255,', size: 1.8 + rng() * 2.2 });
    G.message = 'Your stone — aim, hold to charge, release'; G.messageT = 3;
  } else if (name === 'end') {
    G.screen = 'matchEnd'; G.end = 4; G.scores = [6, 4]; G.winner = 0;
    G.endScores = [[2, 0], [1, 2], [0, 2], [3, 0]];
    put(HOUSE.x - 18, HOUSE.y - 20, 0, 0.7); put(HOUSE.x + 38, HOUSE.y + 30, 0, 2.0);
    put(HOUSE.x - 70, HOUSE.y + 52, 0, 1.3); put(HOUSE.x + 96, HOUSE.y - 58, 1, 2.6);
    put(HOUSE.x - 150, HOUSE.y - 84, 1, 0.4);
    G.thrown = [6, 6];
    for (let i = 0; i < 110; i++) G.confetti.push({
      x: rng() * W, y: rng() * H * 0.8, vx: 0, vy: 0,
      rot: rng() * 6.28, vr: 0, color: ['#e23b3b', '#f2c230', '#57c785', '#7ec3ee'][i % 4] });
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
