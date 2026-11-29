// Máy chủ socket cho "Tìm Bubu & Dudu".
// Mỗi phòng = 1 Durable Object, giữ tối đa 2 kết nối WebSocket và làm trọng tài: ai bấm trước được điểm.
import { DurableObject } from 'cloudflare:workers';

const MAX_PLAYERS = 2;
const MAX_ROUNDS = 5;
const NEXT_ROUND_DELAY = 10000; // thẻ kết quả hiện tối đa 10 giây (cả 2 bấm "Ván tiếp theo" thì sang ngay)
const LEVELS = new Set(['easy', 'medium', 'hard']);
// Lượt "Tìm síc-rịt": thêm ảnh bí mật, ai tìm ra được +3 điểm. Từ ván 2, ~35%/ván, mỗi trận có ít nhất 1 lượt.
const SECRET_RATE = 0.35;
const POINTS = { bubu: 1, dudu: 1, secret: 3 };
const ROOM_PATH = /^\/room\/([A-Za-z0-9]{4,8})$/;
const THEME_KEY = /^[a-z]{1,16}$/; // tên bối cảnh do client định nghĩa; 'random' => client tự chọn theo seed
const CLIENT_ID = /^[A-Za-z0-9-]{6,40}$/;
// Điện thoại hay rớt kết nối khi chuyển app (mở Zalo gửi link, tắt màn hình...): giữ chỗ 20 giây.
// Kết nối lại kịp (cùng clientId) => vào lại đúng ván, giữ nguyên điểm.
const GRACE_MS = 20000;

export default {
  async fetch(request, env) {
    const match = new URL(request.url).pathname.match(ROOM_PATH);
    if (!match) return new Response('Tim Gau socket server: OK');
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket', { status: 426 });
    }
    const id = env.ROOMS.idFromName(match[1].toUpperCase());
    return env.ROOMS.get(id).fetch(request);
  },
};

const send = (ws, msg) => {
  try {
    ws.send(JSON.stringify(msg));
  } catch {
    /* socket đã đóng */
  }
};

function parse(raw) {
  try {
    return typeof raw === 'string' ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

const cleanName = (name) => String(name ?? '').trim().slice(0, 16) || 'Gấu con';

const HANDLERS = {
  hello: (room, player, msg) => room.setName(player, msg.name),
  start: (room, player, msg) => room.start(player, msg),
  claim: (room, player, msg) => room.claim(player, msg),
  next: (room, player) => room.ready(player), // bấm "Ván tiếp theo" trên thẻ kết quả
  bye: (room, player) => room.drop(player), // người chơi chủ động rời phòng => rời ngay, không giữ chỗ
  ping: () => {},
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.players = new Map();
    this.hostId = null;
    this.game = null;
    this.timer = null;
  }

  async fetch(request) {
    const cid = new URL(request.url).searchParams.get('cid') || '';
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    this.join(server, CLIENT_ID.test(cid) ? cid : crypto.randomUUID());
    return new Response(null, { status: 101, webSocket: client });
  }

  join(ws, cid) {
    const existing = [...this.players.values()].find((p) => p.cid === cid);
    if (existing) {
      this.resume(existing, ws);
      return;
    }
    if (this.players.size >= MAX_PLAYERS) {
      send(ws, { t: 'error', fatal: true, msg: 'Phòng đã đủ 2 người chơi.' });
      ws.close(1008, 'Room full');
      return;
    }
    const player = { id: crypto.randomUUID().slice(0, 8), cid, ws: null, name: 'Gấu con', score: 0, dropTimer: null };
    this.players.set(player.id, player);
    this.hostId ??= player.id;
    this.attach(player, ws);
    this.broadcastRoom();
  }

  attach(player, ws) {
    player.ws = ws;
    ws.addEventListener('message', (ev) => this.onMessage(player, ev.data));
    ws.addEventListener('close', () => this.leave(player, ws));
    ws.addEventListener('error', () => this.leave(player, ws));
    send(ws, { t: 'welcome', you: player.id });
  }

  // Người chơi quay lại sau khi rớt mạng: thay socket mới, gửi lại ván đang chơi + những gì đã được tìm thấy.
  resume(player, ws) {
    clearTimeout(player.dropTimer);
    const old = player.ws;
    this.attach(player, ws);
    if (old) old.close(1000, 'Replaced');
    this.broadcastRoom();
    this.broadcast({ t: 'peerBack', id: player.id }, player.id);
    if (this.game) this.sendGameState(player);
  }

  sendGameState(player) {
    const game = this.game;
    send(player.ws, this.roundMessage());
    for (const [target, by] of Object.entries(game.claimed)) {
      send(player.ws, { t: 'claimed', round: game.round, target, by, points: POINTS[target], players: this.playerList() });
    }
  }

  onMessage(player, raw) {
    const msg = parse(raw);
    const handler = msg && HANDLERS[msg.t];
    if (handler) handler(this, player, msg);
  }

  setName(player, name) {
    player.name = cleanName(name);
    this.broadcastRoom();
  }

  start(player, { level, theme, secret }) {
    if (player.id !== this.hostId) {
      send(player.ws, { t: 'error', msg: 'Chỉ chủ phòng mới bắt đầu được.' });
      return;
    }
    if (this.players.size < MAX_PLAYERS || !this.allConnected()) {
      send(player.ws, { t: 'error', msg: 'Cần đủ 2 người chơi đang kết nối.' });
      return;
    }
    this.clearTimer();
    for (const p of this.players.values()) p.score = 0;
    this.game = {
      level: LEVELS.has(level) ? level : 'easy',
      theme: THEME_KEY.test(String(theme)) ? theme : 'random',
      secretOk: secret === true, // chủ phòng báo có ảnh trong thư mục secret
      secretsPlayed: 0,
      round: 0,
      claimed: {},
      waiting: false,
      readyIds: new Set(),
    };
    this.nextRound();
  }

  // Có phải lượt "Tìm síc-rịt" không: từ ván 2, ngẫu nhiên; ván cuối mà chưa có lượt nào thì bắt buộc có.
  rollSecret(game) {
    if (!game.secretOk || game.round < 2) return false;
    if (game.round === MAX_ROUNDS && game.secretsPlayed === 0) return true;
    return Math.random() < SECRET_RATE;
  }

  roundMessage() {
    const g = this.game;
    return { t: 'round', round: g.round, total: MAX_ROUNDS, level: g.level, theme: g.theme, seed: g.seed, secret: g.secret };
  }

  nextRound() {
    const game = this.game;
    if (!game) return;
    this.clearTimer();
    game.round += 1;
    game.claimed = {};
    game.waiting = false;
    game.readyIds.clear();
    game.seed = Math.floor(Math.random() * 2 ** 31); // lưu lại để gửi cho người chơi kết nối lại giữa ván
    game.secret = this.rollSecret(game);
    game.targets = game.secret ? ['bubu', 'dudu', 'secret'] : ['bubu', 'dudu'];
    if (game.secret) game.secretsPlayed += 1;
    this.broadcast(this.roundMessage());
  }

  claim(player, msg) {
    const game = this.game;
    const valid = game && msg.round === game.round && game.targets.includes(msg.target) && !game.claimed[msg.target];
    if (!valid) return;
    game.claimed[msg.target] = player.id;
    player.score += POINTS[msg.target];
    this.broadcast({ t: 'claimed', round: game.round, target: msg.target, by: player.id, points: POINTS[msg.target], players: this.playerList() });
    if (game.targets.every((t) => game.claimed[t])) this.endRound();
  }

  // Người chơi bấm "Ván tiếp theo": đủ người đang kết nối cùng bấm => sang ván ngay.
  ready(player) {
    const game = this.game;
    if (!game?.waiting) return;
    game.readyIds.add(player.id);
    const connected = [...this.players.values()].filter((p) => p.ws).length;
    this.broadcast({ t: 'ready', ids: [...game.readyIds], need: connected });
    if (game.readyIds.size >= connected) this.nextRound();
  }

  endRound() {
    const game = this.game;
    const last = game.round >= MAX_ROUNDS;
    this.broadcast({ t: 'roundEnd', round: game.round, total: MAX_ROUNDS, nextIn: last ? 0 : NEXT_ROUND_DELAY, players: this.playerList() });
    if (!last) {
      game.waiting = true;
      this.timer = setTimeout(() => this.nextRound(), NEXT_ROUND_DELAY);
      return;
    }
    this.game = null;
    this.broadcast({ t: 'gameOver', players: this.playerList() });
    this.broadcastRoom();
  }

  // Socket bị đóng/rớt: chưa xoá người chơi ngay mà giữ chỗ GRACE_MS để họ kịp kết nối lại.
  leave(player, ws) {
    if (player.ws !== ws || !this.players.has(player.id)) return; // socket cũ đã được thay
    player.ws = null;
    this.broadcast({ t: 'peerAway', id: player.id }, player.id);
    this.broadcastRoom(); // để HUD hiện 💤 cạnh tên người đang mất kết nối
    clearTimeout(player.dropTimer);
    player.dropTimer = setTimeout(() => this.drop(player), GRACE_MS);
  }

  // Xoá hẳn người chơi khỏi phòng (hết giờ chờ, hoặc chủ động rời).
  drop(player) {
    clearTimeout(player.dropTimer);
    if (!this.players.delete(player.id)) return;
    if (player.ws) player.ws.close(1000, 'Bye');
    if (this.hostId === player.id) this.hostId = this.players.keys().next().value ?? null;
    if (this.game) {
      this.game = null;
      this.clearTimer();
      this.broadcast({ t: 'aborted' });
    }
    this.broadcastRoom();
  }

  allConnected() {
    return [...this.players.values()].every((p) => p.ws);
  }

  clearTimer() {
    clearTimeout(this.timer);
    this.timer = null;
  }

  playerList() {
    return [...this.players.values()].map(({ id, name, score, ws }) => ({ id, name, score, away: !ws }));
  }

  broadcastRoom() {
    this.broadcast({ t: 'room', host: this.hostId, players: this.playerList(), playing: Boolean(this.game) });
  }

  // exceptId: không gửi cho người này (VD: báo "đối thủ mất kết nối" thì không gửi cho chính họ).
  broadcast(msg, exceptId = null) {
    for (const p of this.players.values()) {
      if (p.ws && p.id !== exceptId) send(p.ws, msg);
    }
  }
}
