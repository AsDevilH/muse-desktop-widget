# muse-desktop-widget（桌面小浮窗）

一个贴在 Windows 桌面上的轻量番茄时钟小浮窗：**动态形象 + 专注/休息计时 + 额度进度条 + 主卡直显待办 + 本地专注统计**。
Electron 实现，无前端框架、无后端、不联网，所有数据保存在本机。

> **非官方声明**：本项目是个人自用的桌面小工具，与 Muse 及其任何关联方无关，未获得其认可或授权。
> 个人形象素材（含经典包素材）不随公开仓库分发；公开版默认形象为「元宝·抱纸箱」Q 版（原图 + 四状态动态，图标同源生成）。

当前版本：**v1.5.0**（Windows 10/11 x64；v1.5.0：软件名/exe/发布包/窗口标题/托盘/数据目录/包名统一改为 `muse-desktop-widget`，公开源码与文档清理旧品牌字样，默认形象保持「元宝·抱纸箱」（poster.webp + 四状态动态），同步目录扁平结构 `inputs/` + `outputs/` 优先并兼容旧任务包结构，保留 v1.4.2 的无效形象选项清理）

---

## 功能一览

| 模块 | 能力 |
| --- | --- |
| 贴边收起/展开 | 窗口只在动画起止各改一次尺寸，中间用 Web Animations API 做 scale/opacity 合成动画；动画回调带序号防竞态（旧回调不会误结束新动画）；悬停意图延迟（默认 90ms）与滞回（离开 700ms 再收回）；连续 20 次循环无跳位（实测平均帧间隔 16.9ms、丢帧 0） |
| 两档固定模板 | **标准档**（卡片 340×576）与**紧凑档**（卡片 260×412，独立紧凑模板：字号相对加大、隐藏额度副行与次要信息、待办只显 1 行，不是等比缩小）。拖拽右/下/右下角手柄时以 `scale` 实时预览（不逐帧改窗口），松手按迟滞阈值（300px ±18px）吸附最近档，一次 `setBounds` + 过渡动画，复用贴边 restore 链路；双击右下角手柄在标准/紧凑间切换；托盘「窗口档位」与设置页均可切档；档位持久化到 `config.json` 的 `tier`；旧 `cardW` 就近迁移（≤300 → 紧凑，>300 → 标准）；两档下贴边细条、待办抽屉、设置页、换装抽屉排版完整（换装抽屉标准档双列、紧凑档单列小图）；不再保留 220–520 任意尺寸 |
| 直接改时间 | 点击 MM:SS 内联编辑当前专注/休息时长（00:01–599:59）：**预填当前阶段的默认时长而非剩余时间**；Enter 保存、Esc 取消、失焦确认，非法值不保存。**v1.4.1：计时运行中点击数字禁止进入编辑且不暂停计时，只轻提示「暂停后可修改」（约 1.8 秒自动消失）；未开始（待机）/暂停/停止（重置）后可修改**；待机/暂停时中途直接 Enter 不改变默认时长（同值视为未修改）；庆祝状态禁用编辑且不取消庆祝；重启保留 |
| 额度完整显示 | 已用百分比 + 进度条 + 重置日期时间 + 刷新日期时间常显，统一 `YYYY-MM-DD HH:mm`。**严格校验**：`used_percent` 必须有限数字（0–100）、`updated_at` 必填且不能明显在未来、缺 `reset_at` 标「不完整」；缺失/损坏/过期/校验失败时保留 last-good 并标「待更新」，从不成功才显示待更新，不伪造数字；支持手动刷新与文件监听 |
| 数据分层 | 程序目录只读；配置/状态/统计/缓存/待办在用户数据目录 `%LOCALAPPDATA%\MuseDesktopWidget`；形象包与形象库索引/缩略图只写用户数据目录；`quota.json` 可指向同步网盘 |
| 形象库换装抽屉 | 主界面「换装」入口打开带小图的抽屉：直接适配「形象库」`<YYYY-MM-DD-名称>/` 目录结构（`current.webp`、`candidates/*`、`animated/*.mp4`、`index.md`），并与内置/本地导入/manifest 形象库统一展示；显示名去日期前缀、完整文件夹名作副标题/tooltip；小图、当前标记、状态徽标（完整/静态/不完整/损坏/同步中/离线缓存/有歧义）、更新时间、来源；搜索、按最近更新/名称排序、键盘选择、点击切换（不重启、不中断计时/待办/额度）；失败保留当前并给出原因；同步库断开后离线显示本地缓存并标「源文件暂不可用」；待选候选目录折叠在底部「待选候选」区，不冒充正式形象 |
| 自动刷新 | 递归监听形象库 + 650ms 防抖 + 5s 低频增量重扫兜底；打开抽屉/获焦时重扫；新增、删除、改名、替换 current、补齐 animated 后数秒内自动更新卡片；不打断切换、搜索输入、滚动位置与键盘焦点；当前形象内容变化时先校验并准备新缓存再原子切换，失败保留旧缓存并提示；磁盘内容不变的项（大小/mtime/哈希）不重复计算 |
| 今日待办 | **主卡直显待办 2–3 条可勾选（v1.4 修复默认态无 inbox 添加不显示/假成功、冲突二次加载翻转、recreate/cleared 屏障持久化、inbox 全部无效按损坏处理、写盘失败报错保留输入、ledger 压缩保留存活 add 与墓碑、source:widget 保护）**（标准档 3 行，紧凑档 1 行 +「还有 N 条」）：每行含勾选框（走既有 complete IPC）、标题单行省略、优先级色点、到期提示（逾期标红「逾期 X 天/小时/分钟」、今天到期标「今天」）；排序：当前专注任务置顶（标「专注中」）→ 其余 open 按逾期优先（due 升序）→ priority（high>normal>low）→ due 升序 → created 升序；勾选后淡出、下一条补位、不重置计时；点击行非勾选框打开待办抽屉并定位该条；底部「全部待办 · N」入口；无待办只显一行「今日待办已清空」；演示模式不渲染待办行只显示打码计数。抽屉内支持快速添加、完成、编辑、延后（10 分钟/1 小时/明天）、删除、优先级/标签/截止/提醒时间；完成一轮专注累计到选中待办的 🍅 轮数与分钟；`todos-inbox.json` + `todos-events.jsonl` 双文件协议（v1.3 同步态保护：缺失/空文本/截断按中间态保留上次并标「待办同步异常·保留上次」；仅合法 JSON+完整结构才合并；清空需显式清空标记；recreate 只回放 `recreated_at` 之后事件；本地/外部冲突按时间戳裁决并落盘 `todos-conflicts.jsonl`；外部删除统一墓碑语义；基线与文件 mtime 无关） |
| Muse 同步接入（v1.4.2） | 设置页「Muse 同步」可自选任意文件夹（如 `D:/SyncData/widget-sync`；`config.json` 的 `museSyncDir`，保存后热重载无需重启），自动创建 `inputs/` 与 `outputs/`；**新版扁平结构优先**（`inputs/`、`outputs/`），同时兼容旧任务包结构（`01_任务发布/inputs` + `02_WB交付/outputs`），新旧并存扁平优先；目录是文件/不可写直接报错且不改配置，运行中不可写保留 last-good 与已有待办、本地添加不冻结。**额度**：取 `inputs/quota-*.json`（旧结构 `01_任务发布/inputs/quota-*.json`）文件名时间戳最新一份，按 `seq`/`updated_at` 只接受更新快照，旧快照忽略；超 24h 但较新的值采用并标过期；同步目录不可用/损坏保留上次并标异常；未设置时回退 `quota.json`/`quotaPath`。**待办**：取 `inputs/todos-*.json` 最新一份，只管理 `source:"muse"`，不删除/覆盖 `source:"widget"` 本地条目；合法空 `items:[]` 只清 muse；省略 id = 删除；同 id 重现按新条目+持久化屏障（v1.4.2 屏障覆盖该 id 旧事件最大时间，旧 complete 不回放成完成）；勾选 muse 完成写事件回读且后续 `status:open` 快照不复活（时间裁决+冲突落盘）；事件只追加到 `outputs/todos-events.jsonl`（旧结构 `02_WB交付/outputs/todos-events.jsonl`），超 1MB 轮换 `todos-events-<时间戳>.jsonl` 不丢事件。演示模式下同步状态与计数同样脱敏 |
| 专注体验 | 25/5、50/10、预设；每 4 轮建议长休息 15 分钟（可关/可调）；今日轮数/分钟 + 近 7 天统计，可导出 CSV/JSON、可清空；全局快捷键显示/隐藏、开始/暂停、快速加待办（规范化查重、单键禁止、失败回滚真实状态）；开机自启以真实生效值为准；演示/勿扰模式防泄漏 |
| 形象包与回退链 | 四状态视频（idle/working/waking/milestone）+ 海报；同一 ID/版本多来源保留候选顺序（个人版：库 > 本地导入 > 形象库 manifest > 内置 > 缓存）；每个候选包目录与 `manifest.json` 均校验 `realpath` 位于其根内（含 junction/符号链接），越界给 invalid 候选并说明；`manifest.json` ≤ 256KB、仅白名单图片/视频扩展名、校验 sha256 与单层文件名、限制大小/尺寸/时长，超限拒绝并说明；校验通过后复制到本地缓存；失败不覆盖上一套 last-good，降级缓存也不覆盖旧完整缓存；poster 损坏但视频可用时降级使用（标「缺主图 · 仅动态」），不整包误杀；部分动态缺失标「缺庆祝/缺工作」；视频真正出首帧/开始播放前保留 poster，解码慢或播放失败不空白 |
| 公开版隔离 | 个人图标与中性图标分目录（`src/assets/personal` / `neutral`），公开构建目录复制一律改为**文件级复制**（源目录出现符号链接/junction 直接拒绝），只复制中性图标与中性占位包；公开版 allowlist 为**仓库预置清单**（`scripts/public_allowlist.json`：相对路径 + 大小 + SHA-256，覆盖全部文件：媒体、非媒体扩展名、`manifest.json`、exe 图标源、运行时文件）；构建只复制清单内文件，并按预置清单逐文件校验产物（禁止构建后自生成清单再扫自己）——多一个文件、改一字节、少一个文件，或任一文件命中个人素材哈希（personal 图标、经典包、`default-pack.json`）、出现 `personal/`/`classic-avatar/` 目录、`set.txt=personal` 即失败退出；构建器带反向自检（干净迷你树基线 0 发现 + 注入 5 类污染：改名覆盖中性海报、改扩展名塞入、额外 `manifest.json`、额外 exe 图标源、删除在册文件，必须全部拦截），隔离自检报告与公开媒体清单输出到 `dist/` 并随交付提供 |

---

## 快速开始（给用户）

公开版（默认「元宝·抱纸箱」形象）通过源码构建或 Release 便携包运行：

```bash
npm ci
npm start              # 开发运行
npm run pack:public    # 生成 dist/muse-desktop-widget_公开示例版（默认元宝形象/图标）
```

个人完整版（含自己的形象素材时）：把素材包放到 `src/assets/packs/<id>/` 并在根目录放 `default-pack.json`
（`{ "activePackId": "<id>" }`）后执行 `npm run pack`。这两项均在 `.gitignore` 中，**不要提交到公开仓库**。

### 可复制给 Muse 的一键安装提示词

> 把下面整段发给 Muse（把 `<仓库地址>` 换成你的仓库或 Release 链接）：

```text
请帮我安装并配置「muse-desktop-widget v1.5.0」：
1. 从 <仓库地址>/releases 下载 v1.5.0 便携包，解压到 `D:\Tools\muse-desktop-widget`（或任意非系统盘目录）；不要单独移动 exe，整个文件夹要在一起。
2. 双击「muse-desktop-widget.exe」。首次运行会在 %LOCALAPPDATA%\MuseDesktopWidget 生成 config.json、state.json、stats.json 等；程序目录是只读的，不要往里面写运行文件。
3. 如需接入我的额度：请把本机额度写入 %LOCALAPPDATA%\MuseDesktopWidget\quota.json，格式为 {"used_percent": 数字0-100, "reset_at": ISO时间, "updated_at": ISO时间必填且不能是未来, "plan": "可选"}。本程序不联网、没有额度公开接口，也不会向你或我索取账号、密码或 Token。
4. 如需同步今日待办：把待办写入 %LOCALAPPDATA%\MuseDesktopWidget\todos\todos-inbox.json（或把配置 todoDir 指向同步目录）；浮窗自己的操作会追加到同目录 todos-events.jsonl（每行含全局唯一 event_id，删除保留墓碑，请按 event_id 去重、按 id + updated_at 合并，不要覆盖 inbox）。
5. 默认有标准/紧凑两档固定模板：双击右下角手柄或托盘「窗口档位」切换。如需换装：在设置或换装抽屉里选择「形象素材库」根目录（只读）；每个一级子文件夹是一套形象（current.webp + candidates/ + animated/*.mp4）。软件只读取白名单图片/视频，不会写入或执行库内任何文件。
6. 打开设置（右上角齿轮）确认：默认形象是「元宝·抱纸箱」；快捷键默认为 Ctrl+Alt+X 显示/隐藏、Ctrl+Alt+P 开始/暂停、Ctrl+Alt+T 快速加待办，冲突时在设置里改；开机自启按需开启（以实际注册状态为准）。
7. 完成后告诉我：程序路径、是否开启开机自启、当前快捷键、quota.json 与 todos 文件位置。
```

---

## 数据目录（数据分层）

| 位置 | 内容 | 写入方 |
| --- | --- | --- |
| 程序目录（exe 所在文件夹） | 运行时与源码，**只读** | 打包/发布 |
| `%LOCALAPPDATA%\MuseDesktopWidget\` | `config.json`、`state.json`、`stats.json`、`quota.json`、`quota-last-good.json`、`todos-ledger.jsonl`、`data/`（Chromium 缓存）、`exports/` | 应用 / 外部脚本写 quota |
| `%LOCALAPPDATA%\MuseDesktopWidget\todos\` | `todos-inbox.json`、`todos-events.jsonl`（可用 `todoDir` 改到同步网盘目录） | Muse/脚本 + 浮窗 |
| `%LOCALAPPDATA%\MuseDesktopWidget\packs-cache\` | 校验通过后的形象包本地缓存（含默认/内置/经典包缓存） | 应用 |
| `%LOCALAPPDATA%\MuseDesktopWidget\packs-cache\library-index.json`、`library-thumbs\` | 形象库索引、虚拟 manifest 与缩略图缓存（**不写形象库**） | 应用 |
| `%LOCALAPPDATA%\MuseDesktopWidget\packs-local\` | 手动导入的本地形象包 | 应用 |
| 形象库目录（设置/抽屉选择，可为同步网盘） | 新结构 `<YYYY-MM-DD-名称>/` 或旧结构 `<pack>/manifest.json` + 媒体文件，**只读** | 用户 |

环境变量 `MUSE_HOME` 可整体覆盖用户数据目录（测试/便携场景）。
删除用户数据目录即可恢复出厂状态。

---

## 额度快照 `quota.json`

应用**没有额度公开接口**，也不索取任何账号凭据、不发起网络请求（页面 CSP `connect-src 'none'`）。
额度必须由你自己的 Muse/脚本写入本机文件：

```json
{
  "used_percent": 37,
  "reset_at": "2026-12-18T15:28:00+08:00",
  "updated_at": "2026-12-17T16:00:00+08:00",
  "plan": "free"
}
```

- 默认路径：`%LOCALAPPDATA%\MuseDesktopWidget\quota.json`；可在设置或用 `quotaPath` 指向别的相对/绝对路径（如同步网盘文件）。
- 修改后约 1 秒内自动刷新（`fs.watch`），另有每 60 秒定时重读兜底；也可点额度区「⟳」或托盘「刷新额度」。
- v1.2 严格校验：`used_percent` 必须是 0–100 的有限数字；`updated_at` 必填且不能明显在未来；缺 `reset_at` 仍可采用但标「不完整」；校验失败不显示为实时正常。
- 缺失 / 损坏 / 过期（`updated_at` 超过 24 小时 `quotaStaleHours`）/ 校验失败：有上次成功值则保留显示并标「待更新」；从未成功才显示「待更新」，不伪造数字。

---

## 形象库与形象包规范

### 1. 形象库（换装抽屉主结构，只读）

```
<形象库根目录>/
  2026-12-18-冰蓝水晶白裙/
    current.webp            # 当前选用海报/小图（优先 current.*，其次 poster.* / 原图.* / selected.* / cover.*）
    index.md                # 可选说明（只读文本，不解析执行）
    candidates/             # 候选小图（仅作参考，不冒充正式 poster）
    animated/               # idle.mp4 / working.mp4 / waking.mp4 / milestone.mp4（兼容根部同名文件）
  _待选-2026-12-18-某形象/  # 待选候选目录（以 _待选/待选/candidates-only 开头且无正式海报）
    candidates/
```

- 稳定 ID 由相对路径 + 内容指纹生成（改名后凭内容指纹尽量保持当前选择）；版本随入选文件大小/mtime/哈希变化。
- 只接受白名单图片/视频扩展名，限制单文件大小、图片尺寸与视频时长；扫描层对**每个文件**（含 `animated/`、manifest 包文件夹的 junction、符号链接文件与一级文件夹）逐文件校验 `realpath` 是否在库根内，越界即给 invalid 卡并说明，不读取/不哈希/不展示库外媒体，`thumbSrc` 也只在 realpath 通过校验后下发；忽略临时文件，大小/mtime 仍变化时标「同步中」防抖。
- 哈希缓存 key 带库根标识（库根 realpath 哈希），换库即使同路径/同大小/同 mtime 也会重算；库根启动时缺失不崩溃，持续重试，恢复后自动重建 watcher 并重扫；兜底重扫发现变化会通知界面刷新；降级版缓存不覆盖旧完整缓存（可回退）。
- 待选候选判定要求「无 `current`/`poster` 且无正式角色选取」；多候选、缺 poster、只有静态图、动态缺失、文件损坏都会显示卡片与具体原因，不静默过滤。

### 2. manifest 形象包（兼容旧结构 / 内置 / 本地导入）

```
<形象库>/<pack-id>/ 或 packs-local/<pack-id>/
  manifest.json
  idle.mp4        # 待机循环
  working.mp4     # 专注中循环
  waking.mp4      # 唤醒过渡
  milestone.mp4   # 完成庆祝
  poster.png|webp # 海报（必需，poster 损坏但视频可用时降级标「缺主图 · 仅动态」）
```

`manifest.json`（见 `docs/manifest.example.json`）：

```json
{
  "schema": 1,
  "id": "my-pack",
  "name": "我的形象包",
  "version": "1.0.0",
  "updated_at": "2026-12-17T18:00:00+08:00",
  "files": {
    "idle":    { "file": "idle.mp4",    "sha256": "<hex>" },
    "working": { "file": "working.mp4", "sha256": "<hex>" },
    "waking":  { "file": "waking.mp4",  "sha256": "<hex>" },
    "milestone": { "file": "milestone.mp4", "sha256": "<hex>" },
    "poster":  { "file": "poster.png",  "sha256": "<hex>" }
  }
}
```

- 只允许清单里写单层文件名；应用只读取 `manifest.json` 与媒体文件，**不会执行**目录里的任何脚本/程序/HTML。
- 回退顺序保留同一 ID/版本的多来源候选（库 > 本地导入 > 形象库 manifest > 内置 > 缓存）；失败不覆盖上一套 last-good。
- 个人素材（含 `default-pack.json`、`src/assets/packs/classic-avatar/`、`src/assets/personal/`、`scripts/make_icons.py` 及其产物 `src/assets/icon.png`/`icon.ico`/`tray.png`/`tray@2x.png`、`src/assets/packs/*-private/`）已加入 `.gitignore`，**不要提交到公开仓库**；公开构建只复制 `src/assets/neutral/`（默认形象随附图标，由 `scripts/make_neutral_icons.py` 从默认海报生成）与 `packs/neutral/`（默认形象包「元宝·抱纸箱」：poster.webp + 四状态动态），并在完成后用精确 allowlist 逐文件校验产物。

---

## 同步数据目录（v1.4.2 起）

同步数据放在任意选定的同步目录（浮窗设置页「选择同步目录…」任选文件夹，保存时自动建 `inputs/`、`outputs/`），下面以示例路径 `SyncData/widget-sync/` 说明：

```text
SyncData/widget-sync/
  inputs/    quota-*.json、todos-*.json    只读快照（版本化，取文件名时间戳最新一份）
  outputs/   todos-events.jsonl            浮窗事件回读（只追加；>1MB 自动轮换 todos-events-<时间戳>.jsonl）
```

- **兼容旧任务包结构**：若目录下没有 `inputs/` 但有 `01_任务发布/inputs/`，自动按旧结构读写（`01_任务发布/inputs` + `02_WB交付/outputs`）；两者同时存在优先扁平 `inputs/` + `outputs/`。
- **不可写保护**：同步目录不可创建/不可读写（例如路径是文件、只读盘）时报错且不修改已保存配置；运行中不可写保留 last-good 与已有待办/本地事件账本，本地添加不冻结；恢复可写后自动清除错误。
- **W10b 修复**：Muse 快照省略某 id（删除）后同 id 重新出现时，重建屏障取该 id 全部旧事件的最大时间，旧 `complete` 不会把新条目回放成已完成（屏障持久化在 `todos-merge-state.json`）。
- **同步区白名单接口**（鉴权与限流沿用 exchange 原规则；不开放删除/移动/覆盖）：

| 方法与路径 | 说明 | 名称白名单 / 错误 |
| --- | --- | --- |
| `GET /sync/files` | 列出同步区白名单文件（`zone/name/path/size/sha256/mtime` + 允许规则） | — |
| `GET /sync/download?path=inputs/<name>` 或 `outputs/<name>` | 下载白名单文件，响应头 `X-Sync-Zone` | inputs：`quota-*.json` / `todos-*.json`；outputs：`todos-events*.jsonl`；非法 400 `filename_not_allowed` / `invalid_path` |
| `POST /sync/inputs/{filename}` | 上传额度/待办快照，成功 `201 {ok,zone,path,size,sha256}` | `quota-[0-9A-Za-z][0-9A-Za-z._-]{0,110}.json` / `todos-*.json`；同名 `409 already_exists`（不覆盖） |
| `POST /sync/outputs/{filename}` | 上传事件回读，成功 201 | `todos-events.jsonl` / `todos-events-<id>.jsonl`；同名 409 |

鉴权失败 401、限流 429（`Retry-After`）、不存在 404、非 GET/POST 405；`..`/`%2e%2e`/`%2f` 等路径穿越 400；写入自动创建 `<同步目录>/inputs` 与 `outputs`。

---

## 今日待办协议（v1.3）

目录默认 `%LOCALAPPDATA%\MuseDesktopWidget\todos`（可用 `todoDir` 指向同步网盘）：

1. **`todos-inbox.json`**（Muse/脚本写，浮窗只读）
   - 顶层可为数组、`{ "items": [...] }` 或 `{ "todos": [...] }`；文件头 `updated_at` 可选，作为该快照的时间基线。
   - 字段：`id`、`title`、`status`（`open`/`done`）、`priority`（`low`/`normal`/`high`）、`tags`、`due_at`、`remind_at`、`source`、`created_at`、`updated_at`、`completed_at`、`focus_rounds`、`focus_minutes` / `focus_seconds`、`recreate`（显式重建已删除 ID）、`recreated_at`（重建时刻）。
   - **同步态保护（P0-1）**：文件缺失、空文本（0 字节/纯空白）、JSON 截断/坏行、结构不完整、空列表但**没有**明确清空标记——一律视为同步中间态：保留当前任务与专注任务、不更新 `lastSyncAt`、界面标「待办同步异常·保留上次」。只有合法 JSON + 完整 `items` 数组才合并；只有带 `cleared: true`（或 `clear: true`，时间取 `cleared_at` / `updated_at`）的空列表才允许清空，清空时刻之前的事件不回放。
   - **重建屏障（P0-2）**：条目带 `recreate: true` 时只回放 `recreated_at`（缺省取重建快照时间）之后的 `add/complete/update/...` 事件，重建前的旧事件不会回灌。
2. **`todos-events.jsonl`**（浮窗追加，每行 `{ "event_id", "ts", "type", "id", "payload" }`；`type` ∈ `add/complete/reopen/update/defer/delete/focus`；兼容旧 v1.1 无 `event_id` 行）
   - 浮窗从不改写 inbox；追加前检查文件末尾换行（缺则先补 `\n`，不会把新事件粘到半行后面）；执行前压缩 `todos-ledger.jsonl` 时保留全部 delete 墓碑与尚未应用的事件；events 轮换/压缩会把其他机器写入的事件归档到他机事件文件，不丢事件。
   - 浮窗事件同时留一份本地账本 `todos-ledger.jsonl` 防同步目录轮换丢失。
3. **合并规则（可审计）**
   - `event_id` 全局唯一，重复事件只应用一次；半行/坏行跳过并计数；inbox 内重复 ID 按 `updated_at` 取新并记录冲突。
   - **冲突裁决（P1-6）**：本地与外部按时间戳裁决；外部相对上次外部快照（`todos-merge-state.json`）只是刷新了 `updated_at`、字段没变时，本地标题/优先级等编辑保留；外部字段确有修改且时间更新时外部胜出；每次裁决写入 `todos-conflicts.jsonl`（超过 1 MB 压到最近 2000 行）。
   - **基线（P1-7）**：缺失条目时间戳时优先用文件头 `updated_at`，其次使用持久化的首次基线 `todos-baseline.json`，**不使用文件 mtime**。
   - **外部删除墓碑（P1-8）**：上次 inbox 有、本次消失的 ID 记为外部删除墓碑；本地对已删条目的编辑不会复活它并记录冲突；本地新增（add）在墓碑之后默认不复活，需显式 `recreate: true` 且时间晚于墓碑。
   - **时间处理（P1-10）**：时间戳支持 ISO 8601 与 epoch（数字 `< 1e11` 视为秒自动换算毫秒）；未来超过 5 分钟的时间按当前时间钳制。
   - 每项同时累计 `focus_rounds` 与 `focus_seconds`（界面折算 `focus_minutes`），重复/旧 focus 事件不会重复计轮；延后保留原始截止/提醒时间（`original_due_at` / `original_remind_at`）。
4. **提醒**：`remind_at`/`due_at` 到点弹 Windows 通知并高亮，可延后 10 分钟 / 1 小时 / 明天 09:00；演示模式下只记录不弹窗。

字段示例见 `docs/todos-inbox.example.json`，完整协议说明见 `docs/protocol.json`。

---

## 快捷键、自启与演示模式

| 动作 | 默认快捷键 |
| --- | --- |
| 显示 / 隐藏浮窗 | `CommandOrControl+Alt+X`（Ctrl+Alt+X） |
| 开始 / 暂停计时 | `CommandOrControl+Alt+P`（Ctrl+Alt+P） |
| 快速添加待办 | `CommandOrControl+Alt+T`（Ctrl+Alt+T） |

- 设置里可修改，写入 `config.json`：快捷键规范化后等价查重（如 `Ctrl`/`Control`、大小写/顺序）；单键全局快捷键禁止；注册失败回滚并保留/显示真实注册状态。
- 开机自启：`app.setLoginItemSettings` 写入当前用户登录项，不需要管理员权限（`asInvoker`）；界面显示以真实生效值为准，关闭/移动程序后清理失效登录项。
- **演示/勿扰模式防泄漏（v1.3 全面拦截写操作）**：主卡、换装/待办抽屉、编辑表单、设置页、托盘菜单均不显示额度数值、待办标题、到期日期、优先级、轮次、统计、当前形象名与版本、真实路径（显示打码/计数占位）；主卡不渲染待办行与勾选框；抽屉复选框禁用、托盘「完成/延后/删除/快速添加」禁用，主进程 IPC 同时拦截 complete/reopen/defer/delete 等全部写操作（盲勾/直调 IPC 一律拒绝）；非紧急通知与提示音暂停；退出后恢复。协议文件 `docs/protocol.json`、`README.dist.txt` 同步反映 v1.3。

---

## 安全与边界

- 渲染进程开启 `sandbox`、`contextIsolation`、关闭 `nodeIntegration`；页面 CSP `connect-src 'none'`。
- 生产包不注册调试 IPC（仅开发或显式 `MUSE_DEVTOOLS=1` 时启用）；所有 IPC 校验 sender 来源；禁止页面导航与新窗口。
- 导入/导出/选择库目录等任意文件路径只允许通过系统对话框选择；媒体扩展名、单文件大小、图片尺寸、视频时长均有白名单/上限。
- 应用不联网、无遥测、无自动更新；不读取浏览器数据、不收集任何账号信息。

---

## 开发、测试与打包

要求：Windows 10/11 x64、Node.js 20+、Python 3（含 Pillow）。

```bash
npm ci                 # 按 package-lock.json 安装（electron 45.8.1 + rcedit）
npm start              # 开发运行
node scripts/unit_v13.mjs    # 单元测试（v1.3 共 53 项：inbox 同步中间态/recreate 屏障/冲突裁决/墓碑/时间处理/库根校验与跨库缓存/manifest 限制/两档判定/.gitignore 与 LICENSE 自述/额度 last-good 校验范围等）
node scripts/unit_v14.mjs    # 单元测试（v1.4/v1.4.1/v1.4.2：默认态无 inbox 添加/重启、冲突二次加载不翻转、屏障持久化、inbox 全无效按损坏、写盘失败报错、ledger 压缩、source:widget 保护、quota seq 防回滚与过期新值、库缓存构造顺序/同库重启不重哈希、manifest 变化签名、thumbSrc realpath 复检、fitScale 小工作区、预置公开 allowlist 污染必须失败、Muse 额度/待办快照协议、事件回读与 1MB 轮换、演示脱敏与写锁、v1.4.1 运行中点击时间不进入编辑+轻提示"暂停后可修改"+未开始/暂停/停止可改、v1.4.2 扁平结构自动建目录/旧结构兼容/不可写报错保留数据/W10b 修复/事件 ts 单调递增；共 36 项）
node scripts/unit_v12.mjs    # 单元测试（v1.2 基础 73 项：待办合并/墓碑/额度校验/快捷键/形象包/时间编辑等）
npm test               # 端到端自动化测试（CDP，Windows）
node scripts/smoke_pkg.mjs   # 打包产物冒烟（需先 npm run pack 与 npm run pack:public）
npm run pack           # 个人版（需 src/assets/packs/classic-avatar 与 default-pack.json）
npm run pack:public    # 公开示例版（默认元宝形象；按仓库预置 allowlist 白名单复制并逐文件校验 + 反向自检）
```

- 依赖仅 `electron` 与 `rcedit`，源码为 CommonJS 主进程 + 手写 HTML/CSS/JS 渲染进程。
- 运行时裁剪（`scripts/build.py`）：复制阶段直接跳过非 `zh-CN`/`en-US` 语言包、`default_app.asar`、`dxcompiler.dll`（WebGPU 编译器，本应用不使用）与 `debug.log`（运行时日志，不进包）；保留 `ffmpeg.dll`、`d3dcompiler_47.dll`、`vk_swiftshader.dll` 以保证视频与软件渲染兼容。
- 构建脚本自检：目录复制全部改为文件级复制（`copy_file_level`，遇符号链接/junction 直接拒绝）；交付目录不得出现运行期文件（`config.json`/`state.json`/`data/`/`quota.json`/`debug.log` 等）且根目录带 `LICENSE`；公开版只复制仓库预置 `scripts/public_allowlist.json` 清单内文件并按预置清单逐文件校验（不现场自生成清单），同时执行反向自检，隔离报告与媒体清单输出到 `dist/`。
- 公开源码树（不含 `src/assets/personal/`、`src/assets/packs/classic-avatar/` 与 `default-pack.json`）可独立运行 `node scripts/unit_v12.mjs`、`node scripts/unit_v13.mjs` 与 `npm run pack:public`，反向自检在缺少个人图标时改用中性素材合成探针；`npm test`（e2e）与 `scripts/smoke_pkg.mjs` 中的经典形象断言面向个人完整树。

更多文档：
- [体积评估与 Tauri/WebView2 对比](docs/SIZE_EVALUATION.md)
- [SmartScreen 与代码签名说明](docs/CODE_SIGNING.md)

---

## 已知限制

- 仅支持 Windows 10/11 x64；应用不联网、无自动更新、无遥测。
- 演示/勿扰模式只影响界面与提醒，不会改变系统勿扰状态。
- 开机自启的 `getLoginItemSettings().openAtLogin` 在个别受管控的企业电脑上可能被策略拦截；此时以注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 为准。
- 未签名可执行文件首次运行可能触发 SmartScreen 提示，属预期现象，见 `docs/CODE_SIGNING.md`。
- 长时间运行下依赖 Chromium 内存管理；小浮窗本身资源占用很低，但 Electron 运行时仍有约 100+ MB 基础内存占用。

## License

代码采用 [MIT License](LICENSE)。
公开仓库默认形象为「元宝·抱纸箱」Q 版（`src/assets/packs/neutral/`：`poster.webp` + `idle/working/waking/milestone.mp4`）及同源生成的图标（`src/assets/neutral/`）；个人形象素材（含经典包素材）、个人图标与个人打包配置不在许可范围内、也不随公开仓库分发。
Electron 及其内嵌 Chromium 的许可文件随运行时一同分发（`LICENSES.chromium.html`）。
