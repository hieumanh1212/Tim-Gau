// Tải ảnh Bubu / Dudu từ public/assets/bubu, public/assets/dudu (danh sách trong assets/manifest.json).
// Mỗi ảnh được cắt bỏ viền trong suốt và lưu mặt nạ alpha để bấm trúng chính xác theo hình.
import { PERF } from './perf.js';

const MAX_SIDE = PERF.spriteSide; // máy yếu xử lý ảnh nhỏ hơn => tải nhanh, ít bộ nhớ
const ALPHA_MIN = 24;
const BG_TOLERANCE = 60;
const MIN_CLEAR_BORDER = 0.85; // ít nhất 85% mép ảnh phải xoá được nền thì mới dùng ảnh
const INNER_RING = 0.06; // vòng kiểm tra thứ 2: lùi vào 6% kích thước ảnh
const MIN_CLEAR_INNER = 0.45; // ...và ít nhất 45% vòng đó phải trong suốt (nhân vật có thể chạm vòng này)
const EMPTY = { bubu: [], dudu: [], secret: [] };

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

function loadImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

async function fetchManifest(url) {
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    return res.ok ? await res.json() : EMPTY;
  } catch {
    return EMPTY;
  }
}

// ---------- Xoá nền (ảnh JPG nền trắng / nền một màu) ----------
function colorDist(d, i, ref) {
  const p = i * 4;
  return Math.abs(d[p] - ref[0]) + Math.abs(d[p + 1] - ref[1]) + Math.abs(d[p + 2] - ref[2]);
}

const cornerIndexes = (w, h) => [0, w - 1, (h - 1) * w, h * w - 1];

// Màu nền = màu của 1 góc mà ít nhất 3/4 góc giống nó. Nền nhiều màu (cảnh vật) => null.
function backgroundColor(d, w, h) {
  const corners = cornerIndexes(w, h);
  for (const c of corners) {
    const ref = [d[c * 4], d[c * 4 + 1], d[c * 4 + 2]];
    const similar = corners.filter((i) => colorDist(d, i, ref) < BG_TOLERANCE).length;
    if (similar >= 3) return ref;
  }
  return null;
}

function borderIndexes(w, h) {
  const out = [];
  for (let x = 0; x < w; x++) out.push(x, (h - 1) * w + x);
  for (let y = 1; y < h - 1; y++) out.push(y * w, y * w + w - 1);
  return out;
}

function pushNeighbors(stack, i, w, h) {
  const x = i % w;
  if (x > 0) stack.push(i - 1);
  if (x < w - 1) stack.push(i + 1);
  if (i >= w) stack.push(i - w);
  if (i < w * (h - 1)) stack.push(i + w);
}

// Xử lý nền ảnh. Trả về false nếu ảnh không dùng được (nền là cảnh vật nhiều màu, không xoá sạch được):
// ảnh như vậy sẽ hiện thành ô vuông giữa bãi cỏ => nhìn là thấy ngay, nên bỏ qua.
export function removeBackground(d, w, h) {
  if (cornerIndexes(w, h).some((i) => d[i * 4 + 3] < 250)) return true; // PNG đã trong suốt sẵn
  const ref = backgroundColor(d, w, h);
  if (!ref) return false;
  floodBackground(d, w, h, ref);
  const inset = Math.round(Math.min(w, h) * INNER_RING);
  return ringClearRatio(d, w, h, 0) >= MIN_CLEAR_BORDER && ringClearRatio(d, w, h, inset) >= MIN_CLEAR_INNER;
}

// Tỉ lệ điểm đã thành trong suốt trên khung chữ nhật lùi vào `inset` px so với mép ảnh.
// Mép ngoài sạch nhưng vòng bên trong không sạch => ảnh có khung nền thứ 2 (VD viền trắng bọc nền xanh).
function ringClearRatio(d, w, h, inset) {
  const ring = borderIndexes(w - inset * 2, h - inset * 2).map((i) => {
    const rw = w - inset * 2;
    return (Math.floor(i / rw) + inset) * w + (i % rw) + inset;
  });
  const clear = ring.filter((i) => d[i * 4 + 3] === 0).length;
  return clear / ring.length;
}

// Loang từ mép ảnh vào, xoá các điểm gần màu nền. Nhân vật có viền đậm nên phần thân trắng không bị ăn mất.
function floodBackground(d, w, h, ref) {
  const seen = new Uint8Array(w * h);
  const stack = borderIndexes(w, h);
  while (stack.length) {
    const i = stack.pop();
    if (seen[i]) continue;
    seen[i] = 1;
    if (colorDist(d, i, ref) >= BG_TOLERANCE) continue;
    d[i * 4 + 3] = 0;
    pushNeighbors(stack, i, w, h);
  }
}

function opaqueBox(data, w, h) {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] <= ALPHA_MIN) continue;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  }
  if (maxX < 0) return { x: 0, y: 0, w, h };
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function alphaMask(data, fullW, box) {
  const mask = new Uint8Array(box.w * box.h);
  for (let y = 0; y < box.h; y++) {
    for (let x = 0; x < box.w; x++) {
      mask[y * box.w + x] = data[((y + box.y) * fullW + (x + box.x)) * 4 + 3];
    }
  }
  return mask;
}

async function loadSprite(url, id) {
  const img = await loadImage(url);
  if (!img) return null;
  const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * k));
  const h = Math.max(1, Math.round(img.naturalHeight * k));
  const full = makeCanvas(w, h);
  const fctx = full.getContext('2d', { willReadFrequently: true });
  fctx.drawImage(img, 0, 0, w, h);
  const imageData = fctx.getImageData(0, 0, w, h);
  const data = imageData.data;
  if (!removeBackground(data, w, h)) {
    console.info('Bỏ qua ảnh vì không xoá được nền:', url);
    full.width = 0;
    return null;
  }
  fctx.putImageData(imageData, 0, 0);
  const box = opaqueBox(data, w, h);
  const canvas = makeCanvas(box.w, box.h);
  // willReadFrequently => canvas xử lý bằng CPU, không bị Chrome Android xoá trắng khi thiếu bộ nhớ đồ hoạ
  canvas.getContext('2d', { willReadFrequently: true }).drawImage(full, box.x, box.y, box.w, box.h, 0, 0, box.w, box.h);
  const mask = alphaMask(data, w, box);
  full.width = 0; // giải phóng canvas tạm ngay
  full.height = 0;
  return { id, canvas, w: box.w, h: box.h, mask };
}

// Ảnh "síc-rịt" (ảnh thật của bạn bè): giữ nguyên ảnh, chỉ thu nhỏ – sẽ được đóng khung polaroid khi vẽ.
const PHOTO_SIDE = 260;

async function loadPhoto(url, id) {
  const img = await loadImage(url);
  if (!img) return null;
  const k = Math.min(1, PHOTO_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth * k));
  const h = Math.max(1, Math.round(img.naturalHeight * k));
  const canvas = makeCanvas(w, h);
  canvas.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0, w, h);
  return { id, canvas, w, h };
}

// Kho ảnh tải "khi cần": mỗi ván chỉ tải đúng 1 ảnh Bubu, 1 ảnh Dudu (và 1 ảnh síc-rịt nếu có),
// thay vì tải + xử lý toàn bộ ảnh lúc mở game (rất chậm trên điện thoại yếu / mạng 4G chậm).
export async function createSpriteStore(base = 'assets') {
  const manifest = await fetchManifest(`${base}/manifest.json`);
  const files = (group) => (Array.isArray(manifest[group]) ? manifest[group] : []);
  const cache = new Map();
  const load = (group, i) => {
    const key = `${group}:${i}`;
    if (!cache.has(key)) {
      const url = `${base}/${group}/${encodeURIComponent(files(group)[i])}`;
      cache.set(key, group === 'secret' ? loadPhoto(url, `${group}-${i}`) : loadSprite(url, `${group}-${i}`));
    }
    return cache.get(key);
  };
  // fraction (0..1) => vị trí bắt đầu trong danh sách; ảnh hỏng/không xoá được nền thì lấy ảnh kế tiếp.
  // Cùng fraction => cùng ảnh trên mọi máy.
  const resolve = async (group, fraction) => {
    const list = files(group);
    const start = Math.floor(fraction * list.length);
    for (let k = 0; k < list.length; k++) {
      const sprite = await load(group, (start + k) % list.length);
      if (sprite) return sprite;
    }
    return null;
  };
  return { resolve, count: (group) => files(group).length };
}

// Khung vẽ ảnh trong toạ độ cục bộ nhân vật (rộng tối đa 0.85, cao tối đa 0.95, chạm đất ở y = 0.48).
export function spriteBox(sprite) {
  const k = Math.min(0.85 / sprite.w, 0.95 / sprite.h);
  const w = sprite.w * k;
  const h = sprite.h * k;
  return { x: -w / 2, y: 0.48 - h, w, h };
}

export function spriteHit(sprite, lx, ly) {
  const b = spriteBox(sprite);
  const px = Math.floor(((lx - b.x) / b.w) * sprite.w);
  const py = Math.floor(((ly - b.y) / b.h) * sprite.h);
  const inside = px >= 0 && py >= 0 && px < sprite.w && py < sprite.h;
  return inside && sprite.mask[py * sprite.w + px] > ALPHA_MIN;
}
