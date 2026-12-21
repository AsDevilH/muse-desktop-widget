'use strict';
/**
 * Muse 同步目录布局解析（v1.4.2）
 *
 * 支持两种目录结构：
 *   1) 新版扁平结构（优先）：<同步目录>/inputs/quota-*.json、<同步目录>/inputs/todos-*.json、
 *      <同步目录>/outputs/todos-events*.jsonl
 *   2) 旧版任务包结构（兼容）：<同步目录>/01_任务发布/inputs/... 与 <同步目录>/02_WB交付/outputs/...
 *
 * 判定规则：若 <同步目录>/inputs 目录存在 → 扁平结构；否则若 <同步目录>/01_任务发布/inputs 存在 → 旧结构；
 * 都不存在 → 默认扁平结构（ensureSyncDirs 自动创建 inputs 与 outputs）。
 */
const fs = require('fs');
const path = require('path');

const FLAT_INPUT_SUB = 'inputs';
const FLAT_OUTPUT_SUB = 'outputs';
const LEGACY_INPUT_SUB = path.join('01_任务发布', 'inputs');
const LEGACY_OUTPUT_SUB = path.join('02_WB交付', 'outputs');

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch (_) { return false; }
}

/** 解析同步目录布局（不创建目录，纯只读判定） */
function resolveSyncLayout(syncDir) {
  const base = typeof syncDir === 'string' ? syncDir.trim() : '';
  if (!base) return { base: '', layout: 'none', inputDir: '', outputDir: '' };
  const flatIn = path.join(base, FLAT_INPUT_SUB);
  const flatOut = path.join(base, FLAT_OUTPUT_SUB);
  const legacyIn = path.join(base, LEGACY_INPUT_SUB);
  const legacyOut = path.join(base, LEGACY_OUTPUT_SUB);
  if (isDir(flatIn)) return { base, layout: 'flat', inputDir: flatIn, outputDir: flatOut };
  if (isDir(legacyIn)) return { base, layout: 'legacy', inputDir: legacyIn, outputDir: legacyOut };
  return { base, layout: 'flat', inputDir: flatIn, outputDir: flatOut };
}

/**
 * 自动创建同步目录 inputs/outputs（按判定出的结构；默认扁平）。
 * 失败（不可创建/不可读写，如只读盘、路径是文件）返回 ok:false 与可读错误，不抛异常。
 */
function ensureSyncDirs(syncDir) {
  const base = typeof syncDir === 'string' ? syncDir.trim() : '';
  if (!base) return { ok: false, layout: 'none', inputDir: '', outputDir: '', created: [], error: '未设置同步目录' };
  const lay = resolveSyncLayout(base);
  const created = [];
  try {
    if (!isDir(base)) {
      fs.mkdirSync(base, { recursive: true });
      created.push(base);
    }
    for (const d of [lay.inputDir, lay.outputDir]) {
      if (!isDir(d)) {
        fs.mkdirSync(d, { recursive: true });
        created.push(d);
      }
    }
    fs.accessSync(lay.inputDir, fs.constants.R_OK | fs.constants.W_OK);
    fs.accessSync(lay.outputDir, fs.constants.W_OK);
    return { ok: true, layout: lay.layout, inputDir: lay.inputDir, outputDir: lay.outputDir, created, error: '' };
  } catch (e) {
    return {
      ok: false, layout: lay.layout, inputDir: lay.inputDir, outputDir: lay.outputDir, created,
      error: '同步目录不可写或不可访问：' + ((e && (e.code || e.message)) || 'ERR')
    };
  }
}

function layoutInputLabel(layout) {
  return layout === 'legacy' ? '01_任务发布/inputs' : 'inputs';
}

module.exports = {
  resolveSyncLayout, ensureSyncDirs, layoutInputLabel,
  FLAT_INPUT_SUB, FLAT_OUTPUT_SUB, LEGACY_INPUT_SUB, LEGACY_OUTPUT_SUB
};
