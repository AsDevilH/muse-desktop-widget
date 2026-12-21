'use strict';
/**
 * 全局快捷键规范化与查重（v1.2）
 *   - 等价写法统一：Ctrl / Control / CommandOrControl（Windows/Linux 上等价 Control）
 *     CmdOrCtrl / Command / Cmd / Meta / Super，Alt / Option；按键大小写、顺序归一
 *   - 单键（无修饰键）全局快捷键会劫持系统输入：直接禁止并给出原因
 *   - 仅 Shift 修饰给出风险提示（仍允许）
 */
const NAMED = {
  space: 'Space', tab: 'Tab', enter: 'Enter', return: 'Enter', esc: 'Escape', escape: 'Escape',
  backspace: 'Backspace', delete: 'Delete', del: 'Delete', insert: 'Insert', ins: 'Insert',
  up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End',
  pageup: 'PageUp', pagedown: 'PageDown', printscreen: 'PrintScreen',
  plus: 'Plus', numlock: 'Numlock', capslock: 'Capslock', scrolllock: 'Scrolllock',
  volumeup: 'VolumeUp', volumedown: 'VolumeDown', volumemute: 'VolumeMute',
  medianexttrack: 'MediaNextTrack', mediaprevioustrack: 'MediaPreviousTrack',
  mediastop: 'MediaStop', mediaplaypause: 'MediaPlayPause'
};

function modCanon(raw) {
  const m = String(raw || '').trim().toLowerCase();
  if (!m) return null;
  if (m === 'ctrl' || m === 'control') return 'Control';
  if (m === 'commandorcontrol' || m === 'cmdorctrl' || m === 'cmdorcontrol') return process.platform === 'darwin' ? 'Command' : 'Control';
  if (m === 'command' || m === 'cmd') return process.platform === 'darwin' ? 'Command' : 'Super';
  if (m === 'meta' || m === 'super' || m === 'win' || m === 'windows') return 'Super';
  if (m === 'alt' || m === 'option' || m === 'opt') return 'Alt';
  if (m === 'shift') return 'Shift';
  return null;
}

function keyCanon(raw) {
  const k = String(raw || '').trim();
  if (!k) return null;
  if (/^[a-zA-Z]$/.test(k)) return k.toUpperCase();
  if (/^[0-9]$/.test(k)) return k;
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(k)) return k.toUpperCase();
  const low = k.toLowerCase();
  if (NAMED[low]) return NAMED[low];
  if (/^num[0-9]$/i.test(k)) return k.toLowerCase().replace(/^num/, 'num');
  return null;
}

/** 规范化；返回 {ok, accel, empty?, warning?, error?} */
function normalizeAccel(input) {
  if (typeof input !== 'string') return { ok: false, error: '快捷键必须为字符串' };
  const s = input.trim();
  if (!s) return { ok: true, accel: '', empty: true };
  if (s.length > 60 || /[\r\n]/.test(s)) return { ok: false, error: '快捷键格式非法' };
  const parts = s.split('+').map((x) => x.trim()).filter(Boolean);
  if (parts.length < 2) return { ok: false, error: '单键全局快捷键会劫持系统输入，已禁止使用；请加 Ctrl/Alt/Shift 等修饰键' };
  const rawKey = parts[parts.length - 1];
  const modNames = parts.slice(0, -1);
  const mods = new Set();
  for (const m of modNames) {
    const c = modCanon(m);
    if (!c) return { ok: false, error: `未知修饰键「${m}」` };
    mods.add(c);
  }
  const key = keyCanon(rawKey);
  if (!key) return { ok: false, error: `不支持的按键「${rawKey}」` };
  if (!mods.size) return { ok: false, error: '单键全局快捷键会劫持系统输入，已禁止使用；请加 Ctrl/Alt/Shift 等修饰键' };
  const order = ['Control', 'Command', 'CommandOrControl', 'Alt', 'Shift', 'Super'];
  const sortedMods = order.filter((x) => mods.has(x));
  const accel = sortedMods.concat([key]).join('+');
  const warnings = [];
  if (sortedMods.length === 1 && sortedMods[0] === 'Shift') warnings.push('仅 Shift 修饰可能影响输入法/大写输入');
  return { ok: true, accel, warning: warnings.join('；') };
}

/** 比较两个快捷键是否等价（规范化后） */
function sameAccel(a, b) {
  const na = normalizeAccel(a), nb = normalizeAccel(b);
  if (!na.ok || !nb.ok) return String(a || '').trim() === String(b || '').trim();
  return (na.accel || '') === (nb.accel || '');
}

module.exports = { normalizeAccel, sameAccel };
