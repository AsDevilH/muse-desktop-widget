// 测试用中性合成形象库 fixture（只使用 scripts/fixtures 下自带的合成素材，不含个人形象）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIXTURES = path.join(ROOT, 'scripts', 'fixtures');
export const VIDEOS = path.join(FIXTURES, 'videos');
export const IMAGES = path.join(FIXTURES, 'img');

export function sha256File(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

export function cleanDir(dir) {
  let st;
  try { st = fs.lstatSync(dir); } catch (_) { return; }
  if (st.isSymbolicLink()) { try { fs.unlinkSync(dir); } catch (_) { try { fs.rmdirSync(dir); } catch (_) {} } return; }
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(dir)) cleanDir(path.join(dir, name));
    try { fs.rmdirSync(dir); } catch (_) {}
  } else {
    try { fs.unlinkSync(dir); } catch (_) {}
  }
}

function cpImg(name, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(IMAGES, name), dest);
}
function cpVid(name, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(VIDEOS, name), dest);
}

/**
 * 在 dest 生成一套合成形象库（可选隔离的个人库结构）：
 *   - 完整四动态（青岚，含 candidates 与 index.md）
 *   - 只有静态图（晨雾）
 *   - 缺 milestone（琥珀）
 *   - 同级多主图有歧义（薄荷 current.webp + current.png）
 *   - 损坏图片（银杏 current.webp 非图片）
 *   - 同名不同日期（2026-12-18-雾蓝 / 2026-12-19-雾蓝）
 *   - 待选候选目录 _待选-2026-12-18-夜色备选（仅 candidates）
 *   - manifest 清单包（2026-12-18-清单示例包）
 */
export function makeFixtureLibrary(dest) {
  cleanDir(dest);
  fs.mkdirSync(dest, { recursive: true });

  // 1) 完整四动态
  const a = path.join(dest, '2026-12-15-示例青岚');
  cpImg('teal.webp', path.join(a, 'current.webp'));
  for (const v of ['idle.mp4', 'working.mp4', 'waking.mp4', 'milestone.mp4']) cpVid(v, path.join(a, 'animated', v));
  cpVid('idle.mp4', path.join(a, 'animated', 'making_something.mp4'));
  cpImg('teal.webp', path.join(a, 'candidates', 'candidate-1.webp'));
  cpImg('mint.webp', path.join(a, 'candidates', 'candidate-2.webp'));
  fs.writeFileSync(path.join(a, 'index.md'), '# 示例青岚\n<script>window.__LIB_EVIL__=1;require("fs").writeFileSync("pwn","1");</script>\n', 'utf8');

  // 2) 只有静态图
  const b = path.join(dest, '2026-12-16-静态晨雾');
  cpImg('lavender.webp', path.join(b, 'current.webp'));

  // 3) 缺 milestone
  const c = path.join(dest, '2026-12-17-缺庆祝琥珀');
  cpImg('amber.webp', path.join(c, 'poster.webp')); // 用 poster.* 备选路径
  for (const v of ['idle.mp4', 'working.mp4', 'waking.mp4']) cpVid(v, path.join(c, 'animated', v));

  // 4) 同级多主图（有歧义）
  const d = path.join(dest, '2026-12-18-有歧义薄荷');
  cpImg('mint.webp', path.join(d, 'current.webp'));
  cpImg('mint.png', path.join(d, 'current.png'));
  for (const v of ['idle.mp4', 'working.mp4', 'waking.mp4', 'milestone.mp4']) cpVid(v, path.join(d, 'animated', v));

  // 5) 损坏（current.webp 不是图片）
  const e = path.join(dest, '2026-12-18-损坏银杏');
  cpImg('bad.webp', path.join(e, 'current.webp'));
  cpImg('ginkgo.webp', path.join(e, 'poster.webp')); // 有备选 poster，但 current 命中优先 → 坏主图导致无效? 用作“坏 current 回退 poster”验证
  // 另建一个彻底无图目录
  const e2 = path.join(dest, '2026-12-18-无图空壳');
  fs.mkdirSync(e2, { recursive: true });
  fs.writeFileSync(path.join(e2, 'index.md'), 'only text\n', 'utf8');

  // 6) 同名不同日期
  const f1 = path.join(dest, '2026-12-18-雾蓝');
  cpImg('blue.webp', path.join(f1, 'current.webp'));
  const f2 = path.join(dest, '2026-12-19-雾蓝');
  cpImg('rose.webp', path.join(f2, 'current.webp'));

  // 7) 待选候选目录（不作为正式形象）
  const g = path.join(dest, '_待选-2026-12-18-夜色备选');
  cpImg('night1.webp', path.join(g, 'candidates', 'option-1.webp'));
  cpImg('night2.webp', path.join(g, 'candidates', 'option-2.webp'));

  // 8) 清单包（manifest 新结构并存）
  const h = path.join(dest, '2026-12-18-清单示例包');
  fs.mkdirSync(h, { recursive: true });
  const files = {};
  cpImg('manifest-poster.png', path.join(h, 'poster.png'));
  files.poster = { file: 'poster.png', sha256: sha256File(path.join(h, 'poster.png')) };
  for (const [role, name] of [['idle', 'v-idle.mp4'], ['working', 'v-working.mp4'], ['waking', 'v-waking.mp4'], ['milestone', 'v-milestone.mp4']]) {
    cpVid(role + '.mp4', path.join(h, name));
    files[role] = { file: name, sha256: sha256File(path.join(h, name)) };
  }
  fs.writeFileSync(path.join(h, 'manifest.json'), JSON.stringify({
    schema: 1, id: 'fixture-manifest', name: '清单示例包', version: '1.0.0',
    updated_at: '2026-12-18T09:00:00+08:00', description: '测试用中性合成清单包（非个人素材）', files
  }, null, 2));

  // 9) 素材包容器（根级无媒体，子目录才是一套形象）：应作为分组忽略，不生成损坏卡片
  const cont = path.join(dest, '2026-12-20-素材包容器');
  fs.mkdirSync(path.join(cont, 'pack-default', 'animated'), { recursive: true });
  cpImg('mint.webp', path.join(cont, 'pack-default', 'current.webp'));
  cpVid('idle.mp4', path.join(cont, 'pack-default', 'animated', 'idle.mp4'));
  fs.writeFileSync(path.join(cont, 'source-pack.zip'), 'PK dummy');

  return dest;
}

/** 文件树快照（相对路径 → size:mtimeMs:sha256），用于验证形象库只读 */
export function snapshotTree(root) {
  const out = {};
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const st = fs.statSync(full);
        out[path.relative(root, full).replace(/\\/g, '/')] = `${st.size}:${Math.round(st.mtimeMs)}:${sha256File(full)}`;
      }
    }
  };
  walk(root);
  return out;
}
