# muse-desktop-widget

**我的 AI 助手住进桌面了，会换衣服还会盯着额度和待办。**

一个贴在 Windows 桌面上的小浮窗：动态形象陪你专注，番茄钟、Muse 额度、今日待办一眼看清。不弹窗、不打扰，安安静静当个小监工。

> 非官方个人项目，与 Muse 及其关联方无关。默认形象「元宝·抱纸箱」为作者自家猫的拟人版。

## 亮点

- 🐱 **会动的形象**：待机 / 专注 / 休息 / 庆祝四状态，专注时陪你敲键盘，完成了举手庆祝
- 👗 **换装抽屉**：形象指向一个文件夹就能换，点一下切换，不中断计时
- 🍅 **番茄钟**：贴边收起、两档尺寸、专注统计，运行中防误触改时间
- ✅ **待办在卡片上**：直接勾选，勾完 Muse 那边能读回去，不用打字汇报
- 📊 **额度一眼看清**：已用百分比 + 重置时间，不用打开 App
- 🔒 **本地运行、不联网**：数据都在本机；同步只走你自己选的文件夹

## 下载

到 [Releases](https://github.com/AsDevilH/muse-desktop-widget/releases) 下载 portable zip，解压双击即用（Windows 10/11 x64，无需安装）。
首次运行若被 SmartScreen 拦截，点「更多信息 → 仍要运行」即可（个人开源项目未做代码签名）。

## 接入 Muse（可选）

不接 Muse 也能用，计时、本地待办、换装都是离线的。接上之后，浮窗会展示 Muse 的额度与待办快照：

1. 在浮窗设置里选一个同步文件夹（任意位置，建议放在同步盘里）
2. 让你的 Muse 往该文件夹的 `inputs/` 写 `quota-*.json` 和 `todos-*.json` 快照
3. 你在浮窗勾选待办后，事件写到 `outputs/todos-events.jsonl`，Muse 读回去即可

额度/待办是快照展示、非实时推送，浮窗不会主动弹窗。协议细节见 [docs/TECHNICAL.md](docs/TECHNICAL.md)。

## 形象包玩法

- 公开包自带默认形象「元宝·抱纸箱」
- **你的 Muse 头像可以直出**：让 Muse 把自己的形象保存到本地，按形象包格式放进文件夹，浮窗里住的就是你家那位
- 也可以让 Muse 刷形象，攒一套自用的人物形象库（自用不分发，避免版权风险）
- 格式：`current.webp` 海报 + `animated/idle|working|waking|milestone.mp4` 四状态视频

## 从源码运行

```bash
npm ci
npm start
```

## 文档

- 技术细节、同步协议、形象包校验规则：[docs/TECHNICAL.md](docs/TECHNICAL.md)

## License

MIT © AsDevilH
