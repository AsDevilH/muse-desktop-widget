'use strict';
/**
 * 窗口档位几何（v1.4 抽出纯函数，便于无 Electron 环境单测小工作区 fitScale）
 *   standard: 卡片 340x576；compact: 卡片 260x412
 *   工作区过小时按比例缩小窗口与卡片（fitScale），渲染端用 --s 同步缩放，卡片内容不截断。
 */
const PAD = 12;
const TIER_W = { standard: 340, compact: 260 };
const TIER_H = { standard: 576, compact: 412 };

function tierOf(v) {
  if (v === 'compact' || v === 'standard') return v;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n <= 300 ? 'compact' : 'standard';
  return 'standard';
}

function cardDims(tierOrW, wa) {
  const tier = tierOf(tierOrW);
  const area = wa && Number.isFinite(Number(wa.width)) && Number.isFinite(Number(wa.height))
    ? wa
    : { width: 1920, height: 1040 };
  let w = TIER_W[tier];
  let h = TIER_H[tier];
  const maxW = Math.max(200, Number(area.width) - PAD * 2);
  const maxH = Math.max(200, Number(area.height) - PAD * 2);
  let fitScale = 1;
  if (w > maxW) fitScale = Math.min(fitScale, maxW / w);
  if (h > maxH) fitScale = Math.min(fitScale, maxH / h);
  if (fitScale < 1) {
    fitScale = Math.round(fitScale * 10000) / 10000;
    w = Math.floor(TIER_W[tier] * fitScale);
    h = Math.floor(TIER_H[tier] * fitScale);
  }
  return { tier, cardW: w, cardH: h, winW: w + PAD * 2, winH: h + PAD * 2, fitScale };
}

module.exports = { PAD, TIER_W, TIER_H, tierOf, cardDims };
