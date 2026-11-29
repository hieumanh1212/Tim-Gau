import { buildScene, targetFractions, hitTest, findTargetNear, LEVELS } from './scene.js';
import { TARGET_SPECS } from './characters.js';
import { drawScene, createSceneCache, drawRing, drawCross, drawHint, drawPortrait, markerOf, drawBubble, drawConfetti } from './render.js';
import { randomOf, missLine, EMPTY_LINES, FOUND_LINES, OPP_FOUND_LINES, START_LINES, WIN_TITLES, PARTY, roundSummary, gameOverSummary, SECRET_FOUND_LINES } from './quips.js';
import { targetsArt, scoreArt, withFooter } from './results.js';
import { Viewport } from './view.js';
import { Net } from './net.js';
import { randomSeed } from './rng.js';
import { createSpriteStore } from './sprites.js';
import { THEMES } from './themes/index.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const NAMES = { bubu: 'Bubu', dudu: 'Dudu', secret: 'ảnh síc-rịt' };
const SECRET_SOLO_RATE = 0.25; // chơi một mình: ~1/4 số ván là lượt "Tìm síc-rịt"
const SECRET_INTRO_MS = 2800;
const COLORS = { me: '#16a34a', opp: '#f97316' };
const HINT_PENALTY = 10000;
const MISS_LOCK = 800;
const TOUCH_SLOP = 14; // px màn hình: chạm lệch trong khoảng này quanh Bubu/Dudu vẫn tính là trúng
import { IS_TOUCH } from './perf.js';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const state = {
  mode: 'solo',
  level: 'easy',
  theme: 'random',
  screen: 'menu',
  scene: null,
  cache: null,
  found: { bubu: null, dudu: null },
  pending: new Set(),
  effects: [],
  hint: null,
  startTime: 0,
  endTime: 0,
  penalty: 0,
  lockUntil: 0,
  net: null,
  room: '',
  myId: null,
  hostId: null,
  players: [],
  round: 0,
  totalRounds: 0,
  sceneReady: Promise.resolve(false),
  store: null, // kho ảnh tải "khi cần"
};

const view = new Viewport($('#board'), drawBoard, onTap);
let timerId = null;
let toastTimer = null;

// Kho ảnh: chỉ đọc danh sách ảnh lúc mở game; ảnh được tải "khi cần" (mỗi ván 1 Bubu + 1 Dudu (+1 síc-rịt)).
const storeReady = createSpriteStore('assets').then((store) => {
  state.store = store;
  drawMenuPortraits();
  return store;
});

// ---------- Tiện ích ----------
function load(key, fallback) {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* bỏ qua khi trình duyệt chặn storage */
  }
}

function fmtTime(ms) {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function genCode() {
  return Array.from({ length: 5 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
}

function serverUrl() {
  const cfg = window.TIM_GAU_CONFIG?.serverUrl;
  if (cfg) return cfg.replace(/\/$/, '');
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  return local ? 'ws://localhost:8787' : '';
}

function playerName() {
  const name = $('#name').value.trim() || 'Gấu con';
  save('tg-name', name);
  return name;
}

// Danh sách cần tìm của ván: Bubu, Dudu (+ ảnh síc-rịt ở lượt đặc biệt).
const roundTargets = () => state.scene?.targets || ['bubu', 'dudu'];
const allFound = () => roundTargets().every((t) => state.found[t]);
// Có ảnh síc-rịt không (theo danh sách, không cần chờ tải xong).
const hasSecrets = () => (state.store?.count('secret') || 0) > 0;
const findTarget = (t) => state.scene.chars.find((c) => c.target === t);
const isHost = () => state.hostId === state.myId;

// ---------- Giao diện chung ----------
function showScreen(id) {
  $$('.screen').forEach((el) => el.classList.toggle('active', el.id === id));
  state.screen = id;
  if (id === 'game') view.resize();
}

function toast(text, ms = 1600) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

// action.keep = true => bấm nút không đóng bảng (VD "Ván tiếp theo": chờ người kia cùng bấm).
function makeAction(action) {
  const btn = document.createElement('button');
  btn.textContent = action.label;
  if (action.primary) btn.className = 'primary';
  btn.addEventListener('click', () => {
    if (!action.keep) hideModal();
    action.fn?.(btn);
  });
  return btn;
}

// art: phần hình minh hoạ (ảnh Bubu/Dudu, bảng điểm...) hiện giữa tiêu đề và lời nhắn.
function showModal(title, text, actions, art = null) {
  $('#modal-title').textContent = title;
  $('#modal-art').replaceChildren(...(art ? [art] : []));
  $('#modal-text').textContent = text;
  $('#modal-actions').replaceChildren(...actions.map(makeAction));
  $('#modal-actions').hidden = actions.length === 0;
  $('#modal').classList.remove('hidden');
}

let modalTimer = null; // đồng hồ đếm ngược trên thẻ kết quả

function hideModal() {
  clearInterval(modalTimer);
  modalTimer = null;
  $('#modal').classList.add('hidden');
}

function setLevel(level) {
  state.level = level;
  $$('.lv').forEach((b) => b.classList.toggle('active', b.dataset.level === level));
  save('tg-level', level);
}

function setTheme(theme) {
  state.theme = theme;
  $$('.th').forEach((b) => b.classList.toggle('active', b.dataset.theme === theme));
  save('tg-theme', theme);
}

const themeLabel = () => {
  const t = THEMES[state.scene?.theme];
  return t ? `${t.icon} ${t.name}` : '';
};

// ---------- HUD ----------
function startTimer() {
  stopTimer();
  timerId = setInterval(updateTime, 250);
  updateTime();
}

function stopTimer() {
  clearInterval(timerId);
  timerId = null;
}

function elapsed() {
  const end = state.endTime || Date.now();
  return end - state.startTime + state.penalty;
}

function updateTime() {
  $('#hud-time').textContent = fmtTime(elapsed());
}

function updateHud() {
  const online = state.mode === 'online';
  const info = online ? `Ván ${state.round}/${state.totalRounds}` : `Mức ${LEVELS[state.level].label}`;
  $('#hud-round').textContent = `${info} · ${themeLabel()}`;
  $('#btn-hint').hidden = online;
  renderScores();
}

function scoreChip(p) {
  const el = document.createElement('span');
  el.className = `chip ${p.id === state.myId ? 'me' : 'opp'}`;
  el.textContent = `${p.away ? '💤 ' : ''}${p.name}: ${p.score}`;
  return el;
}

function renderScores() {
  const box = $('#hud-scores');
  const chips = state.mode === 'online' ? state.players.map(scoreChip) : [];
  box.replaceChildren(...chips);
}

// Menu: tải 1 ảnh ngẫu nhiên của Bubu và Dudu để làm thẻ giới thiệu.
async function drawMenuPortraits() {
  for (const cv of $$('.refs canvas.portrait')) {
    const target = cv.dataset.target;
    const sprite = await state.store.resolve(target, Math.random());
    if (sprite) drawPortrait(cv, { ...TARGET_SPECS[target], sprite });
  }
}

// Tải đúng ảnh Bubu/Dudu (+ síc-rịt) mà ván có seed này sẽ dùng.
async function loadRoundSprites(seed, secret) {
  const store = await storeReady;
  const fr = targetFractions(seed, secret);
  const [bubu, dudu, photo] = await Promise.all([
    store.resolve('bubu', fr.bubu),
    store.resolve('dudu', fr.dudu),
    secret ? store.resolve('secret', fr.secret) : null,
  ]);
  return { bubu, dudu, secret: photo };
}

// Thẻ trên HUD hiển thị đúng ảnh Bubu/Dudu của ván hiện tại.
// Thẻ ảnh síc-rịt chỉ hiện ở lượt đặc biệt.
function drawRoundPortraits() {
  $$('.tcard').forEach((card) => {
    const target = findTarget(card.dataset.target);
    card.hidden = !target;
    if (target) drawPortrait(card.querySelector('canvas'), target);
  });
}

function updateTargetCards() {
  $$('.tcard').forEach((el) => {
    const who = state.found[el.dataset.target];
    el.classList.toggle('found-me', who === 'me');
    el.classList.toggle('found-opp', who === 'opp');
  });
}

// Màn mở đầu lượt "Tìm síc-rịt": nền tím đêm, sao xoay, tiêu đề vàng nảy lên, tấm ảnh bí mật xoay vào.
function playSecretIntro() {
  const el = $('#secret-intro');
  drawPortrait($('#si-photo'), findTarget('secret'));
  el.hidden = false;
  el.classList.remove('play');
  void el.offsetWidth; // khởi động lại hiệu ứng CSS
  el.classList.add('play');
  navigator.vibrate?.([60, 40, 60, 40, 140]);
  return new Promise((resolve) => {
    setTimeout(() => {
      el.hidden = true;
      resolve();
    }, SECRET_INTRO_MS);
  });
}

// ---------- Vẽ bảng chơi ----------
// Zoom xa: dán ảnh đệm. Zoom gần (ảnh đệm bị mờ): vẽ nét, chỉ những con trong màn hình.
function drawSceneLayer(ctx, v) {
  const { scene, cache } = state;
  const sharpEnough = cache?.ok && v.scale * v.dpr <= cache.scale * 1.25; // ảnh đệm hỏng => vẽ trực tiếp
  if (sharpEnough) ctx.drawImage(cache.canvas, 0, 0, scene.width, scene.height);
  else drawScene(ctx, scene, v.visibleRect());
}

function drawBoard(ctx, v) {
  if (!state.scene) return;
  drawSceneLayer(ctx, v);
  const hinting = drawHintLayer(ctx);
  drawFound(ctx);
  const animating = drawEffects(ctx);
  if (hinting || animating) view.requestDraw();
}

function drawHintLayer(ctx) {
  if (!state.hint) return false;
  if (Date.now() > state.hint.until) {
    state.hint = null;
    return false;
  }
  drawHint(ctx, state.hint);
  return true;
}

function drawFound(ctx) {
  for (const [target, who] of Object.entries(state.found)) {
    if (!who) continue;
    const m = markerOf(findTarget(target));
    drawRing(ctx, m.x, m.y, ringRadius(m.r), COLORS[who]);
  }
}

// Vòng đánh dấu luôn to tối thiểu ~18px trên màn hình, kể cả khi xem toàn cảnh 3000 con.
const ringRadius = (r) => Math.max(r, 18 / view.scale);

function drawEffects(ctx) {
  const now = Date.now();
  state.effects = state.effects.filter((e) => now - e.t0 < e.dur);
  for (const e of state.effects) drawEffect(ctx, e, (now - e.t0) / e.dur);
  return state.effects.length > 0;
}

const EFFECT_DRAW = {
  miss: (ctx, e, k) => drawCross(ctx, e.x, e.y, e.size, 1 - k),
  ring: (ctx, e, k) => drawRing(ctx, e.x, e.y, e.r * (1 + k * 1.5), e.color, 1 - k),
  bubble: (ctx, e, k) => drawBubble(ctx, e.x, e.y, e.text, view.scale, k),
  confetti: (ctx, e, k) => drawConfetti(ctx, e, (k * e.dur) / 1000, view.scale, 1 - k),
};

function drawEffect(ctx, e, k) {
  EFFECT_DRAW[e.type]?.(ctx, e, k);
}

// Bong bóng thoại phía trên đầu nhân vật.
function bubbleEffect(c, text, now) {
  return { type: 'bubble', x: c.x, y: c.y - c.s * 0.62, text, t0: now, dur: 1600 };
}

function confettiEffect(x, y, now) {
  const parts = Array.from({ length: 28 }, () => ({
    vx: (Math.random() - 0.5) * 460,
    vy: -160 - Math.random() * 340,
    color: randomOf(PARTY),
    rot: Math.random() * 6,
    spin: (Math.random() - 0.5) * 12,
  }));
  return { type: 'confetti', x, y, parts, t0: now, dur: 1300 };
}

// ---------- Xử lý chạm ----------
function onTap(wx, wy) {
  const blocked = !state.scene || allFound() || Date.now() < state.lockUntil;
  if (blocked) return;
  const { hit, target } = pickTapTarget(wx, wy);
  if (!target) {
    onMiss(wx, wy, hit);
    return;
  }
  if (state.found[target.target]) onAlreadyFound(target);
  else onCorrect(target.target);
}

// Chạm trúng Bubu/Dudu, hoặc chạm lệch tối đa ~TOUCH_SLOP px quanh một Bubu/Dudu chưa bị tìm thấy.
function pickTapTarget(wx, wy) {
  const hit = hitTest(state.scene, wx, wy);
  if (hit?.target) return { hit, target: hit };
  const near = findTargetNear(state.scene, wx, wy, TOUCH_SLOP / view.scale);
  const usable = near && !state.found[near.target];
  return { hit, target: usable ? near : null };
}

// Bấm vào Bubu/Dudu đã bị tìm thấy: không tính điểm, chỉ báo cho người chơi biết.
function onAlreadyFound(c) {
  const byOpp = state.found[c.target] === 'opp';
  const text = byOpp ? 'Bạn kia tìm ra tớ trước rồi! 😝' : 'Cậu tìm ra tớ rồi mà~';
  state.effects.push(bubbleEffect(c, text, Date.now()));
  view.requestDraw();
}

// Bấm nhầm: bạn thú bị bấm sẽ "cãi" bằng bong bóng thoại; bấm vào chỗ trống thì hiện thông báo.
function onMiss(x, y, hit) {
  const now = Date.now();
  state.lockUntil = now + MISS_LOCK;
  state.effects.push({ type: 'miss', x, y, size: 14 / view.scale, t0: now, dur: MISS_LOCK });
  if (hit) state.effects.push(bubbleEffect(hit, missLine(hit), now));
  else toast(randomOf(EMPTY_LINES), 1000);
  navigator.vibrate?.(80);
  view.requestDraw();
}

function onCorrect(target) {
  if (state.mode === 'online') {
    claimOnline(target);
    return;
  }
  markFound(target, 'me');
  toast(`Tìm thấy ${NAMES[target]}! 🎉`);
  if (allFound()) finishSolo();
}

function foundLine(target, who) {
  if (target === 'secret') return randomOf(SECRET_FOUND_LINES);
  return who === 'me' ? randomOf(FOUND_LINES) : randomOf(OPP_FOUND_LINES);
}

function markFound(target, who) {
  const line = foundLine(target, who);
  state.found[target] = who;
  const c = findTarget(target);
  const m = markerOf(c);
  const now = Date.now();
  state.effects.push(
    { type: 'ring', x: m.x, y: m.y, r: ringRadius(m.r), color: COLORS[who], t0: now, dur: 700 },
    confettiEffect(m.x, m.y, now),
    bubbleEffect(c, line, now),
  );
  if (who === 'me') navigator.vibrate?.([30, 40, 30]);
  updateTargetCards();
  view.requestDraw();
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
let sceneToken = 0; // tăng mỗi khi dựng màn mới / thoát => huỷ lượt dựng màn cũ còn dang dở

// Giải phóng ngay ảnh đệm cũ (Android hay xoá trắng canvas khi bộ nhớ đồ hoạ bị chiếm dồn).
function releaseCache() {
  if (!state.cache) return;
  state.cache.canvas.width = 0;
  state.cache.canvas.height = 0;
  state.cache = null;
}

// ---------- Chơi một mình ----------
// Trả về false nếu người chơi đã thoát trong lúc đang chuẩn bị bản đồ.
// secret = true => lượt "Tìm síc-rịt" (có màn mở đầu đặc biệt; đồng hồ chạy sau khi màn mở đầu xong).
async function startScene(seed, level, theme, shape, secret = false) {
  const token = ++sceneToken;
  toast('🐻 Đang chuẩn bị bản đồ…', 4000);
  const picked = await loadRoundSprites(seed, secret); // chỉ tải 2-3 ảnh của ván này
  await document.fonts?.ready; // để chữ trên biển hiệu vẽ đúng font
  await nextFrame(); // cho thông báo kịp hiện ra trước khi vẽ bản đồ (máy yếu mất 1-2 giây)
  if (token !== sceneToken || state.screen !== 'game') return false;
  releaseCache();
  state.scene = buildScene(seed, level, picked, theme, shape, secret);
  state.cache = createSceneCache(state.scene, () => view.requestDraw());
  drawRoundPortraits();
  state.found = Object.fromEntries(state.scene.targets.map((t) => [t, null]));
  state.pending.clear();
  state.effects = [];
  state.hint = null;
  state.lockUntil = 0;
  state.penalty = 0;
  state.endTime = 0;
  view.setWorld(state.scene.width, state.scene.height);
  updateTargetCards();
  updateHud();
  if (state.scene.secret) await playSecretIntro();
  if (token !== sceneToken) return false;
  state.startTime = Date.now();
  startTimer();
  return true;
}

async function startSolo() {
  state.mode = 'solo';
  showScreen('game');
  const secret = hasSecrets() && Math.random() < SECRET_SOLO_RATE;
  if (!(await startScene(randomSeed(), state.level, state.theme, deviceShape(), secret))) return;
  toast(`${themeLabel()} – ${randomOf(START_LINES)}`, 2200);
  maybeShowTouchTip();
}

// Chơi một mình: bản đồ theo hướng cầm máy. Chơi online luôn dùng bản đồ dọc để 2 máy giống nhau.
const deviceShape = () => (window.innerHeight >= window.innerWidth ? 'portrait' : 'landscape');

function maybeShowTouchTip() {
  if (!IS_TOUCH || load('tg-touch-tip', '')) return;
  save('tg-touch-tip', '1');
  setTimeout(() => toast('👆 Chụm 2 ngón để phóng to, kéo để di chuyển', 3500), 2400);
}

function finishSolo() {
  state.endTime = Date.now();
  stopTimer();
  updateTime();
  const ms = elapsed();
  const key = `tg-best-${state.level}${state.scene.secret ? '-secret' : ''}`; // lượt síc-rịt có kỷ lục riêng
  const best = Number(load(key, 0));
  const isBest = !best || ms < best;
  if (isBest) save(key, String(ms));
  const record = isBest ? 'Kỷ lục mới! 🏆' : `Kỷ lục: ${fmtTime(best)}`;
  const actions = [
    { label: 'Chơi lại', primary: true, fn: startSolo },
    { label: 'Về menu', fn: goMenu },
  ];
  const art = targetsArt(roundSpecs(), state.found, null, roundTargets());
  setTimeout(() => showModal(randomOf(WIN_TITLES), `Thời gian: ${fmtTime(ms)}\n${record}`, actions, art), 1200);
}

const roundSpecs = () => Object.fromEntries(roundTargets().map((t) => [t, findTarget(t)]));

function useHint() {
  if (state.mode !== 'solo' || !state.scene || allFound()) return;
  const c = findTarget(roundTargets().find((t) => !state.found[t]));
  const r = Math.min(state.scene.width, state.scene.height) * 0.15;
  const angle = Math.random() * Math.PI * 2;
  const dist = Math.random() * r * 0.6;
  state.hint = { x: c.x + Math.cos(angle) * dist, y: c.y + Math.sin(angle) * dist, r, until: Date.now() + 3500 };
  state.penalty += HINT_PENALTY;
  updateTime();
  toast('Gợi ý: +10 giây ⏱️');
  view.requestDraw();
}

function goMenu() {
  sceneToken++; // huỷ lượt dựng bản đồ đang dang dở (nếu có)
  stopTimer();
  hideModal();
  state.mode = 'solo';
  showScreen('menu');
}

function quitGame() {
  if (state.mode === 'online') leaveRoom();
  else goMenu();
}

// ---------- Chơi online ----------
const NET_HANDLERS = {
  welcome: (m) => {
    state.myId = m.you;
  },
  room: onRoom,
  round: onRound,
  claimed: onClaimed,
  roundEnd: onRoundEnd,
  gameOver: onGameOver,
  aborted: onAborted,
  error: onServerError,
  ready: onReady,
  peerAway: () => toast('💤 Đối thủ mất kết nối, chờ bạn ấy quay lại nhé…', 3000),
  peerBack: () => toast('🎉 Đối thủ đã quay lại!'),
};

// Mã riêng của tab này: kết nối lại (sau khi rớt mạng / chuyển app) => server nhận ra và giữ nguyên chỗ, điểm.
const CLIENT_ID = Array.from({ length: 16 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
const RECONNECT_TRIES = 4;

// Mở kết nối tới phòng `code`. Trả về true nếu thành công.
async function openSocket(code) {
  const net = new Net(`${serverUrl()}/room/${code}?cid=${CLIENT_ID}`);
  net.onMessage = (m) => NET_HANDLERS[m.t]?.(m);
  net.onClose = onNetClose;
  state.net = net;
  try {
    await net.connect();
  } catch {
    state.net = null;
    return false;
  }
  net.send({ t: 'hello', name: playerName() });
  return true;
}

async function connectRoom(code) {
  if (!serverUrl()) {
    showModal('Chưa cấu hình máy chủ', 'Hãy điền serverUrl trong file config.js (xem README).', [{ label: 'OK' }]);
    return;
  }
  state.net?.close();
  Object.assign(state, { room: code, mode: 'online', players: [], myId: null, hostId: null });
  if (!(await openSocket(code))) {
    Object.assign(state, { mode: 'solo', room: '' });
    showModal('Không kết nối được', 'Không kết nối được máy chủ socket. Thử lại sau nhé.', [{ label: 'OK' }]);
    return;
  }
  history.replaceState(null, '', `?room=${code}`);
  renderLobby();
  showScreen('lobby');
}

// Rớt kết nối (thường do chuyển app / tắt màn hình): tự kết nối lại vài lần.
// Server giữ chỗ 20 giây => kịp quay lại thì tiếp tục đúng ván, giữ nguyên điểm.
async function reconnect(code) {
  for (let attempt = 1; attempt <= RECONNECT_TRIES; attempt++) {
    toast('📶 Mất kết nối, đang kết nối lại…', 3000);
    await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    if (state.room !== code) return; // người chơi đã tự thoát phòng
    if (await openSocket(code)) {
      toast('✅ Đã kết nối lại!');
      return;
    }
  }
  stopTimer();
  showModal('Mất kết nối', 'Không kết nối lại được máy chủ. Kiểm tra mạng rồi vào phòng lại nhé.', [
    { label: 'Về menu', fn: leaveRoom },
  ]);
}

function joinRoom() {
  const code = $('#room-code').value.trim().toUpperCase();
  if (!/^[A-Z0-9]{4,8}$/.test(code)) {
    toast('Mã phòng gồm 4–8 chữ/số');
    return;
  }
  connectRoom(code);
}

function leaveRoom() {
  state.room = ''; // đặt trước khi đóng socket để không tự kết nối lại
  state.net?.close();
  state.net = null;
  history.replaceState(null, '', location.pathname);
  goMenu();
}

function onNetClose() {
  state.net = null;
  if (state.room) reconnect(state.room);
}

function onServerError(m) {
  if (!m.fatal) {
    toast(m.msg, 2500);
    return;
  }
  state.room = ''; // phòng đầy => không tự kết nối lại
  state.net?.close();
  state.net = null;
  showModal('Không vào được phòng', m.msg, [{ label: 'OK', fn: leaveRoom }]);
}

function lobbyStatus() {
  if (state.players.length < 2) return 'Đang chờ người chơi thứ 2… Gửi link mời cho bạn nhé!';
  return isHost() ? 'Đủ người rồi! Chọn mức độ rồi bấm Bắt đầu.' : 'Chờ chủ phòng bắt đầu…';
}

function lobbyItem(p) {
  const li = document.createElement('li');
  const host = p.id === state.hostId ? ' 👑' : '';
  const me = p.id === state.myId ? ' (bạn)' : '';
  li.textContent = `${p.name}${host}${me}`;
  return li;
}

function renderLobby() {
  $('#lobby-code').textContent = state.room;
  $('#lobby-players').replaceChildren(...state.players.map(lobbyItem));
  $('#lobby-status').textContent = lobbyStatus();
  $('#btn-start').hidden = !isHost();
  $('#btn-start').disabled = state.players.length < 2;
  $('#lobby-levels').hidden = !isHost();
}

// Điện thoại: mở menu chia sẻ (Zalo, Messenger...). Máy tính: sao chép link.
async function shareInvite() {
  const link = `${location.origin}${location.pathname}?room=${state.room}`;
  if (!navigator.share) {
    await copyInvite(link);
    return;
  }
  try {
    await navigator.share({ title: 'Tìm Bubu & Dudu', text: `Vào phòng ${state.room} tìm gấu với tớ nhé! 🐻`, url: link });
  } catch (err) {
    if (err?.name !== 'AbortError') await copyInvite(link);
  }
}

async function copyInvite(link) {
  try {
    await navigator.clipboard.writeText(link);
    toast('Đã sao chép link mời!');
  } catch {
    window.prompt('Sao chép link này gửi cho bạn:', link);
  }
}

// secret: báo server máy chủ phòng có ảnh síc-rịt (không có thì server không tạo lượt síc-rịt).
function startOnline() {
  state.net?.send({ t: 'start', level: state.level, theme: state.theme, secret: hasSecrets() });
}

function claimOnline(target) {
  if (state.pending.has(target)) return;
  state.pending.add(target);
  state.net?.send({ t: 'claim', round: state.round, target });
}

function onRoom(m) {
  state.players = m.players;
  state.hostId = m.host;
  renderLobby();
  renderScores();
}

async function onRound(m) {
  Object.assign(state, { mode: 'online', round: m.round, totalRounds: m.total, level: m.level });
  hideModal();
  showScreen('game');
  // Khi vào lại giữa ván, server gửi ngay các con đã bị tìm thấy => onClaimed phải chờ bản đồ dựng xong.
  state.sceneReady = startScene(m.seed, m.level, m.theme, 'portrait', Boolean(m.secret));
  if (!(await state.sceneReady)) return;
  toast(`Ván ${m.round}/${m.total} · ${themeLabel()}`);
  maybeShowTouchTip();
}

function nameOf(id) {
  return state.players.find((p) => p.id === id)?.name ?? 'Đối thủ';
}

const oppName = () => state.players.find((p) => p.id !== state.myId)?.name ?? 'Đối thủ';

async function onClaimed(m) {
  if (m.round !== state.round) return;
  if (!(await state.sceneReady)) return; // chờ bản đồ của ván này dựng xong (quan trọng khi vào lại giữa ván)
  state.pending.delete(m.target);
  state.players = m.players;
  renderScores();
  const mine = m.by === state.myId;
  const pts = m.points || 1;
  markFound(m.target, mine ? 'me' : 'opp');
  toast(mine ? `Bạn tìm thấy ${NAMES[m.target]}! +${pts}` : `${nameOf(m.by)} tìm thấy ${NAMES[m.target]} trước! (+${pts})`);
}

// Hết ván (mọi đích đã có chủ): hiện thẻ kết quả kèm đếm ngược tới ván sau + nút "Ván tiếp theo".
// Ván cuối thì bỏ qua, vì bảng tổng kết cả trận sẽ hiện ngay sau đó.
function onRoundEnd(m) {
  state.endTime = Date.now();
  stopTimer();
  if (m.round >= m.total) return;
  const nextAt = Date.now() + (m.nextIn || 10000);
  const { title, text } = roundSummary(state.found, oppName());
  const names = { me: 'Bạn', opp: oppName() };
  const { box, footer } = withFooter(targetsArt(roundSpecs(), state.found, names, roundTargets()), '');
  const actions = [{ label: 'Ván tiếp theo ▶', primary: true, keep: true, fn: pressNext }];
  setTimeout(() => {
    if (state.round !== m.round) return;
    showModal(title, text, actions, box);
    startCountdown(footer, nextAt);
  }, 900);
}

function startCountdown(footer, nextAt) {
  const tick = () => {
    const s = Math.max(0, Math.ceil((nextAt - Date.now()) / 1000));
    footer.textContent = `Ván sau tự bắt đầu sau ${s} giây`;
  };
  tick();
  clearInterval(modalTimer);
  modalTimer = setInterval(tick, 250);
}

function pressNext(btn) {
  state.net?.send({ t: 'next' });
  btn.disabled = true;
  btn.textContent = 'Đã sẵn sàng ✓ Chờ bạn kia…';
}

// Có người bấm "Ván tiếp theo": nếu là đối thủ thì nhắc mình bấm theo.
function onReady(m) {
  const oppReady = m.ids.some((id) => id !== state.myId);
  if (oppReady && !m.ids.includes(state.myId)) toast(`${oppName()} đã sẵn sàng! Bấm "Ván tiếp theo" nhé ▶`, 2500);
}

function onGameOver(m) {
  state.players = m.players;
  renderScores();
  const ranked = [...m.players].sort((x, y) => y.score - x.score);
  const { title, text } = gameOverSummary(ranked, state.myId, oppName());
  const actions = [
    { label: 'Về phòng chờ', fn: () => showScreen('lobby') },
    { label: 'Thoát phòng', fn: leaveRoom },
  ];
  if (isHost()) actions.unshift({ label: 'Chơi lại', primary: true, fn: startOnline });
  setTimeout(() => showModal(title, text, actions, scoreArt(ranked, state.myId)), 900);
}

function onAborted() {
  stopTimer();
  showModal('Đối thủ đã rời phòng', 'Ván đấu bị huỷ. Chờ người khác vào phòng nhé.', [
    { label: 'Về phòng chờ', fn: () => showScreen('lobby') },
  ]);
}

// ---------- Khởi động ----------
function bindUi() {
  const on = (sel, fn) => $(sel).addEventListener('click', fn);
  $$('.lv').forEach((b) => b.addEventListener('click', () => setLevel(b.dataset.level)));
  $$('.th').forEach((b) => b.addEventListener('click', () => setTheme(b.dataset.theme)));
  on('#btn-solo', startSolo);
  on('#btn-create', () => connectRoom(genCode()));
  on('#btn-join', joinRoom);
  on('#btn-copy', shareInvite);
  on('#btn-start', startOnline);
  on('#btn-leave', leaveRoom);
  on('#btn-quit', quitGame);
  on('#btn-hint', useHint);
  on('#zoom-in', () => view.zoomCenter(1.4));
  on('#zoom-out', () => view.zoomCenter(1 / 1.4));
  on('#zoom-fit', () => view.fit());
  $('#room-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') joinRoom();
  });
  blockBrowserGestures();
}

// Không cho Safari/Chrome tự zoom cả trang hay hiện menu nhấn giữ khi đang chơi.
function blockBrowserGestures() {
  for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
    document.addEventListener(type, (e) => e.preventDefault());
  }
  $('#board').addEventListener('contextmenu', (e) => e.preventDefault());
}

// Nút chọn bối cảnh sinh từ danh sách THEMES (thêm bối cảnh mới là tự có nút).
function themeButton(key, icon, name) {
  const b = document.createElement('button');
  b.className = 'th';
  b.dataset.theme = key;
  b.innerHTML = `<span>${icon}</span><small>${name}</small>`;
  return b;
}

function renderThemePickers() {
  const items = [['random', '🎲', 'Ngẫu nhiên'], ...Object.values(THEMES).map((t) => [t.key, t.icon, t.name])];
  $$('.themes').forEach((box) => box.replaceChildren(...items.map((it) => themeButton(...it))));
}

function init() {
  $$('canvas.portrait').forEach((cv) => drawPortrait(cv, TARGET_SPECS[cv.dataset.target]));
  $('#name').value = load('tg-name', '');
  const savedLevel = load('tg-level', 'easy');
  setLevel(LEVELS[savedLevel] ? savedLevel : 'easy');
  renderThemePickers();
  const savedTheme = load('tg-theme', 'random');
  setTheme(THEMES[savedTheme] ? savedTheme : 'random');
  bindUi();
  const room = new URLSearchParams(location.search).get('room');
  if (room) $('#room-code').value = room.toUpperCase();
  if (!serverUrl()) $('#online-note').textContent = 'Chế độ online cần máy chủ socket – điền serverUrl trong config.js.';
}

init();
