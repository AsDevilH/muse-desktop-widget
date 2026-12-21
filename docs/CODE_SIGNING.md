# SmartScreen 提示与代码签名说明

> 本文是发布准备建议，当前交付的便携版**未做 Authenticode 代码签名**（没有证书）。
> 应用本身不联网、不写系统目录、默认以 `asInvoker`（普通用户）权限运行。

## 一、为什么首次运行会有 SmartScreen 提示

Windows Defender SmartScreen 会对「无签名 + 下载来源未知 + 哈希信誉不足」的 exe 弹出
「Windows 已保护你的电脑」。这是基于文件信誉的提示，不代表程序被检测出恶意行为；点
「更多信息 → 仍要运行」即可。程序更新（哈希变化）后可能再次提示，直到建立信誉。

### 用户侧核对方法

发布页应同时提供 `SHA256SUMS`。下载后在本目录 PowerShell 执行：

```powershell
Get-FileHash .\muse-desktop-widget.exe -Algorithm SHA256
# 输出应与 SHA256SUMS 中对应条目一致（忽略大小写）
```

或一次校验整个 `SHA256SUMS`（放到程序目录）：

```powershell
Get-Content .\SHA256SUMS | ForEach-Object {
  $h, $f = $_ -split '\s+\*?', 2
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $f).Hash
  "{0}  {1}" -f ($(if ($actual -ieq $h) { 'OK  ' } else { 'FAIL' })), $f
}
```

## 二、正式签名建议（公开发布时）

1. **证书类型**
   - **EV 代码签名证书**（硬件令牌/云 HSM，年费较高）：签名后通常能较快建立 SmartScreen 信誉。
   - **OV 代码签名证书**：价格较低，需要积累下载量/时间才能消除 SmartScreen 提示。
   - 自签名证书仅适合内部测试，**无法**消除其他电脑上的 SmartScreen 警告。
2. **签名方式**（PowerShell / signtool，证书指纹替换为实际值）：

   ```powershell
   signtool sign /fd sha256 /tr http://timestamp.digicert.com /td sha256 `
     /sha1 <证书指纹> "dist\muse-desktop-widget\muse-desktop-widget.exe"
   signtool verify /pa /v "dist\muse-desktop-widget\muse-desktop-widget.exe"
   ```

   必须在 `scripts/build.py`（rcedit 写图标与版本信息）**之后**签名，否则签名会被破坏；
   也可在 electron-builder 里配置 `win.certificateFile` / `win.signingHashAlgorithms` 在打包末尾自动签名。
3. **发布流程**
   - 构建 → 签名 → 计算 `SHA256SUMS` → 上传 GitHub Release（exe/zip + `SHA256SUMS` + 变更说明）。
   - 发布后不要二次改名或重新压缩 exe，否则哈希与签名状态变化，会重新触发信誉评估。
4. **误报申诉**
   - Microsoft Defender 误报：<https://www.microsoft.com/wdsi/filesubmission>（提交为误报）。
   - SmartScreen 误报：同一入口选择「Software developer / false positive」并附签名信息。
   - 同时在 README 显著位置写明「非官方个人项目」与 SHA256 校验方法。

## 三、当前版本的实际状态（v1.5.0）

- exe 已通过 `rcedit` 写入图标、产品名、版本号 `1.5.0.0`、CompanyName
  `Muse Desktop Widget (Unofficial)`，`requestedExecutionLevel = asInvoker`；公开版写入默认形象图标/海报（元宝·抱纸箱），个人版写入个人图标与经典包。
- **未签名**：`Get-AuthenticodeSignature` 返回 `NotSigned` 属预期；SmartScreen 提示按第一节处理。
- 依赖库（Electron/Chromium）许可文件保留在程序目录 `LICENSES.chromium.html`。
- 不联网验证：页面 CSP `connect-src 'none'`，无自动更新、无遥测、不读取浏览器数据。
- 生产包不注册调试 IPC（仅开发模式或显式 `MUSE_DEVTOOLS=1`），渲染进程开启 sandbox。
