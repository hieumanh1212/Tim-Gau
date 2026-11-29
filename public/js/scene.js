// Sinh bức hình từ seed + mức độ + bối cảnh. Cùng input => cùng kết quả trên mọi máy.
import { mulberry32, pick, range, shuffle } from './rng.js';
import { TARGET_SPECS, SECRET_SPEC, DEFAULT_OUTFITS, makeDecoy, hitLocal, photoHit, randomMood } from './characters.js';
import { spriteHit } from './sprites.js';
import { THEMES, resolveTheme } from './themes/index.js';
import { makeGrid, freeCells, carveLanes, laneY } from './themes/layout.js';

export const LEVELS = {
  easy: { count: 100, tricky: 0.25, label: 'Dễ' },
  medium: { count: 200, tricky: 0.45, label: 'Vừa' },
  hard: { count: 300, tricky: 0.65, label: 'Khó' },
};

const CELL_W = 62;
const CELL_H = 78;
const LOOK_SALT = 0x5bd1e995;
const PROP_FILL = 0.85; // dùng 85% số ô dư cho đồ vật, phần còn lại để trống cho thoáng
const NO_PICKS = { bubu: null, dudu: null, secret: null };
// Tỉ lệ cột/hàng của lưới: 'portrait' => bản đồ dọc (hợp điện thoại), 'landscape' => bản đồ ngang.
const SHAPE_RATIO = { portrait: 0.75, landscape: 1.7 };
const LANE_HALF = 0.95; // vùng trống quanh tâm làn (theo chiều cao ô) – không đặt nhân vật/đồ vật
const LANE_DRAW = 1.0; // bề rộng vẽ làn (theo chiều cao ô)

// Con số chọn ảnh (0..1) cho ván: tính từ seed => giống nhau trên mọi máy.
// Gọi TRƯỚC buildScene để tải đúng ảnh cần dùng (kho ảnh tải "khi cần").
export function targetFractions(seed, secret = false) {
  return drawPicks(mulberry32(seed ^ LOOK_SALT), secret);
}

function drawPicks(rnd, secret) {
  const secretFraction = secret ? rnd() : null;
  return { secret: secretFraction, bubu: rnd(), dudu: rnd() };
}

// Hai luồng ngẫu nhiên tách biệt: "layout" (vị trí, đồ vật) và "looks" (ngoại hình / ảnh).
// Nhờ vậy vị trí Bubu/Dudu luôn giống nhau trên 2 máy kể cả khi ảnh tải được khác nhau.
// picked = { bubu, dudu, secret }: ảnh đã tải sẵn cho ván này (null => vẽ bằng code / không có síc-rịt).
// secret = true => lượt "Tìm síc-rịt": thêm 1 tấm ảnh bí mật (nếu tải được ảnh).
export function buildScene(seed, levelKey, picked = NO_PICKS, themeKey = 'random', shape = 'portrait', secret = false) {
  const level = LEVELS[levelKey] ? levelKey : 'easy';
  const cfg = LEVELS[level];
  const theme = THEMES[resolveTheme(themeKey, seed)];
  const layout = mulberry32(seed);
  const looks = mulberry32(seed ^ LOOK_SALT);

  const top = theme.topBand * CELL_H;
  const { grid, lanes, width, height } = planGrid(cfg, theme, laneSpecs(layout, theme), top, shape);
  const props = theme.layout(layout, grid).map((p) => propRect(p, top));

  drawPicks(looks, secret); // tiêu thụ đúng các số ngẫu nhiên đã dùng để chọn ảnh (giữ trình tự như targetFractions)
  const photo = secret ? picked.secret : null;
  const targets = photo ? ['bubu', 'dudu', 'secret'] : ['bubu', 'dudu'];
  const cells = shuffle(layout, freeCells(grid)).slice(0, cfg.count);
  const outfits = theme.outfits || DEFAULT_OUTFITS;
  const chars = cells
    .map((cell, i) => ({ ...place(layout, cell, top), ...specFor(i, looks, cfg, picked, outfits, photo) }))
    .sort((a, b) => a.y - b.y);
  const layers = [...chars, ...props].sort((a, b) => baseOf(a) - baseOf(b));

  // Không rải cỏ/lá/hoa đè lên sông, đường mòn, đường phố.
  const decor = makeDecor(layout, theme, width, height, top).filter(
    (d) => !lanes.some((lane) => Math.abs(d.y - laneY(lane, d.x)) < lane.width / 2 + 8),
  );
  return { seed, level, theme: theme.key, width, height, top, chars, layers, decor, lanes, targets, secret: Boolean(photo) };
}

// Chọn kích thước lưới sao cho sau khi khoét làn (sông/đường) vẫn đủ chỗ cho nhân vật + đồ vật.
function planGrid(cfg, theme, specs, top, shape) {
  const needed = Math.ceil(cfg.count / (1 - theme.propShare));
  const cols = Math.ceil(Math.sqrt(needed * (SHAPE_RATIO[shape] || SHAPE_RATIO.portrait)));
  const cellCenter = (c, r) => [(c + 1) * CELL_W, top + (r + 1) * CELL_H];
  for (let rows = Math.ceil(needed / cols); ; rows++) {
    const width = (cols + 1) * CELL_W;
    const height = (rows + 1) * CELL_H + top;
    const lanes = specs.map((s) => laneWorld(s, width, height, top));
    const grid = makeGrid(cols, rows, 0);
    carveLanes(grid, lanes, cellCenter);
    const free = freeCells(grid).length;
    if (free >= needed) {
      grid.budget = Math.floor((free - cfg.count) * PROP_FILL);
      return { grid, lanes, width, height };
    }
  }
}

// Thông số làn dạng tỉ lệ (0..1), đổi sang toạ độ thế giới trong laneWorld khi đã biết kích thước bản đồ.
function laneSpecs(rnd, theme) {
  const n = theme.lanes || 0;
  return Array.from({ length: n }, (_, i) => ({
    v: (i + 1) / (n + 1) + range(rnd, -0.06, 0.06),
    amp: range(rnd, 0.03, 0.07),
    waves: range(rnd, 0.8, 1.6),
    phase: rnd() * Math.PI * 2,
    bridges: 2 + Math.floor(rnd() * 2),
    shift: rnd() - 0.5,
  }));
}

function laneWorld(spec, width, height, top) {
  const span = height - top;
  const bridges = Array.from({ length: spec.bridges }, (_, b) => (width * (b + 0.5 + spec.shift * 0.5)) / spec.bridges);
  return {
    cy: top + span * spec.v,
    amp: span * spec.amp,
    period: width / spec.waves,
    phase: spec.phase,
    half: CELL_H * LANE_HALF,
    width: CELL_H * LANE_DRAW,
    bridges,
  };
}

function specFor(i, rnd, cfg, picked, outfits, photo) {
  if (i === 0) return targetSpec('bubu', picked.bubu);
  if (i === 1) return targetSpec('dudu', picked.dudu);
  if (i === 2 && photo) return { ...SECRET_SPEC, photo };
  return makeDecoy(rnd, rnd() < cfg.tricky, outfits);
}

function targetSpec(target, sprite) {
  const base = { ...TARGET_SPECS[target], held: null }; // hàng thật không cầm đồ
  return sprite ? { ...base, sprite } : base;
}

function place(rnd, cell, top) {
  return {
    x: (cell.c + 1) * CELL_W + range(rnd, -0.25, 0.25) * CELL_W, // lệch nhiều hơn => trông như đám đông tự nhiên
    y: top + (cell.r + 1) * CELL_H + range(rnd, -0.16, 0.16) * CELL_H,
    s: CELL_H * range(rnd, 1, 1.15),
    rot: range(rnd, -0.15, 0.15), // đứng thẳng hơn, giống tranh mẫu
    flip: rnd() < 0.5,
    wave: rnd() < 0.25,
    ...randomMood(rnd),
  };
}

// Đổi ô lưới của đồ vật sang hình chữ nhật trong thế giới (khớp với vùng nhân vật đứng).
function propRect(p, top) {
  return {
    prop: true,
    type: p.type,
    v: p.v,
    x: (p.c + 0.5) * CELL_W,
    y: top + (p.r + 0.5) * CELL_H,
    w: p.w * CELL_W,
    h: p.h * CELL_H,
  };
}

// Thứ tự vẽ theo "chân" (đáy): cái nào thấp hơn trên màn hình thì vẽ sau => che cái phía sau.
const baseOf = (item) => (item.prop ? item.y + item.h : item.y + item.s * 0.45);

function makeDecor(rnd, theme, width, height, top) {
  const count = Math.round((((height - top) * width) / 4000) * theme.decorDensity);
  return Array.from({ length: count }, () => ({
    type: pick(rnd, theme.decorTypes),
    x: rnd() * width,
    y: top + rnd() * (height - top),
    color: pick(rnd, theme.decorColors),
    s: range(rnd, 6, 12),
    rot: rnd() * Math.PI * 2,
  }));
}

function toLocal(c, x, y) {
  const dx = x - c.x;
  const dy = y - c.y;
  const cos = Math.cos(-c.rot);
  const sin = Math.sin(-c.rot);
  const lx = (dx * cos - dy * sin) / c.s;
  const ly = (dx * sin + dy * cos) / c.s;
  return [c.flip ? -lx : lx, ly];
}

// Trả về nhân vật nằm trên cùng tại điểm (x, y) của thế giới, hoặc null.
export function hitTest(scene, x, y) {
  for (let i = scene.chars.length - 1; i >= 0; i--) {
    const c = scene.chars[i];
    const near = Math.abs(x - c.x) <= c.s && Math.abs(y - c.y) <= c.s;
    if (near && hitChar(c, ...toLocal(c, x, y))) return c;
  }
  return null;
}

// Dò quanh điểm chạm (2 vòng, 8 hướng) xem có Bubu/Dudu nằm sát đó không – bù cho ngón tay chạm lệch.
export function findTargetNear(scene, x, y, radius) {
  for (const r of [radius * 0.5, radius]) {
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const hit = hitTest(scene, x + Math.cos(a) * r, y + Math.sin(a) * r);
      if (hit?.target) return hit;
    }
  }
  return null;
}

function hitChar(c, lx, ly) {
  if (c.photo) return photoHit(lx, ly);
  if (c.sprite) return spriteHit(c.sprite, lx, ly);
  return hitLocal(lx, ly);
}
