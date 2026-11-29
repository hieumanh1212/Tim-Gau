// Cấu hình hiệu năng: điện thoại & máy yếu tự dùng chế độ nhẹ để chơi mượt trên mọi thiết bị.
const nav = typeof navigator === 'undefined' ? {} : navigator;

export const IS_TOUCH = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
const LOW_MEMORY = (nav.deviceMemory || 8) <= 4; // RAM <= 4GB (chỉ Chrome/Android báo được)
const FEW_CORES = (nav.hardwareConcurrency || 8) <= 4;

// Chế độ nhẹ: mọi máy cảm ứng + máy tính yếu.
export const LITE = IS_TOUCH || LOW_MEMORY || FEW_CORES;

export const PERF = {
  maxDpr: LITE ? 1.5 : 2, // độ nét canvas chính (1.5 vẫn nét, ít hơn ~45% điểm ảnh so với 2)
  cachePixels: LITE ? 3_000_000 : 14_000_000, // ảnh đệm vẽ sẵn cả bản đồ
  spriteSide: LITE ? 220 : 320, // cỡ xử lý ảnh Bubu/Dudu
};
