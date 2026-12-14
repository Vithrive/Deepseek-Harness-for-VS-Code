# DeepSeek Harness for VS Code

一个零依赖的 VS Code 扩展，把 **DeepSeek Harness (DSH)** 接入 VS Code 的两种形态：

1. **忠实窗口**：把 DSH 的 Web GUI 原样内嵌到 VS Code 侧边栏 / 辅助侧边栏 / 编辑器标签页，自动检测、启动 DSH 服务——不注入脚本、不改写界面、不拦截交互，不影响你对 DSH 的页面组织、第三方插件装配等任何二次开发行为；
2. **Copilot 桥接（v0.7.13 起）**：把 DSH 注册为 VS Code 聊天模型——模型选择器里出现 **DeepSeek Harness 下属模型** 条目（`DSH (DeepSeek Harness)` 跟随 DSH 设置里的默认模型，其余条目固定对应 DeepSeek 官方现役模型，条目名随 DeepSeek 模型版本更新），选中即可在 Copilot Chat 里借助 DSH 强大的任务编排与工具调用能力解题。

> **Copilot 桥接不影响「忠实窗口」形态**——它只是为便捷编程而做的功能提升；你不选这些模型条目时，一切与没有桥接功能时完全一样。

如果喜欢本扩展请转至 [Deepseek-Harness-for-VS-Code](https://github.com/Vithrive/Deepseek-Harness-for-VS-Code) 星标助力；对 Chrome Extension 有需求也请关注 [Deepseek-Harness-for-Chrome](https://github.com/Vithrive/Deepseek-Harness-for-Chrome)。

> **版本适配**：本扩展 **v0.8.34 起**适配 **dsh v0.1.2-rc.1 及以上版本**——自动完成该版本起新增的 Web 浏览器认证（扩展受管认证代理，面板与 Copilot 桥接全程免登录、免打扰，详见下文「dsh web 浏览器认证」）；同时**向下兼容**未启用认证的旧版 dsh（启动参数探测、RPC 端点新旧格式自动回退）。**1.0.0 起**同步适配 **dsh 0.2.x** 的回答事件通道（`assistant/message`，旧的 `assistant/chunk` 仍兼容），并跟随 DeepSeek 现役模型（`deepseek-flash` = V4.1-Flash、`deepseek-v4-pro`）。

## 🆕 最近版本新增功能

**从 Marketplace 1.1.3 升级？** 这次更新包含以下四个版本的改动：

- **1.1.7 · 模型目录与认证恢复**：兼容新版 DSH 模型目录；外部重启后刷新面板，可粘贴新链接重新认证。
- **1.1.6 · 远程设置**：正确识别 Remote-SSH 的 DSH 地址，改进 401/403 提示，认证通常无需重启。
- **1.1.5 · 面板兼容**：修复 DSH 0.3.0-rc.1 在 VS Code 侧栏或标签页打开时显示 `403 forbidden`。
- **1.1.4 · Copilot 回写**：修复 DSH 已生成回复、Copilot Chat 却在读取历史时报错的问题。

### v1.1.7 —— 模型目录兼容与面板认证恢复

- 适配新版 DSH 的模型目录接口，保留旧版回退，不改变已有模型选项。
- 同一地址上的 DSH 从外部重启后，刷新面板会提示使用新认证链接；无需由 VS Code 接管重启。

### v1.1.6 —— 远程设置与面板认证排障

- Remote-SSH 等场景优先使用正确的远程 `dshPanel.url`，保留工作区覆盖和独立的启动端口设置（Issue #37）。
- 外部启动的 DSH 优先通过粘贴启动链接认证，无需重启；配置中的回环认证链接与连接地址分别处理（Issue #30）。
- 401/403 不再因认证请求悬挂或缺少提示而难以排查；远程面板提示核对私有回环端口转发，不放宽上游来源检查（Issue #35）。

### v1.1.5 —— 修复 DSH 0.3.0 面板 forbidden（Issue #40）

- 修复 DSH 0.3.0-rc.1 在受管认证代理收到 VS Code iframe 跨站导航标记时，面板首页返回 `403 forbidden` 的问题。
- 仅对持有扩展随机能力的根页面 iframe 导航进行兼容处理；不对其他请求一概移除跨站或 Origin 标记，保留 DSH 的上游安全检查。

### v1.1.4 —— 修复 Copilot 桥接历史轮询（Issue #39）

- 修复 DSH 新版返回 `session history cut X exceeds N` 时，扩展未能识别游标并错误回退到旧接口，导致 Copilot Chat 提交任务后无法读取结果的问题；同时保留对旧版 `past cursor N` 的兼容。
- 回归测试直接调用扩展的生产历史轮询函数，覆盖新旧游标文案及旧接口回退。

### v1.1.3 —— 配套插件防清理（Issue #31）+ 文件链接 anchor 兜底（Issue #32，2026-11）

- **配套插件不再被 `dsh plugin` 命令悄悄清掉（Issue #31）**：扩展会往 profile 的 `node_modules` 写三个配套插件（`dsh-webview-clipboard` / `dsh-vscode-file-links` / `dsh-vscode-open-external`），但它们此前不在 profile `dependencies` 里，`pnpm`（`dsh plugin add/install` 的底层）有把它们当 extraneous 移进 `node_modules/.ignored` 的风险——dsh 启动时于是静默跳过这些 bundle，文件链接跳转、剪贴板中继、`window.open` 重定向全部悄悄失效。现在：
  - 插件同时写一份到 `profiles/web/vendor/<name>`，并在 profile `package.json` 里声明 `"<name>": "file:./vendor/<name>"`，pnpm 会把它们当正常依赖保留；
  - 每次准备面板时仍会检查 `node_modules` / `vendor` 两侧，任一缺失或版本不符就自动重建（自愈）；
  - 发生安装/修复且 dsh 已在运行时，提示点击「重启 dsh web」，不再静默降级。
- **文件链接 anchor 兜底（Issue #32）**：内置插件 `dsh-vscode-file-links` 升级到 0.2.0——除了既有的 `button.fileLink`，现在也会接管普通 `<a href>` 形式的**本地路径**链接（相对路径 / `./` / 盘符绝对路径）。外部链接、`#锚点`、`mailto:` / `file:` / `javascript:` 等 scheme 一律不接管；宿主拒绝（不在工作区内）时回放原始点击，行为与原来一致。
- **验证**：`file-link-client-sim` 27 → 36 项断言（含 anchor 接管、外部链接/锚点/scheme 不接管、修饰键、回执回放、盘符绝对路径）；新增 `bundled-plugin-vendor` 33 项断言（vendor + node_modules 双份落盘、`file:` 依赖声明、`node_modules`/`vendor` 缺失后自愈）；`workspace-file-link` 74 → 78 项断言。全套 17 个测试套件全绿。
- **说明**：Issue #32 声称「路径含分隔符时 DSH 不渲染 `button.fileLink`」这一根因在 DSH 0.2.2-rc.1 / 0.2.2-rc.4 上均无法复现（链接均正常渲染、插件与宿主对分隔符路径也能正常解析）；该报告更可能与 #31 的配套插件被清理有关。0.2.0 的 anchor 兜底与 #31 的防清理一起覆盖了这两类失败路径。

### v1.1.2 —— 修复桌面版装在自定义目录时无法识别（Issue #29，2026-11）

- **现象**：官网 Windows 桌面版装在自定义目录（如 `E:\DSH`）时，面板报「未检测到 DeepSeek Harness … 且已取消安装」，扩展检测不到桌面版内置 CLI。
- **根因**：探测器用 `reg query … /s /f "DeepSeek Harness" /d` 按「数据」搜索卸载项，`/d` 只打印**数据命中**的值行。默认安装路径本身含 "DeepSeek Harness"，于是 `InstallLocation` 那行恰好命中、能拿到；自定义目录（`E:\DSH`）的 `InstallLocation` 数据不含产品名，这一行根本不会出现在输出里——而旧实现只从输出里找 `InstallLocation` 行，所以漏掉。这也解释了为什么默认路径下从未暴露。
- **修复**：先用 `/f … /d` 找出命中的卸载项**子键**，再对每个子键执行 `reg query <子键>` 读取**全部值**，从 `InstallLocation` 取安装目录——与安装路径是否含产品名无关；`InstallLocation` 缺失时，用 `DisplayIcon` / `UninstallString` 里的可执行文件路径反推目录；旧的「直接从搜索输出解析」保留作兜底；`REG_EXPAND_SZ` 里的 `%ProgramFiles%` 等变量会先展开。
- **验证**：`desktop-app-support` 测试 37 → 62 项断言（新增自定义目录复现、子键解析、含空格子键引号、DisplayIcon/UninstallString 兜底、环境变量展开、注入式 probe 命中）；本机另做了实机复现验证（伪造一个安装目录不含产品名的卸载项，旧逻辑取不到、新逻辑正确命中）。

### v1.1.1 —— 修复面板内「复制」按钮无反应（Issue #28，2026-11）

- **根因（VS Code 层面）**：面板把 DSH 以跨源 iframe 内嵌在 webview 里，而 VS Code 的 Electron 权限处理器只对 `requestingUrl` 以 `vscode-webview://` 开头的请求放行 `clipboard-read` / `clipboard-sanitized-write`；iframe 的来源是 `http://127.0.0.1:<port>`，于是 `navigator.clipboard.writeText()` 被拒（`Write permission denied`）。iframe 上的 `allow="clipboard-read; clipboard-write"` 只做 Permissions Policy 委派，管不到这层权限处理器（上游 microsoft/vscode#182642 仍 open）。
- **为什么「点了没反应」**：DSH 前端的复制工具只在 `navigator.clipboard.writeText` **不存在**时才回落 `textarea + execCommand('copy')`；`writeText()` 存在但被拒时直接返回 false，既不报错也不改图标，因此按钮完全静默。
- **修复：宿主剪贴板中继**。内置插件 `dsh-webview-clipboard`（v0.3.0）在宿主握手后包裹 `navigator.clipboard.writeText`：文本经 webview 中继交给扩展宿主 `vscode.env.clipboard.writeText()` 写入——不受 Electron 权限处理器限制，**Remote-WSL / Remote-SSH 下写入的正是客户端（Windows）剪贴板**；结果沿原路返回，复制按钮恢复 ✓ 提示。宿主通道失败（旧版扩展 / 超时）时自动回落原生实现，未握手（独立浏览器）行为完全不变。
- 同时保留既有的 macOS `⌘C/⌘V/⌘X` 修复；插件改为随扩展文件分发的真实文件（不再由模板字面量生成）。
- 控制项沿用 `dshPanel.installClipboardPlugin`（默认 `true`）。

### v1.1.0 —— Remote-WSL / Remote-SSH 下登录 DeepSeek 账号（在本机浏览器打开授权页，2026-10）

- **修复：远端窗口里点「登录」没有反应**。DSH 的账号登录由页面内的 `BrowserLogin` 驱动：先 `window.open('about:blank')` 预开一个标签页，拿到授权链接后再把该页导航过去。但面板把 DSH 以跨源 iframe 内嵌进 VS Code webview，webview **不允许新开窗口**（`window.open` 返回 null），而 WSL / Remote-SSH 的远端又没有图形浏览器可以兜底——登录流程因此卡在「没有自动打开新页面？」。
- 现在内置插件 **`dsh-vscode-open-external`** 接管面板内网页的 `window.open`：对 `about:blank` 预开页返回一个可导航的占位对象，等 DSH 把授权链接 `location.replace(...)` 过来后，经 webview 中继交给扩展宿主 `vscode.env.openExternal`，用**客户端**（WSL/Remote 场景即你 Windows 本机）的默认浏览器打开授权页；登录回跳地址是 DSH 所在机器的回环地址，Windows 经 WSL localhost 转发可达，登录完成后面板自动刷新为「已登录」。
- **只转交 http/https 链接**（含长度校验），并且**只在宿主握手之后**接管——独立浏览器 / 其它宿主里行为完全不变；`file`、`javascript:` 等 scheme 一律回退原生行为。
- 控制项：`dshPanel.installOpenExternalPlugin`（默认 `true`，v1.1.0 新增；关闭后回到旧行为）。
- 手动兜底（任何版本都可用）：登录对话框里的「复制登录链接」，把授权链接复制到 Windows 浏览器打开，同样能完成登录。

### v1.0.2 —— 支持 Remote-SSH / Dev Containers（2026-10）

- **真远程面板不再 401（修复 Issue #24）**：此前 `isLocalLoopbackTarget()` 在 `remoteName` 非 `wsl` 时一律禁用受管认证代理，远程窗口里 dsh 明明已经启动、面板却只显示「无法连接 DeepSeek Harness」。现在扩展改为按 `dshPanel.url` 是否回环判定代理可用性（扩展声明 `extensionKind: workspace`，真远程下扩展宿主与 dsh 本来就同机），真远程时：
  - 代理仍在服务器回环随机端口，面板地址经 `vscode.env.asExternalUri` 转发到客户端再加载（首次提示允许端口转发即可）；
  - **Copilot 桥接**的 `/api` 调用同样走代理，不再 401；
  - **「在浏览器中打开」**也经转发，打开的是服务器上的 DSH，而不是客户端本机的 `127.0.0.1:3080`。
- **安全加固**：远程模式下代理只放行「Host = 扩展已转发给客户端的 authority」的匿名请求（其余一律 403），扩展自身请求带一次性随机密钥头 `x-dsh-proxy-key`；新增配置 `dshPanel.remoteAuthProxy`（默认 `true`）——多用户共享服务器建议关闭，关闭后面板回到「浏览器认证引导」。
- **可读的错误页**：`asExternalUri` 失败（端口转发被禁用/拒绝）时，面板直接说明原因，不再白屏。
- **边界**：Codespaces / Remote Tunnels 等转发到公网 HTTPS 域名的场景暂未覆盖（dsh 的 `/api` 围栏只接受回环 authority）；真远程下标签页与侧边栏的 origin 隔离可能退化为同源（「单活动视图」策略仍然生效）。

### v1.0.1 —— 支持官网 Windows 桌面版（2026-10）

- **桌面版用户开箱可用**：从官网下载安装的 Windows 桌面版把 dsh 运行时内嵌在 Electron 的 `app.asar` 里，`dsh` 不在 PATH、用户通常也没有 npm，旧版会把「已安装桌面版」误判为「未安装」。现在扩展会自动探测：
  - **安装位置**：注册表卸载项的 `InstallLocation` 优先（兼容 HKCU/HKLM 机器级安装），兜底 `%LOCALAPPDATA%\Programs\DeepSeek Harness` 等默认目录；
  - **启动方式**：`<安装目录>\resources\runtime\cli\bin\dsh.cmd web …`——**不需要 PATH / npm / Node**（桌面版自带 Electron runtime），启动的仍是 `web` profile，配套插件与受管认证代理照旧生效；
  - **优先级**：`dshPanel.dshCommand`（或 PATH 上的 `dsh`）→ 桌面版内置 CLI → `npx`。
- **与桌面 App 的关系**：桌面 App 自己的后端固定 `127.0.0.1:19387` + 保留的 `desktop` profile 且带浏览器认证（令牌只经 Electron IPC 下发，外部无法复用），因此面板**不接管**它，而是用同一个 `~/.dsh` 起一个独立 web 实例：**会话与凭据共享，插件与界面设置各自独立**（同一个会话在 App 与 VS Code 面板里都能看到）。
- 「未安装」错误页与 npm 安装失败提示都补充了桌面版这条出路，并给出 `dshPanel.dshCommand` 指定路径的写法。

> 两个版本的完整变更记录（含测试与验证细节）见 [CHANGELOG.md](./CHANGELOG.md)。

## 🙏 致谢

- [Pelapis](https://github.com/Pelapis)——贡献 macOS 面板剪贴板快捷键修复并迭代收敛作用域（内置插件 `dsh-webview-clipboard`，PR #11、#14）。
- [curtainsmall](https://github.com/curtainsmall)——修复面板 iframe 非整数倍缩放的整页模糊（改用 CSS zoom，PR #10）。
- [anupamme](https://github.com/anupamme)——报告工作区设置注入面，推动子进程调用安全加固（PR #12）。

---

## 🚀 快速安装

- **Marketplace**：在 VS Code 扩展市场搜索 **DeepSeek Harness for VSCode** 一键安装（[Marketplace 页面](https://marketplace.visualstudio.com/items?itemName=vithrive.deepseek-harness-vscode)）。
- **.vsix**：从 [GitHub Releases](https://github.com/Vithrive/Deepseek-Harness-for-VS-Code/releases/latest) 下载 `deepseek-harness-vscode-<版本>.vsix`，然后：

  ```bash
  code --install-extension deepseek-harness-vscode-<版本>.vsix
  ```

  或在 VS Code 中：`Ctrl+Shift+P` → `Extensions: Install from VSIX...`。

安装后 `Ctrl+Shift+P` → `Reload Window`。打开面板时扩展会自动检测并启动 DSH（未安装会提示并代为执行 `npm install -g @deepseek-ai/dsh`）；如果装的是**官网 Windows 桌面版**，扩展会直接用它自带的内置 CLI 启动，**不需要 npm / Node**（见下节）。

### 官网 Windows 桌面版（v1.0.1 起自动支持）

从 [官网](https://deepseek.com) 下载安装的 **DeepSeek Harness Windows 桌面版**是 Electron 应用，DSH 运行时内嵌在 `app.asar` 里、`dsh` 也不在 PATH 上，所以早期版本会把它误判成「未安装」。v1.0.1 起扩展会自动识别：

- **安装位置**：优先读注册表卸载项的 `InstallLocation`（`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`，兼容机器级安装；**v1.1.2 起支持自定义安装目录**，如 `E:\DSH`——先按卸载项找到命中子键，再逐个子键读 `InstallLocation`，缺失时从 `DisplayIcon` / `UninstallString` 反推），再兜底常见的 `%LOCALAPPDATA%\Programs\DeepSeek Harness` 等目录；
- **启动方式**：用桌面版自带的内置 CLI `<安装目录>\resources\runtime\cli\bin\dsh.cmd` 起一个 `dsh web` 实例（默认端口仍是 `dshPanel.port` = 3080），走的仍是 **web profile**——扩展的配套插件（`dsh-drop-caret` / `dsh-webview-clipboard` / `dsh-vscode-file-links`）照常安装并生效；
- **认证**：桌面版 CLI 打印的启动链接里同样带令牌，扩展受管认证代理照旧无感完成浏览器认证；
- **与桌面 App 的关系**：桌面 App 自己的后端固定为 `127.0.0.1:19387` + `desktop` profile，且带浏览器认证（令牌只经 Electron IPC 下发，外部无法复用），因此面板**不接管**桌面 App 正在运行的那个实例，而是用同一个 `~/.dsh` 起一个独立的 web 实例：**会话与凭据共享，插件/界面设置各自独立**——同一个会话在 App 与 VS Code 面板里都能看到；
- **检测顺序**：`dshPanel.dshCommand`（或 PATH 上的 `dsh`）→ 桌面版内置 CLI → `npx` 缓存；也可把 `dshPanel.dshCommand` 直接填成内置 CLI 的完整路径来强制指定。

---

## 🪟 忠实窗口（面板）

- 把 DSH Web GUI 原样内嵌到侧边栏 / 辅助侧边栏 / **编辑器标签页**（标签页可 Pin 住；与侧边栏「单活动视图」自动让位，规避 DSH 前端 webview 单实例限制）；
- **自动检测 / 自动启动 / 自动安装** dsh，服务就绪后再渲染，避免白屏；
- **工作区自动对接**：以 VS Code 当前工作区启动 dsh 并注册到 DSH 工作区列表（幂等，不覆盖你在 DSH 里的手动选择）；
- **远程支持**：Remote-SSH / Dev Containers 下运行于服务器端，自动检测安装服务器端 dsh、经端口转发把面板接入本地 VS Code；
- 面板按钮：刷新（不打断运行中的任务）/ 重启 dsh web / 在浏览器中打开；字号跟随 `editor.fontSize` 等比缩放（CSS zoom 实现，非整数倍缩放同样清晰）；
- **发送选中内容 / 拖放文件到 DSH 对话框**（自动安装配套插件 `dsh-drop-caret`）：把文件、文件夹、代码段以 `路径:行号` 引用精确插入对话框光标处——**从 VS Code 资源管理器拖拽直接引用源文件本身**（不产生副本）；从系统文件管理器拖入时浏览器无法取得真实路径，此时才回退为工作区 `.dsh-drop/` 下的内容快照。点击 DSH 对话中的外链在系统浏览器打开（配合 DSH 插件 `dsh-open-links`）。
- **macOS 剪贴板快捷键修复（自动安装配套插件 `dsh-webview-clipboard`）**：修复 macOS 上面板内 ⌘C/⌘V/⌘X 失效的问题——DSH 页面以跨源 iframe 内嵌于 webview 时，浏览器的原生剪贴板默认动作不会发生。插件注入 DSH 页面后拦截这三个键并经 execCommand 显式执行。仅 macOS + 被内嵌时启用，其余环境行为不变。
- **点击对话里的工作区文件/文件夹链接 → 在 VS Code 资源管理器中定位并打开（自动安装配套插件 `dsh-vscode-file-links`，v1.0.0 起）**：模型回答里的 `src/a.ts`、`docs/` 这类工作区相对路径链接，原本点击后会在 DSH 侧边栏打开；现在在面板内点击会改为在本窗口的**资源管理器**中定位并打开（文件同时打开编辑器，文件夹仅定位）。**前提**：目标必须位于当前 VS Code 打开的工作区内且真实存在——不满足时自动回落到原来的 DSH 侧边栏行为，绝不出现「点了没反应」。详见下文专节。

### 使用示例：发送选中内容到对话框

拖拽 / 右键发送是 `dsh-drop-caret` 最常用的能力，操作如下：

1. 在 VS Code 中**框选住代码块 / 文字块**；
2. **右键**，点击 **「DeepSeek Harness: 发送选中内容到对话框」**：

   ![右键菜单：发送选中内容到对话框](media/send-selection-menu.png)
3. 代码块所在行数的链接（`路径:起始行-结束行`）就会被发送到对话框，插入在当前光标位置：

   ![发送结果出现在 DSH 对话框中](media/send-selection-result.png)
4. 在 DSH 里直接发送消息即可，模型可通过引用精确定位到代码块所在文件与行号。

> 同样地，也可以把文件 / 文件夹从系统文件管理器或 VS Code 资源管理器**直接拖进**对话框，插入位置同样是拖放点对应的光标位置。

### 面板相关配置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `dshPanel.url` | `http://127.0.0.1:3080` | 面板连接的 DSH 地址。Remote-SSH 下在「远程」设置中填写服务器端地址；它与自动启动的 `dshPanel.port` 独立 |
| `dshPanel.host` / `dshPanel.port` | `127.0.0.1` / `3080` | 自动启动时绑定的主机与端口 |
| `dshPanel.autoStart` | `true` | 未运行时是否自动启动 dsh |
| `dshPanel.autoRegisterWorkspace` | `true` | 是否把当前工作区自动注册为 DSH 工作区 |
| `dshPanel.autoInstallDsh` | `true` | 未安装 dsh 时是否提示并代为安装 |
| `dshPanel.dshCommand` | `dsh` | dsh 命令（可填完整路径） |
| `dshPanel.remoteAuthProxy` | `true` | Remote-SSH / Dev Containers 下是否启用受管认证代理（v1.0.2 起默认启用）。共享服务器请评估：代理只监听服务器回环，但同机他人枚举到该端口可能借它访问你的 DSH |
| `dshPanel.killOnDispose` | `true` | 扩展停用时是否结束它启动的 dsh |
| `dshPanel.openSystemBrowser` | `false` | 扩展启动 dsh 时是否保留弹系统浏览器的旧行为 |
| `dshPanel.installClipboardPlugin` | `true` | 自动安装内置 `dsh-webview-clipboard` 插件（v0.3.0 起：跨平台把面板内 `navigator.clipboard.writeText` 经宿主中继写入剪贴板，修复复制按钮静默失效；并修复 macOS 面板内编辑快捷键）。怀疑影响 dsh web 启动时可关闭对比 |
| `dshPanel.installOpenExternalPlugin` | `true` | 自动安装内置 `dsh-vscode-open-external` 插件（v1.1.0 起）：面板内 `window.open`（典型：DeepSeek 账号登录授权页）改在本机系统浏览器打开——Remote-WSL / Remote-SSH 下由你的 Windows 浏览器打开 |
| `dshPanel.workspaceFileLinkAction` | `revealAndOpen` | 对话里工作区文件/文件夹链接的点击行为（v1.1.3 起同时覆盖 `button.fileLink` 与普通 `<a href>` 本地路径链接）：`revealAndOpen` 资源管理器定位并打开 / `revealOnly` 仅定位 / `off` 不接管（保持 DSH 侧边栏打开，也不安装配套插件） |

### 点击对话里的文件/文件夹链接 → 在 VS Code 资源管理器中定位（v1.0.0 起）

模型回答里的工作区路径链接（指向 `src/a.ts`、`docs/` 这类路径的 Markdown 链接）在 DSH 里是
可点击的：DSH 会把它们打开在自己的右侧边栏。本扩展在面板内把这一点击改接到 VS Code：

| 场景 | 行为 |
| --- | --- |
| 目标在当前 VS Code 工作区内且存在 | 资源管理器中定位并选中；文件同时用**非预览标签页**打开编辑器（文件夹只定位） |
| 目标不在工作区内（或不存在） | 自动回落到 DSH 自身行为：在 DSH 侧边栏打开，并在状态栏提示「不在当前 VS Code 工作区内」 |
| 按住 `Ctrl`/`Cmd`/`Shift`/`Alt` 再点击 | 始终走 DSH 侧边栏（临时绕过接管） |
| 在系统浏览器里打开 DSH（非面板内） | 完全不介入，行为与以前一致 |
| `dshPanel.workspaceFileLinkAction` = `off` | 完全不接管，行为与以前一致 |

实现方式与「忠实窗口」原则的边界：

- 由内置插件 `dsh-vscode-file-links` 在 DSH 页面内**只监听**「文件链接按钮」的点击
  （DSH 的 `MarkdownFileLink` 按钮，`title` 就是链接目标路径），其余 DOM 一律不碰；
- 点击路径经 `postMessage` 逐级转发：DSH 页面 → webview → 扩展宿主；扩展宿主解析路径
  （相对路径对每个工作区文件夹依次尝试，绝对路径与 `../` 越界一律拒绝）并执行
  `revealInExplorer` / `vscode.open`，再把结果回执原路返回；
- 插件只在收到面板握手回执（`ack`）后才接管；`off` 时面板不给回执，插件保持惰性；
- 首次安装/升级该插件后，需点击面板顶部「重启 dsh web」使其加载（扩展会提示）；
- 已知限制：DSH 的链接行号（如 `src/a.ts#L12`）不参与定位，打开的编辑器停在第 1 行。

### dsh web 浏览器认证（v0.8.35 起，自动完成，无需任何操作）

dsh `0.1.2-rc` 起为 Web GUI 启用了浏览器认证：每次 `dsh web` 启动会生成一个一次性「进程启动令牌」并打印形如 `dsh web: http://127.0.0.1:3080/?token=…` 的认证链接，浏览器打开该链接后换取签名 Cookie，此后凭 Cookie 访问；裸地址一律返回 401。同时 `/api` 还有浏览器信任围栏（Host 必须回环、Origin 与 Host 一致、拒绝跨站请求）。

扩展的处理方式（**不关闭 dsh 的任何安全机制，全程无感**）：

- 由扩展启动 dsh 时，自动捕获其 stdout 打印的认证链接，并在本机 `127.0.0.1` 随机端口启动一个**受管认证代理**：由代理完成令牌 → Cookie 换发，之后给每个转发请求（页面、API、WebSocket）注入凭据，面板与 Copilot 桥接全部改走代理；
- 令牌会缓存到 VS Code 全局状态：其他窗口 / 重载 VS Code 后，只要 dsh 实例没变，依然静默认证；
- 启动 dsh 时默认附加 `--no-open`，不再弹出系统浏览器（需要旧行为时打开 `dshPanel.openSystemBrowser`）；
- 如果 dsh 是**在本扩展之外启动**的，优先选择「粘贴认证链接」，粘贴当前实例终端打印的 `dsh web:` 认证链接，不中断现有浏览器或任务。只有明确选择并确认重启才会接管实例。`dshPanel.url` 建议只写不含令牌的服务地址，不要把认证链接共享或提交到工作区设置；回环地址如果误填了认证链接，扩展会分开处理地址和令牌；
- 「在浏览器中打开」按钮会自动携带当前令牌，系统浏览器可正常换取自己的 Cookie；Remote-SSH / Dev Containers 下该地址同样经端口转发后再打开（否则打开的是**客户端本机**的 127.0.0.1，而不是服务器上的 DSH）；
- 真远程（Remote-SSH / Dev Containers）场景同样启用代理（v1.0.2 起）：代理只监听服务器回环，再经 `vscode.env.asExternalUri` 把端口转发到客户端供面板加载；扩展自身的 `/api` 调用留在服务器侧直连代理。共享服务器上的安全说明见下文「远程服务器场景」；

### 对旧版本 dsh 的兼容（无认证版本）

扩展对未启用 web 认证的旧版 dsh 保持完整兼容，回退路径全部自动、无感：

- **启动参数**：`--no-open` 先经 `dsh web --help` 探测，老版本不支持就不传（不会因未知参数导致启动失败）；
- **认证链路**：面板加载前会探测首页状态——旧版返回 200（无认证）即走原直连路径，不启用代理注入；「重启并自动认证」等引导也只在探测到 401 时出现；
- **RPC 端点**：扩展按新版斜杠端点（`workspace/create` 等）请求，收到 404 自动回退旧点号端点（`workspace.create`）；`session/page` 不可用时回退 `session.history`；
- **完全启动等待**：以「`dsh web:` 打印行」为就绪信号（新旧版本都会打印）；个别从不打印的极老版本会被记忆（`dsh.quietBoot`），之后不再等待。

### 远程服务器（vscode-server）场景

扩展声明 `extensionKind: ["workspace"]`，在 Remote-SSH / Dev Containers 等场景下运行于服务器端：

1. 自动检测并安装服务器端的 dsh（`npm install -g @deepseek-ai/dsh`，要求服务器已装 Node.js 与 npm）；
2. **受管认证代理照常工作（v1.0.2 起，Issue #24）**：扩展宿主与 dsh 同机，代理在服务器回环随机端口监听；面板地址再经 `vscode.env.asExternalUri` 转发到客户端（首次转发确认允许即可），面板与 Copilot 桥接都不再停在 401；
3. dsh 以远程工作区为 cwd 启动并自动注册。

`dshPanel.url` 在「设置 → 远程」中填写**远程服务器上** DSH 的实际监听地址；如远端监听 `127.0.0.1:3999`，就填 `http://127.0.0.1:3999`。若由扩展自动启动且希望改用 `3999`，还应配置 `dshPanel.port`。VS Code 工作区设置可以覆盖远程用户设置。面板实际显示的客户端回环转发端口与远端端口不同是正常的。

**安全说明（重要）**：代理本身不做身份认证——本地场景一直如此。真远程下它意味着服务器回环上多了一个可被同机其他用户枚举到的端口，因此 v1.0.2 加了两道限制：

- 远程模式下代理只放行 **Host 等于扩展已转发给客户端的 authority** 的匿名请求，其余（无密钥 + 其它 Host）一律 403；扩展自身的请求带一次性随机密钥头；
- 提供 `dshPanel.remoteAuthProxy`（默认 `true`）开关；多用户共享服务器建议设为 `false`，此时面板回到「提示完成浏览器认证」的旧引导。

默认受管链路适用于 VS Code 提供的**私有回环转发**。若实际转发为非回环 HTTPS 域名，DSH 默认可能返回 403；扩展不会自动将该域名加入信任范围，也不会重写不匹配的 `Origin`。请使用私有回环转发（或 `ssh -L` 后在本机窗口连接），不要为排障公开端口或关闭 DSH 的安全检查。

如果 DSH 跑在另一台机器、且不是通过 VS Code Remote 连接的，可手动建隧道：`ssh -L 3080:127.0.0.1:3080 user@server`，并把 `dshPanel.autoStart` 设为 `false`。

---

## 🧭 Copilot 桥接：操作指南

### 快速上手

1. 打开 Chat 面板（`Ctrl+Alt+I`）→ 模型选择器（`Ctrl+Alt+.`）里选择 **DeepSeek Harness 下属模型**（`DSH (DeepSeek Harness)`，或任一固定的 DeepSeek 官方模型条目）；
2. 直接提问，例如「帮我分析这个项目的数据」——DSH 用其配置的模型在工作区执行任务、调用工具解题，答案**流式回写**聊天框；
3. 每个 Copilot 聊天对应一个 DSH 会话：**新聊天自动新建 DSH 会话，同一聊天内持续追问复用同一会话**；你可以在 DSH 面板里实时看到完整执行过程。

### 模型与推理档位

- **模型**：`DSH (DeepSeek Harness)` 条目默认跟随 DSH 设置里的默认模型（`agent-default-model`）；也可用 `dshPanel.chatProvider` / `dshPanel.chatModel` 指定（如 `deepseek-official` / `deepseek-flash`，需先在 DSH 设置中配置好对应 provider）。其余条目是 **DeepSeek Harness 下属模型**里的固定项——固定对应 DeepSeek 官方**现役**模型，条目名随 DeepSeek 模型更新（当前映射见下表）。
- **推理档位（reasoningEffort）**：在聊天界面的模型配置里选择（off / low / high / max，与 DSH 会话同步生效）；`dshPanel.dshReasoningEffort` 作为兜底配置。

#### 与 DeepSeek 现役模型的对应关系（1.0.0）

DeepSeek 于 2026-09-10 发布 **DeepSeek-V4.1-Flash**（原生多模态），并把旧的 V4 Flash、V4 Flash Vision Exp 两个模型**退役**为兼容路由（旧模型名仍可用，请求由 V4.1-Flash 承接、按 Flash 计价）——因此模型选择器里只保留现役条目（当前 DeepSeek Harness 下属模型）：

| VS Code 模型条目 | DSH 侧模型 id | 说明 |
| --- | --- | --- |
| `DSH (DeepSeek Harness)` | 跟随 DSH 设置 | 当前 DSH 默认即 `deepseek-flash`（V4.1-Flash） |
| `DeepSeek-V4.1-Flash (DSH)` | `deepseek-flash` | 1M 上下文、原生多模态（桥接转发当前轮图片） |
| `DeepSeek-V4-Pro (DSH)` | `deepseek-v4-pro` | DeepSeek-V4-Pro-0813 |

> DSH 的 `session.selectModel` 会校验模型是否登记在 `llm-deepseek` 配置里，未登记的 id 会报 `session/model-unavailable` 并被扩展**静默**回落成 DSH 默认模型——所以映射用的是「DSH 侧真实模型 id」而非 DeepSeek API 的兼容旧名。v0.8.48 起每次会话首次提问还会做一次漂移自检（读 DSH 的 `session/modelCatalog`），映射失配时直接弹告警而不是继续静默。
>
> 条目名与映射随 DeepSeek 模型更新：v1.0.0 之前的 `DeepSeek-V4-Flash (DSH)` / `deepseek-v4-flash-vision-exp (DSH)` 条目已移除，若旧会话/设置里仍留存这些条目 id，扩展仍会把它们解析到 `deepseek-flash`。发现下拉框里的名字与实际模型不符时，通常意味着需要升级本扩展。

### 切换模型再切回

Copilot 会话中途切到其他自定义模型问答、再切回 DSH 模型时，扩展会把「其他模型产出的中间对话」**打上产地标签补发给 DSH 会话**；DSH 自己答过的内容不会重复回传（省 token、不占上下文）——DSH 侧时间线保持完整。

### 常用命令

| 命令 | 作用 |
| --- | --- |
| `DeepSeek Harness: 重置 DSH 会话映射` | 清空「聊天 → DSH 会话」映射，下次提问创建全新 DSH 会话 |
| `DeepSeek Harness: 检查 DSH 状态` | 查看 DSH 是否可达、模型提供方是否注册、当前模型配置 |
| `DeepSeek Harness: 诊断 DSH 模型注册表` | 导出模型注册表诊断数据（排查用） |

> 取消等待不会杀掉 DSH 任务：任务会继续在 DSH 中运行，可到面板查看。

### 桥接相关配置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `dshPanel.enableDshModel` | `true` | 是否注册 DSH 聊天模型条目（关闭则桥接不生效，面板不受影响） |
| `dshPanel.chatProvider` / `dshPanel.chatModel` | 空 | `DSH (DeepSeek Harness)` 条目使用的 provider / 模型（如 `deepseek-official` / `deepseek-flash`）；留空跟随 DSH 默认 |
| `dshPanel.chatAgentPreset` | 空 | DSH 会话创建时使用的 agent 预设（如 `liangshen`）；留空=DSH 默认 |
| `dshPanel.dshReasoningEffort` | 空 | 推理档位兜底：off / low / high / max；界面选择优先 |
| `dshPanel.chatTimeoutMs` | `900000` | 单次任务最长等待毫秒数（15 分钟），超时后任务仍在 DSH 面板运行 |
| `dshPanel.chatSyncLookbackMin` | `60` | 聊天会话文件扫描窗口（分钟） |
| `dshPanel.debugModelMessages` | `false` | 调试：把 VS Code 发给模型的消息结构写入 `.dsh-debug/` |

---

## 🧩 Copilot 桥接：实现原理

整体数据流：

```
Copilot Chat（VS Code 组织好的对话）
        │  语言模型提供方协议（vscode.lm.registerLanguageModelChatProvider）
        ▼
本扩展（dsh 提供方）
  1. 滤除杂音：剥离系统提示词、工具定义、环境/上下文包裹（<prompt>/<userRequest>/<instructions>…），
     只保留真实问答与 Copilot 记忆正文
  2. 会话映射：以 Copilot 聊天的 sessionId 为键，映射到 DSH 会话（一聊天一会话）
  3. 增量同步：只把 DSH 尚未见过的内容发给 DSH（自己答过的不回传；其他模型的问答打产地标签补发）
  4. 档位同步：把界面选择的 reasoningEffort 传给 DSH（session.selectModel）
        │  session.create / session.prompt / session.history（DSH RPC）
        ▼
DSH：用自己的一套 harness（记忆 / 技能 / AGENTS.md / 工具 / agent 预设）二次组织，交给配置的模型执行
        │  会话事件流（assistant/message 的 text 块；旧版 dsh 为 assistant/chunk 的 text-delta）
        ▼
本扩展：增量流式回写 Copilot 聊天框
```

> **回答通道（v1.0.0 修复）**：dsh 0.2.x 起助手正文改为「每个 step 一条 `assistant/message`」
> 事件（正文在 `data.message.content` 的 `text` 块里，`reasoning` / `tool-call` 块不外发），
> 旧的 `assistant/chunk` 增量通道已不再发送。扩展现在两代协议都认：新协议按消息回写，
> 旧协议仍按 `text-delta` 增量回写（历史回放里只有整块 `block-end` 时用整块文本、不重复）。
> 若某一轮结束却没有任何正文，会在回答里明确提示，而不是静默空白。

要点：

- **滤除杂音**：VS Code 交给模型的每条消息可能包裹 `<instructions>`（.copilot/instructions、AGENTS.md 引用）、`<prompt>` 真实提问、`<userMemory>/<sessionMemory>` 记忆块等。扩展只提取真实提问与记忆正文——上下文组织交给 DSH 自己的 harness，避免两套 harness 互相干扰。
- **会话映射（sessionId 直接映射）**：Copilot 每个聊天在磁盘上有唯一文件 `workspaceStorage/<哈希>/chatSessions/<sessionId>.jsonl`（文件名即 sessionId）。扩展以 `m-<sessionId>` 为键建立「聊天 → DSH 会话」的一对一映射：
  - 非首轮：用「文件最后一条提问 == 当前转录的上一轮提问」认领聊天文件（上一轮必然已落盘，零竞态、零等待）；
  - 首轮：新聊天文件此刻只有元数据，直接认定「最近 60 秒内新建的空聊天文件」为当前聊天；
  - 兼容 Windows / macOS / Linux，以及 vscode-server（Remote-SSH / WSL / Dev Containers）等不同用户数据目录，并优先匹配当前工作区；
  - 兜底：请求落盘竞态等极少数情况退回首问哈希，并配合转录校验防串线。
- **增量同步（省 token）**：DSH 会话自己会回放已答内容，因此扩展只发送「最后一条 DSH 答案之后的新增内容」——连续对话时只发新提问；切走再切回时，外来问答以 `【Copilot 其他模型回答】` 标签补发。
- **干净的回写**：普通续聊发给 DSH 的 prompt 不再带 `用户：` 前缀；需要带历史上下文时才用 `【历史对话上下文】/【当前提问】` 包装。Copilot 回答也不再显示 `⏳ 已提交给 DeepSeek Harness…` 占位前缀，改用不可见产地标记。
- **图片与视觉输入**：当前用户消息里的图片（PNG/JPEG/WebP/GIF）会作为 DSH prompt 的 image part 转发，历史轮图片由 DSH 会话自行保存；旧版 DSH 不接受图片时自动回退纯文本并在回答里提示。仅发图片的提问会以 `[图片]` 占位保持会话映射。
- **失效会话恢复**：如果映射的 DSH 会话已被删除或不可用，桥接会新建一个 DSH 会话并把当前上下文回放到新会话，同时更新映射，不会让当前对话永久卡死。
- **双投递去重**：VS Code 会把同一次提问投递两次（裸提问 + 带上下文），扩展识别为同一问题后只执行一次，另一路直接回放同一份答案。
- **并发支持**：多个聊天同时使用 DSH 模型时，各聊天独立定位、独立会话、并行返回；扩展对启动探测、文件解析做了记忆化与缓存，避免并发互相拖慢。

---

## 🌱 版本状态声明

**1.0.0 起为正式版本；1.0.1 增加官网 Windows 桌面版支持；1.0.2 支持 Remote-SSH / Dev Containers；1.1.0 支持在远端面板里用本机浏览器完成 DeepSeek 账号登录；1.1.1 修复面板内复制按钮（宿主剪贴板中继）；1.1.2 支持桌面版自定义安装目录（如 E:\DSH）；1.1.3 配套插件防清理 + 文件链接 anchor 兜底**：忠实窗口（面板）与 Copilot 桥接两条能力线都已长期自用 + 回归测试覆盖，功能完整可用：

- 两条能力线：**忠实窗口**（把 DSH Web GUI 原样内嵌到侧边栏 / 编辑器标签页）与 **Copilot 桥接**（把 DSH 注册为 VS Code 聊天模型）——桥接仍在持续跟进 DeepSeek 模型与 dsh 版本演进，遇到不一致会在扩展内明确告警而不是静默降级；
- 欢迎大家在不同操作系统（Windows / macOS / Linux，以及 Remote-SSH、WSL、Dev Containers 等远程场景）中测试使用；
- 如遇问题请在 [GitHub Issues](https://github.com/Vithrive/Deepseek-Harness-for-VS-Code/issues) 提出，作者会尽快回复和改进；
- 再次强调：**Copilot 桥接不影响「忠实窗口」形态**——面板始终忠实呈现 DSH Web GUI，不对页面注入、改写或拦截任何东西，也不干涉你对 DSH 的插件开发与界面定制。（唯二的例外是两个可关闭的配套插件：修复 macOS 剪贴板快捷键的 `dsh-webview-clipboard`，以及把对话里的工作区文件链接改接到 VS Code 资源管理器的 `dsh-vscode-file-links`，两者都由本扩展随包分发、可一键关闭。）

---

## 🔧 从源码安装（开发模式）

本扩展是纯 JavaScript，不需要 npm install、不需要编译：

```bash
git clone https://github.com/Vithrive/Deepseek-Harness-for-VS-Code.git
code Deepseek-Harness-for-VS-Code
```

在 VS Code 中按 `F5` 打开扩展开发宿主窗口，在其中打开你的项目文件夹即可。自行打包安装：

```bash
npx --yes @vscode/vsce package --allow-missing-repository
code --install-extension deepseek-harness-vscode-<版本>.vsix
```

## 前置条件与已知限制

- **前置条件**：已安装 DeepSeek Harness，以下三种方式扩展都会自动识别，也可用 `dshPanel.dshCommand` 指定完整路径：① `npm install -g @deepseek-ai/dsh` 全局安装；② `npx @deepseek-ai/dsh`；③ **官网 Windows 桌面版**（v1.0.1 起自动探测其内置 CLI，无需 npm/Node）。DSH 默认响应头未设置 `X-Frame-Options` / 严格 CSP，可被 iframe 正常内嵌。
- **已知限制**：DSH 前端在 VS Code webview 多实例下退化为单例（普通浏览器多开正常，属 DSH 前端实现层面问题），因此标签页与侧边栏暂不能同时加载 DSH；扩展以「单活动视图」策略规避（打开标签页时侧边栏自动让位显示占位，关闭后自动恢复）。Remote-SSH / Dev Containers 下标签页与侧边栏的转发地址可能落到同一客户端端口（origin 相同），该隔离技巧会退化，但「单活动视图」仍然生效。
