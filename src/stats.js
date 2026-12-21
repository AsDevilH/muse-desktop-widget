'use strict';
/**
 * 专注统计（v1.1）：本地 stats.json 保存每日完成轮数与专注分钟数，可导出 / 清空。
 *   { days: { 'YYYY-MM-DD': { rounds: n, minutes: m } } }
 */
const fs = require('fs');
const path = require('path');
const { atomicWriteJson, stripBom } = require('./config');

function dayKey(d) {
  const dt = d instanceof Date ? d : new Date(d);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

class StatsStore {
  constructor({ file, onChange }) {
    this.file = file;
    this.onChange = onChange || (() => {});
    this.days = {};
    this.load();
  }

  load() {
    this.days = {};
    try {
      const raw = JSON.parse(stripBom(fs.readFileSync(this.file, 'utf8')));
      if (raw && raw.days && typeof raw.days === 'object') {
        for (const k of Object.keys(raw.days)) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue;
          const v = raw.days[k] || {};
          const rounds = Math.max(0, Math.floor(Number(v.rounds) || 0));
          const seconds = Math.max(0, Math.round(((Number(v.seconds) || ((Number(v.minutes) || 0) * 60)) * 10))) / 10;
          if (rounds || seconds) this.days[k] = { rounds, seconds };
        }
      }
    } catch (_) { /* 损坏视为空统计 */ }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const days = {};
      for (const k of Object.keys(this.days)) {
        const v = this.days[k];
        days[k] = { rounds: v.rounds, seconds: v.seconds, minutes: Math.round((v.seconds / 60) * 10) / 10 };
      }
      atomicWriteJson(this.file, { days, updated_at: new Date().toISOString() });
    } catch (_) {}
    this.onChange(this.view());
  }

  recordRound(minutes) {
    const k = dayKey(new Date());
    const cur = this.days[k] || { rounds: 0, seconds: 0 };
    cur.rounds += 1;
    // 以秒为精度累计，展示时再折算分钟（避免极短演示时长被四舍五入为 0）
    cur.seconds = Math.round((cur.seconds + Math.max(0, Number(minutes) || 0) * 60) * 10) / 10;
    this.days[k] = cur;
    this.save();
  }

  view(now) {
    const base = now ? new Date(now) : new Date();
    const todayKey = dayKey(base);
    const week = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() - i);
      const k = dayKey(d);
      const v = this.days[k] || { rounds: 0, seconds: 0 };
      week.push({ date: k, label: `${d.getMonth() + 1}/${d.getDate()}`, rounds: v.rounds, minutes: Math.round((v.seconds / 60) * 10) / 10, seconds: v.seconds });
    }
    const t = this.days[todayKey] || { rounds: 0, seconds: 0 };
    return { today: { date: todayKey, rounds: t.rounds, minutes: Math.round((t.seconds / 60) * 10) / 10, seconds: t.seconds }, week };
  }

  exportTo(targetPath) {
    const p = path.resolve(String(targetPath || ''));
    if (!p) throw new Error('缺少导出路径');
    const v = this.view();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    if (/\.csv$/i.test(p)) {
      const lines = ['date,rounds,focus_minutes'];
      const keys = Object.keys(this.days).sort();
      for (const k of keys) lines.push(`${k},${this.days[k].rounds},${Math.round((this.days[k].seconds / 60) * 100) / 100}`);
      // 无历史时也保证今日一行
      if (!keys.length) lines.push(`${v.today.date},${v.today.rounds},${v.today.minutes}`);
      fs.writeFileSync(p, '\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
    } else {
      fs.writeFileSync(p, JSON.stringify({ exported_at: new Date().toISOString(), ...v, days: this.days }, null, 2) + '\n', 'utf8');
    }
    return p;
  }

  clear() {
    this.days = {};
    this.save();
  }
}

module.exports = { StatsStore, dayKey };
