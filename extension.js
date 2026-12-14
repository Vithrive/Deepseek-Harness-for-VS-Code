const vscode = require('vscode');
const http = require('http');
const https = require('https');
const os = require('os');
const crypto = require('crypto');
const { spawn, exec, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

const VIEW_ID = 'dsh.webview';
const DEFAULT_URL = 'http://127.0.0.1:3080';

// 当前 webview 视图引用，供“刷新”命令使用。
let activeView = null;
// 由扩展自己启动的 dsh 子进程；复用已有服务时不记录、不管理。
let managedChild = null;
// 防止多个视图实例同时触发启动。
let ensurePromise = null;
// 解析出的 dsh 启动方式：{ cmd, prefix, kind }。null 表示尚未解析或都不可用。
// 优先级：PATH 上的 dsh（npm 全局安装）→ 官网 Windows 桌面版内置 CLI → npx 缓存安装。
let dshInvocation = null;
let dshInvocationAt = 0;
// 编辑器标签页模式：当前打开的 DSH 标签页 panel（未打开时为 null）。
let activeTab = null;
// 扩展上下文（globalState 持久化会话映射）。
let gContext = null;
// dsh 语言模型提供方（模型选择器里的 DSH (DeepSeek Harness)）是否注册成功。
let dshModelProviderRegistered = false;
// dsh 0.1.2-rc 起新增 web 浏览器认证：进程启动令牌（每次重启变化，从 stdout 学习）。
let dshLaunchToken = null;
let dshLaunchTokenTarget = null;
// 受管认证代理（null = 未创建或不可用：目标非回环地址、或远程场景被配置关闭）。
let authProxy = null;
let activeProxyConfiguredToken = null;
// ensureAuthProxy 的并发去重：多个视图/API 同时触发时只创建一次。
let authProxyPromise = null;
// 老版本 dsh 不识别 --no-open 时置位（启动快速退出后自动去掉该参数重试）。
let dshNoOpenBroken = false;
// dsh 是否支持 web 浏览器认证（首次捕获 stdout 令牌行置 true；
// 确认为老版 dsh 后置 false 并持久化，启动等待逻辑据此跳过）。
let dshAuthCapable;
// 「dsh web: <url>」打印行的最后时间戳（新旧版本都打印，作为完全启动信号）。
let dshBootAnnouncedAt = 0;
// 进程内缓存的 --no-open 支持探测结果（undefined=未探测）。
let dshNoOpenSupported;
// 认证引导提示的上次弹出时间（冷却，避免反复打扰）。
let lastAuthPromptAt = 0;
// 标签页模式的重载函数（供认证引导完成后重新渲染标签页）。
let tabReloadFn = null;

/**
 * 读取配置。
 */
function cfg() {
  return vscode.workspace.getConfiguration();
}

function getConfiguredUrl() {
  const config = cfg();
  const key = 'dshPanel.url';
  const url = config.get(key, DEFAULT_URL);
  // 正常使用 VS Code 的合并值。个别远程宿主 inspect 已报告远程用户值，get 却仍返回客户端值。
  // 只修复这一回退，不覆盖工作区设置，也不把混合的 globalValue 当成远程用户值。
  if (!vscode.env?.remoteName || typeof config.inspect !== 'function') return url;
  const values = config.inspect(key);
  const remote = values?.globalRemoteValue;
  if (typeof remote !== 'string' || !remote.trim() ||
      values.workspaceValue !== undefined || values.workspaceFolderValue !== undefined ||
      values.policyValue !== undefined || (values.globalValue !== undefined && values.globalValue !== remote)) return url;
  const local = values.globalLocalValue;
  return url === (local === undefined ? DEFAULT_URL : local) ? remote : url;
}

function getUrl() {
  return splitDshTarget(getConfiguredUrl()).url;
}

// ── 配置输入净化（安全加固：以下设置项会经由 shell:true 的子进程，必须收敛到安全字符集）──
// 主机名白名单：IPv4/IPv6 字面量与域名。
const HOST_PATTERN = /^[A-Za-z0-9._:-]+$/;
// shell 元字符：出现即拒绝（cmd.exe 与 POSIX sh 都会解释）。
const SHELL_META_PATTERN = /[&|<>^%!"`;]|\r|\n/;
const DEFAULT_PORT = 3080;

function getHost() {
  const raw = String(cfg().get('dshPanel.host', '127.0.0.1') || '').trim();
  // 非法（含 shell 元字符等）一律回退默认回环地址，堵 startDsh 参数注入。
  return HOST_PATTERN.test(raw) ? raw : '127.0.0.1';
}

function getPort() {
  // 强制整数 + 端口范围校验：堵 freePort 的 shell 拼接注入与 startDsh 参数注入。
  const n = Math.floor(Number(cfg().get('dshPanel.port', DEFAULT_PORT)));
  return Number.isFinite(n) && n >= 1 && n <= 65535 ? n : DEFAULT_PORT;
}

/** 净化用户配置的命令：拒绝 shell 元字符（允许空格，Windows shell 启动前会加引号）。 */
function sanitizeCommand(cmd) {
  const s = String(cmd || '').trim();
  if (!s || SHELL_META_PATTERN.test(s)) return null;
  return s;
}

function getDshCommand() {
  // 配置了非法命令（含元字符）时回退 'dsh'，后续探测失败会自然落到桌面版/npx 兜底。
  return sanitizeCommand(cfg().get('dshPanel.dshCommand', 'dsh')) || 'dsh';
}

// ── 官网 Windows 桌面版（Electron 应用）支持 ──
// 桌面版把完整 dsh runtime 内嵌在 app.asar 里，并附带可直接调用的 CLI：
//   <安装目录>\resources\runtime\cli\bin\dsh.cmd
// 它用应用自带的 Electron 以 Node 模式跑 dsh CLI（`dsh web` 仍是 web profile），
// 所以不需要 PATH 上的 dsh，也不需要 npm / Node。桌面版自己的后端固定在
// 127.0.0.1:19387 + desktop profile，且带浏览器认证（令牌只经 Electron IPC 下发），
// 外部无法复用；因此这里走「用桌面版自带 CLI 起一个 web profile 实例」。
const DESKTOP_UNINSTALL_KEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
const DESKTOP_CLI_REL = path.join('resources', 'runtime', 'cli', 'bin', 'dsh.cmd');
// 桌面版 CLI 探测结果缓存：值为 {cmd, installDir} 或 null；正负结果都缓存 5 分钟，
// 避免面板每次刷新都去查注册表（用户装完桌面版后最多 5 分钟生效，重载窗口可立即重查）。
let desktopDshCache;
let desktopDshCacheAt = 0;
const DESKTOP_DSH_CACHE_MS = 5 * 60 * 1000;

/**
 * 执行一条命令并判断是否成功（exit code === 0）。
 * 在扩展运行的机器上执行 —— 本地场景即本机，Remote/vscode-server 场景即远程服务器。
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
/**
 * Windows 下经 cmd.exe 启动时的命令文本：含空格的单文件命令需整体加引号。
 * 官网桌面版的 CLI 路径形如
 *   C:\Users\<user>\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd
 * 含空格，不加引号会被 cmd.exe 按空格切碎。
 * @param {string} cmd
 * @returns {string}
 */
function shellCommandText(cmd) {
  return (process.platform === 'win32' && /\s/.test(cmd) && fs.existsSync(cmd)) ? '"' + cmd + '"' : cmd;
}

function runCommandOk(cmd, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    // 纵深校验（PR #12 思路）：cmd 来自 getDshCommand()（已净化），此处再拒一次。
    if (typeof cmd !== 'string' || cmd === '' || SHELL_META_PATTERN.test(cmd)) {
      resolve(false);
      return;
    }
    // 与 startDsh 同规则：含空格且确实是一个存在的文件 → 加引号；多 token 前缀 → shell 分词。
    // POSIX 上 shell:false 参数按数组直达进程（无解释器、无注入面）；
    // Windows 上 shell:true 为命中 dsh.cmd shim 所必需（Node ≥18.20 无 shell 执行
    // .cmd 会抛 EINVAL，CVE-2024-27980 防护），注入面由上方的净化+白名单收敛。
    const cmdText = shellCommandText(cmd);
    const child = spawn(cmdText, args, {
      shell: process.platform === 'win32',
      stdio: 'ignore',
      windowsHide: true
    });
    let settled = false;
    const finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
    setTimeout(() => {
      try { child.kill(); } catch (_) { /* noop */ }
      finish(false);
    }, timeoutMs);
  });
}

/**
 * 执行命令并捕获 stdout（用于探测 dsh 能力，如 `dsh web --help`）。
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<string>} stdout（失败抛错）
 */
function runCommandOutput(cmd, args, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    // 纵深校验（PR #12 思路）：同 runCommandOk。
    if (typeof cmd !== 'string' || cmd === '' || SHELL_META_PATTERN.test(cmd)) {
      reject(new Error('命令包含 shell 元字符或为空，已拒绝执行'));
      return;
    }
    if (process.platform === 'win32') {
      // Windows：dsh 为 .cmd shim，必须经 cmd.exe（无 shell 会 EINVAL/ENOENT，
      // 见 CVE-2024-27980 防护）；cmd/参数均已净化，含空格文件路径加引号。
      const quoted = shellCommandText(cmd);
      exec(`${quoted} ${args.join(' ')}`, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      }, (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ''));
      });
    } else {
      // POSIX：execFile 无 shell——参数按数组直达进程（采纳 PR #12 的第二层防御：
      // 即使净化被绕过，元字符也只是字面文件名字符，不会注入）。
      execFile(cmd, args, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 1024 * 1024
      }, (err, stdout) => {
        if (err) reject(err);
        else resolve(String(stdout || ''));
      });
    }
  });
}

/**
 * 解析 `reg query … /f "DeepSeek Harness" /d` 输出里的 InstallLocation 行。
 * 注册表写法形如 `    InstallLocation    REG_SZ    D:\Apps\DeepSeek Harness`。
 * @param {string} stdout
 * @returns {string[]}
 */
function parseRegInstallLocations(stdout) {
  const dirs = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*InstallLocation\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i.exec(line);
    if (m) dirs.push(m[1]);
  }
  return dirs;
}

/**
 * 从候选安装目录里挑出第一个带桌面版内置 CLI 的（纯函数，便于测试）。
 * @param {string[]} dirs 候选安装目录
 * @param {(p: string) => boolean} [exists] 存在性判断（测试注入）
 * @returns {{cmd: string, installDir: string} | null}
 */
function pickDesktopCli(dirs, exists = fs.existsSync) {
  const seen = new Set();
  for (const dir of dirs || []) {
    if (typeof dir !== 'string' || dir.trim() === '') continue;
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const cli = path.join(dir, DESKTOP_CLI_REL);
    if (exists(cli)) return { cmd: cli, installDir: dir };
  }
  return null;
}

/**
 * 解析 `reg query <键> /s …` 输出里出现的卸载项子键路径。
 *
 * 为什么需要它（Issue #29）：`reg query … /s /f "DeepSeek Harness" /d` 只打印
 * 「数据命中」的值行；桌面版装在自定义目录（如 E:\DSH）时，InstallLocation 的数据
 * 不含产品名，于是该行根本不会出现在输出里——旧实现只在输出里找 InstallLocation 行，
 * 就漏掉了自定义目录安装（默认安装路径本身含 "DeepSeek Harness"，所以从没暴露）。
 * 这里先取出命中的子键，再逐个 `reg query <子键>` 读全部值，与安装路径是否含产品名无关。
 * @param {string} stdout
 * @returns {string[]} 卸载项子键路径（已去重）
 */
function parseRegKeyPaths(stdout) {
  const keys = [];
  const seen = new Set();
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    if (!/^HKEY_/i.test(raw)) continue; // 值行有缩进；Root 提示行不是键路径
    const key = raw.trim();
    if (key === '' || !/\\Uninstall\\/i.test(key)) continue;
    const lower = key.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    keys.push(key);
  }
  return keys;
}

/** 取 Windows 风格路径的父目录（不依赖宿主平台的 path 实现，便于跨平台测试）。 */
function windowsDirname(p) {
  const v = String(p || '').trim().replace(/[\\/]+$/, '');
  const idx = Math.max(v.lastIndexOf('\\'), v.lastIndexOf('/'));
  return idx > 0 ? v.slice(0, idx) : v;
}

/**
 * 在 `reg query <卸载项子键>` 的完整输出里找安装目录。
 * InstallLocation 优先；缺失时从 DisplayIcon / UninstallString 的可执行文件反推
 * 目录（部分安装器版本或清理工具会删掉 InstallLocation，但这两项仍在）。
 * @param {string} stdout
 * @returns {string[]} 候选安装目录
 */
function parseRegSubkeyDirs(stdout) {
  const dirs = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*(InstallLocation|DisplayIcon|UninstallString)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i.exec(raw);
    if (!m) continue;
    const name = m[1].toLowerCase();
    const rawValue = m[2].trim();
    if (name === 'installlocation') {
      dirs.push(rawValue.replace(/^"(.*)"$/, '$1'));
      continue;
    }
    if (name === 'displayicon') {
      // DisplayIcon 形如 `E:\DSH\DeepSeek Harness.exe,0`，也见过 `"E:\DSH\x.exe",0`。
      const comma = rawValue.indexOf(',');
      let exe = (comma > 0 ? rawValue.slice(0, comma) : rawValue).trim();
      exe = exe.replace(/^"(.*)"$/, '$1').trim();
      const dir = windowsDirname(exe);
      if (dir) dirs.push(dir);
      continue;
    }
    // UninstallString 形如 `"E:\DSH\Uninstall DeepSeek Harness.exe" /currentuser /S`
    const quoted = /^"([^"]+)"/.exec(rawValue);
    const exe = quoted ? quoted[1] : rawValue.split(/\s+/)[0];
    const dir = windowsDirname(exe);
    if (dir) dirs.push(dir);
  }
  return dirs;
}

/**
 * 展开 REG_EXPAND_SZ 里的 %VAR%（如 %ProgramFiles%），否则字面路径永远不存在。
 * @param {string} value
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
function expandRegEnv(value, env) {
  const source = env || process.env;
  return String(value || '').replace(/%([^%]+)%/g, (whole, name) => {
    const hit = source[name] !== undefined ? source[name] : source[String(name).toUpperCase()];
    return typeof hit === 'string' && hit !== '' ? hit : whole;
  });
}

/**
 * 探测官网 Windows 桌面版的内置 CLI。
 * 安装位置来源：1) 注册表卸载项——优先读命中子键的 InstallLocation（覆盖自定义
 * 安装盘/目录，修复 Issue #29），缺失时用 DisplayIcon / UninstallString 反推；
 * 旧的「直接从 /f /d 输出里找 InstallLocation 行」保留作兜底（默认路径场景更快）；
 * 2) 常见默认目录兜底（注册表被清理、安装器路径变体等）。
 * @param {{run?: (cmd: string, args: string[], timeoutMs: number) => Promise<string>,
 *          exists?: (p: string) => boolean, env?: Record<string, string | undefined>,
 *          force?: boolean}} [opts] 测试注入口（run/exists/env）；force 允许非 Windows 上运行解析逻辑
 * @returns {Promise<{cmd: string, installDir: string} | null>}
 */
async function probeDesktopDshCli(opts = {}) {
  if (process.platform !== 'win32' && !opts.force) return null;
  const run = typeof opts.run === 'function' ? opts.run : runCommandOutput;
  const exists = typeof opts.exists === 'function' ? opts.exists : fs.existsSync;
  const env = opts.env || process.env;
  const dirs = [];
  const keys = [
    'HKCU\\' + DESKTOP_UNINSTALL_KEY,
    'HKLM\\' + DESKTOP_UNINSTALL_KEY,
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
  ];
  // 子键路径可能含空格（按产品名建的卸载项），作为 cmd.exe 参数时需加引号。
  const quoteArg = (s) => (/\s/.test(s) ? '"' + s + '"' : s);
  for (const key of keys) {
    let out = '';
    try {
      // /f … /d 按「数据」搜，卸载项 DisplayName 为 "DeepSeek Harness <版本>"。
      out = await run('reg', ['query', key, '/s', '/f', '"DeepSeek Harness"', '/d'], 8000);
    } catch (_) {
      continue; // 该 hive 无匹配项或无权限：继续下一个
    }
    // A) 旧解析：安装路径本身含产品名时（默认安装目录）该行会被打印，直接可用。
    dirs.push(...parseRegInstallLocations(out));
    // B) 新解析：命中的卸载项子键逐条读取全部值——自定义目录（E:\DSH）也能拿到。
    for (const subkey of parseRegKeyPaths(out).slice(0, 16)) {
      try {
        const detail = await run('reg', ['query', quoteArg(subkey)], 6000);
        dirs.push(...parseRegSubkeyDirs(detail));
      } catch (_) {
        // 子键读取失败（权限/已卸载）：跳过
      }
    }
  }
  // 2) 默认安装目录兜底（注册表被清理、安装器路径变体等）。
  const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  dirs.push(path.join(localAppData, 'Programs', 'DeepSeek Harness'));
  dirs.push(path.join(env.ProgramFiles || 'C:\\Program Files', 'DeepSeek Harness'));
  dirs.push(path.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'DeepSeek Harness'));
  return pickDesktopCli(dirs.map((dir) => (typeof dir === 'string' ? expandRegEnv(dir, env) : dir)), exists);
}

/** 定位桌面版内置 CLI（带缓存，避免面板每次刷新都查注册表）。 */
async function findDesktopDshCli() {
  if (desktopDshCache !== undefined && (Date.now() - desktopDshCacheAt) < DESKTOP_DSH_CACHE_MS) {
    return desktopDshCache;
  }
  const found = await probeDesktopDshCli();
  desktopDshCache = found;
  desktopDshCacheAt = Date.now();
  return found;
}

/**
 * 解析可用的 dsh 启动方式，按优先级返回 { cmd, prefix, kind } 或 null。
 * 1) 配置的 dsh 命令（默认 'dsh'，即 npm 全局安装、已写入 PATH）；
 * 2) 官网 Windows 桌面版内置 CLI（无需 PATH / npm / Node，桌面版自带 Electron runtime）；
 * 3) npx 缓存安装（npx 安装只缓存到 npx 目录，不写全局 PATH，
 *    此时 'dsh' 不在 PATH 里，但 'npx @deepseek-ai/dsh' 仍可运行）。
 * 探测 npx 用 --no-install：只检查本地/全局/npx 缓存，缺失时不触发下载，
 * 从而保留「完全未安装时弹出安装提示」的既有流程。
 * @param {{probe?: (cmd: string, args: string[]) => Promise<boolean>, desktop?: {cmd: string, installDir?: string} | null}} [opts]
 *   测试注入口：probe 替换命令探测，desktop 替换桌面版定位结果。
 * @returns {Promise<{cmd: string, prefix: string[], kind: string, installDir?: string} | null>}
 */
async function resolveDshInvocation(opts) {
  const probe = (opts && opts.probe) || runCommandOk;
  const cmd = getDshCommand();
  if (await probe(cmd, ['--version'])) {
    return { cmd, prefix: [], kind: 'command' };
  }
  const hasDesktopOverride = !!opts && Object.prototype.hasOwnProperty.call(opts, 'desktop');
  const desktop = hasDesktopOverride ? opts.desktop : await findDesktopDshCli();
  if (desktop) {
    if (await probe(desktop.cmd, ['--version'])) {
      console.info('[DeepSeek Harness] 使用官网 Windows 桌面版内置 dsh：' + desktop.cmd);
      return { cmd: desktop.cmd, prefix: [], kind: 'desktop', installDir: desktop.installDir };
    }
    console.warn('[DeepSeek Harness] 检测到官网桌面版，但其内置 dsh CLI 无法运行：' + desktop.cmd);
  }
  if (await probe('npx', ['--no-install', '@deepseek-ai/dsh', '--version'])) {
    return { cmd: 'npx', prefix: ['--yes', '@deepseek-ai/dsh'], kind: 'npx' };
  }
  return null;
}

/**
 * 安装 dsh（npm 全局安装）。在远程场景即在服务器上执行。
 * @returns {Promise<void>}
 */
function installDsh() {
  return new Promise((resolve, reject) => {
    exec('npm install -g @deepseek-ai/dsh', {
      timeout: 300000,
      windowsHide: true
    }, (err, _stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || '').trim() || err.message));
      } else {
        resolve();
      }
    });
  });
}

/**
 * 确保 dsh 已安装。未安装时，按配置提示用户并代为安装。
 * @returns {Promise<boolean>} 最终是否已安装可用。
 */
async function ensureDshInstalled() {
  // 已解析成功过的启动方式直接复用（15 分钟内）：避免每次提问都起子进程探测
  // dsh/npx（并发聊天时重复探测会拖慢扩展宿主、造成后一个聊天卡顿）。
  if (dshInvocation && (Date.now() - dshInvocationAt) < 15 * 60 * 1000) {
    return true;
  }
  const inv = await resolveDshInvocation();
  if (inv) {
    dshInvocation = inv;
    dshInvocationAt = Date.now();
    return true;
  }

  if (!cfg().get('dshPanel.autoInstallDsh', true)) {
    return false;
  }

  const choice = await vscode.window.showWarningMessage(
    '检测到当前环境未安装 DeepSeek Harness (dsh)，是否现在安装？',
    { modal: true },
    '安装'
  );
  if (choice !== '安装') {
    return false;
  }

  const installed = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: '正在安装 DeepSeek Harness（npm install -g @deepseek-ai/dsh）…',
    cancellable: false
  }, async () => {
    try {
      await installDsh();
      return true;
    } catch (e) {
      // 桌面版用户通常没有 Node/npm：明确给出「装桌面版」这条路，别让用户去翻日志。
      const hint = process.platform === 'win32'
        ? '（也可改用官网 Windows 桌面版，扩展会自动识别它；或在 dshPanel.dshCommand 里直接指定其 CLI 路径）'
        : '';
      vscode.window.showErrorMessage(`DeepSeek Harness 安装失败：${e.message}${hint}`);
      return false;
    }
  });

  if (!installed) {
    return false;
  }
  const after = await resolveDshInvocation();
  if (after) {
    dshInvocation = after;
    dshInvocationAt = Date.now();
    return true;
  }
  return false;
}

/**
 * 工作区目录：优先 VS Code 打开的第一个工作区文件夹，否则退回用户主目录。
 * 这就是 dsh 启动时的工作区（cwd）。
 * @returns {string}
 */
function getWorkspaceDir() {
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    return folders[0].uri.fsPath;
  }
  return os.homedir();
}

/**
 * 探测 DSH 服务是否可访问。连接成功（任意状态码）即视为已打开。
 * @param {string} url
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
function checkUrl(url, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const lib = url.startsWith('https://') ? https : http;
    const req = lib.get(url, (res) => {
      res.resume();
      resolve(true);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 向 DSH 的 /api 端点发送 JSON RPC 请求。
 * @param {string} url
 * @param {object} payload
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
function httpPostJson(url, payload, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    const lib = target.protocol === 'https:' ? https : http;
    const data = JSON.stringify(payload);
    // 远程模式下代理会拒绝无密钥请求：扩展自身的 /api 调用统一带上当前代理密钥
    // （直连 dsh 时多一个自定义头，dsh 忽略，无副作用）。
    const proxyAuth = (remoteAuthProxyKey() || {});
    const req = lib.request({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        ...proxyAuth
      }
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        let out;
        try {
          out = JSON.parse(body);
        } catch {
          out = { raw: body };
        }
        out.__httpStatus = res.statusCode;
        resolve(out);
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

/**
 * 判断是否为 VS Code 注入的"非对话"内容块（系统提示词/环境信息/上下文提醒等）。
 * @param {string} t
 * @returns {boolean}
 */
function isJunkUserText(t) {
  if (!t) return true;
  if (/^You are an expert/i.test(t)) return true; // VS Code 系统提示词（含 <instructions><skills><description> 等）
  if (t.indexOf('<instructions>') >= 0 && t.indexOf('<skills>') >= 0) return true;
  if (/^\s*<(environment_info|workspace_info|context|reminderInstructions|user_info|instructions|userMemory|sessionMemory|repoMemory)>/.test(t)) return true;
  return false;
}

/**
 * 从 <userRequest>...</userRequest> 包裹中提取真实提问；未包裹返回 null。
 * @param {string} t
 * @returns {string|null}
 */
function extractUserRequest(t) {
  let m = t.match(/<userRequest>\s*([\s\S]*?)\s*<\/userRequest>/);
  if (m) return m[1].trim();
  // VS Code 也会把真实提问包在 <prompt>…</prompt> 里（前面常跟 instructions/上下文块）
  m = t.match(/<prompt>\s*([\s\S]*?)\s*<\/prompt>/);
  return m ? m[1].trim() : null;
}

/**
 * 剥离 VS Code 注入的 Copilot instructions 前置说明与 <instructions>…</instructions> 块。
 * 这些是「上下文」不是用户提问；DSH 有自己的指令体系，不应作为对话内容回传。
 * @param {string} t
 * @returns {string}
 */
function stripCopilotContext(t) {
  let s = String(t || '');
  // 去掉 <instructions>…</instructions>（含 .copilot/instructions 附件与 AGENTS.md 等引用）
  s = s.replace(/<instructions>[\s\S]*?<\/instructions>/gi, '');
  // 去掉 VS Code 的 instructions 前置说明句（中英文变体兜底）
  s = s.replace(/when generating code, please follow these user provided coding instructions\.?/gi, '');
  s = s.replace(/you can ignore an instruction if it contradicts a system message\.?/gi, '');
  return s.trim();
}

/**
 * 把 VS Code 当前工作区注册到 DSH 的工作区列表。
 * workspace/create 是幂等的：已存在时返回现有记录，不会重复。
 * 尽力而为，失败不影响面板渲染。
 * @returns {Promise<boolean>}
 */
async function registerWorkspace() {
  if (!cfg().get('dshPanel.autoRegisterWorkspace', true)) {
    return false;
  }
  try {
    const base = await apiBase();
    const value = await dshRpc(base, 'workspace.create', { path: getWorkspaceDir() }, 8000);
    return !!value;
  } catch {
    return false;
  }
}

// =====================================================================
// dsh web 浏览器认证（dsh 0.1.2-rc 起新增）与本地受管认证代理
// ---------------------------------------------------------------------
// 新版 dsh web 每次启动都会生成一个「进程启动令牌」，并往 stdout 打印形如
//   dsh web: http://127.0.0.1:3080/?token=<64位令牌>
// 的认证链接；浏览器打开该链接时，服务器用令牌换取 `HttpOnly; SameSite=Strict`
// 的签名 Cookie（绑定请求 Host），此后所有请求凭 Cookie 通过；裸地址一律 401。
// /api 另有浏览器信任围栏：Host 必须回环（或受信）、Origin 必须与 Host 一致、
// 拒绝跨站 sec-fetch-site。
//
// webview 里 dsh 页面处于第三方 iframe 上下文，SameSite=Strict 的 Cookie 在
// 其中无法设置也无法携带，因此「iframe 直接加载 token 链接」不可靠。故改为：
// 扩展捕获 stdout 里的令牌链接，在本机回环随机端口启动「认证代理」，由代理
// 完成令牌→Cookie 换发，随后给每个转发请求注入 Cookie 与 Host。webview 与
// 扩展自身的 /api 调用全部改走代理——不关闭 dsh 任何安全机制，全程无感。
// =====================================================================

const AUTH_PROXY_STATE_KEY = 'dsh.webAuth.tokenCache';

/**
 * dshPanel.url 是否指向回环地址（以扩展宿主视角）。
 *
 * 扩展声明 `extensionKind: ["workspace"]`，所以本地 / WSL Remote / Remote-SSH /
 * Dev Containers 下扩展宿主都与 dsh 同机：只要 url 是回环地址，宿主就能直连，
 * 受管认证代理也就能建起来（代理监听宿主回环）。区别只在「客户端 webview 能否
 * 直接访问宿主的 127.0.0.1」——WSL 可以（VS Code 的 localhost 转发），真远程不行，
 * 需要 asExternalUri 把代理端口转发一次（见 toClientUrl）。
 * @returns {boolean}
 */
function isLocalLoopbackTarget() {
  try {
    const u = new URL(getUrl());
    return isLoopbackHostname(u.hostname);
  } catch {
    return false;
  }
}

/**
 * 是否处于「真远程」窗口：Remote-SSH / Dev Containers 等，客户端 webview 访问不到
 * 宿主的 127.0.0.1，必须经 asExternalUri 把端口转发到客户端。
 * WSL Remote 例外：VS Code 的 localhost 转发让 Windows 侧直达 WSL 回环，无需转发。
 * @returns {boolean}
 */
function needsPortForwarding() {
  return !!(vscode.env && vscode.env.remoteName && vscode.env.remoteName !== 'wsl');
}

/**
 * 把「扩展宿主可达的地址」转换成「客户端 webview/浏览器可达的地址」。
 * 真远程经 vscode.env.asExternalUri 建立端口转发（返回客户端本机转发地址或隧道域名），
 * 本地 / WSL 原样返回（行为不变）。
 * @param {string} url
 * @returns {Promise<{url: string, forwarded: boolean}>} forwarded=false 表示无需转发或转发失败
 */
async function toClientUrlInfo(url) {
  if (!needsPortForwarding()) return { url, forwarded: false };
  try {
    const external = await vscode.env.asExternalUri(vscode.Uri.parse(url));
    const out = external && typeof external.toString === 'function' ? external.toString() : '';
    return { url: out || url, forwarded: !!out };
  } catch (e) {
    console.warn('[DeepSeek Harness] asExternalUri 端口转发失败，退回宿主地址：' + ((e && e.message) || e));
    return { url, forwarded: false };
  }
}

/**
 * toClientUrlInfo 的简写：只要地址（转发失败时退回宿主地址）。
 * @param {string} url
 * @returns {Promise<string>}
 */
async function toClientUrl(url) {
  return (await toClientUrlInfo(url)).url;
}

/** 与 dsh 服务端一致的 Host 归一化：new URL('http://' + host).host。 */
function normAuthority(hostHeader) {
  try {
    return new URL('http://' + String(hostHeader || '')).host;
  } catch {
    return undefined;
  }
}

function isLoopbackHostname(hostname) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname);
}

/** 回环认证链接的 token 不属于服务地址，不能进入 iframe 基址、错误提示或缓存键。 */
function splitDshTarget(raw) {
  try {
    const u = new URL(raw);
    if (!['http:', 'https:'].includes(u.protocol) || !isLoopbackHostname(u.hostname) || !u.searchParams.has('token')) {
      return { url: raw, token: null };
    }
    const values = u.searchParams.getAll('token');
    const token = values.length === 1 && /^[A-Za-z0-9_.-]+$/.test(values[0]) ? values[0] : null;
    u.searchParams.delete('token');
    return { url: !u.search && !u.hash && u.pathname === '/' && !u.username && !u.password ? u.origin : u.toString(), token };
  } catch {
    return { url: raw, token: null };
  }
}

function dshAuthTargetKey(raw) {
  try {
    const u = new URL(splitDshTarget(raw).url);
    u.hash = '';
    return u.href;
  } catch { return raw; }
}

/** 排障只展示连接端点，不展示 URL 查询、路径中的认证参数或用户名。 */
function dshConnectionHint(raw) {
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '配置的 DSH 地址';
  } catch { return '配置的 DSH 地址'; }
}

function tokenForTarget(url) {
  return dshLaunchTokenTarget === dshAuthTargetKey(url) ? dshLaunchToken : null;
}

/** 从认证链接或裸令牌字符串中提取 token 参数值。 */
function extractTokenParam(input) {
  const s = String(input || '').trim();
  if (/^[A-Za-z0-9_.\-]{16,}$/.test(s)) return s; // 本身就是令牌
  const m = s.match(/[?&]token=([A-Za-z0-9_.\-]+)/);
  return m ? m[1] : null;
}

/**
 * 学习/更新 dsh 启动令牌（来自 stdout 行或用户粘贴的认证链接）。
 * 更新后立即为代理的本机来源（127.0.0.1 / localhost）静默换发 Cookie，
 * 并把令牌缓存进 globalState，供其他 VS Code 窗口 / 重载后复用（免打扰）。
 * @param {string} tokenOrUrl
 * @returns {boolean} 是否成功提取到令牌
 */
/** 记录/持久化 dsh 的 web 认证能力（true=支持，false=老版无认证）。 */
function setDshAuthCapable(value) {
  dshAuthCapable = value;
  if (gContext) {
    gContext.globalState.update('dsh.authCapable', value).then(() => {}, () => {});
  }
}

function learnDshToken(tokenOrUrl, url = getUrl()) {
  const token = extractTokenParam(tokenOrUrl);
  if (!token) return false;
  const target = dshAuthTargetKey(url);
  dshLaunchToken = token;
  dshLaunchTokenTarget = target;
  if (dshAuthCapable !== true) {
    setDshAuthCapable(true);
  }
  if (gContext) {
    gContext.globalState.update(AUTH_PROXY_STATE_KEY, {
      target,
      token: token,
      ts: Date.now()
    }).then(() => {}, () => {});
  }
  if (authProxy && dshAuthTargetKey(authProxy.target()) === target) authProxy.onToken(token);
  return true;
}

/**
 * 确保本地受管认证代理已启动（127.0.0.1 随机端口，仅本机可访问）。
 * 目标非回环地址、或真远程场景被 dshPanel.remoteAuthProxy 关闭时返回 null（维持原直连行为）。
 * @returns {Promise<object|null>}
 */
/** 当前场景是否应启用受管认证代理：回环目标；真远程还需用户未关闭 remoteAuthProxy。 */
function authProxyWanted() {
  if (!isLocalLoopbackTarget()) return false;
  if (needsPortForwarding() && !cfg().get('dshPanel.remoteAuthProxy', true)) return false;
  return true;
}

async function ensureAuthProxy() {
  if (!authProxyWanted()) {
    // 配置把代理关掉（或目标改成非回环）时，及时释放旧代理，避免残留监听。
    if (authProxy) {
      const old = authProxy;
      authProxy = null;
      authProxyPromise = null;
      await old.close().catch(() => {});
    }
    return null;
  }
  const remote = needsPortForwarding();
  if (authProxy) {
    if (authProxy.target() !== getUrl() || authProxy.remoteMode() !== remote) {
      // 目标/远程模式被改配置：旧 Cookie/令牌/来源白名单对新实例无效，整组重建。
      const old = authProxy;
      authProxy = null;
      authProxyPromise = null;
      await old.close().catch(() => {});
    } else {
      const configured = splitDshTarget(getConfiguredUrl());
      if (configured.token !== activeProxyConfiguredToken) {
        activeProxyConfiguredToken = configured.token;
        if (configured.token) authProxy.onToken(configured.token, authProxy.token());
      }
      return authProxy;
    }
  }
  if (authProxyPromise) return authProxyPromise;
  authProxyPromise = (async () => {
    let proxy;
    try {
      proxy = await createAuthProxy(getUrl(), { remote });
    } catch (e) {
      console.error('[DeepSeek Harness] 认证代理启动失败，回退直连：', e);
      return null;
    }
    authProxy = proxy;
    // 优先复用其他窗口/上次会话缓存的令牌与认证能力标记，尽量无感。
    if (gContext) {
      try {
        if (dshAuthCapable === undefined) {
          const cap = gContext.globalState.get('dsh.authCapable');
          if (typeof cap === 'boolean') dshAuthCapable = cap;
        }
      } catch { /* 忽略缓存读取失败 */ }
    }
    const url = proxy.target();
    let cachedToken = null;
    if (gContext) {
      try {
        const cache = gContext.globalState.get(AUTH_PROXY_STATE_KEY);
        if (cache && dshAuthTargetKey(cache.target) === dshAuthTargetKey(url) && typeof cache.token === 'string') {
          cachedToken = cache.token;
        }
      } catch { /* 忽略缓存读取失败 */ }
    }
    const configured = splitDshTarget(getConfiguredUrl());
    const explicitToken = dshAuthTargetKey(configured.url) === dshAuthTargetKey(url) ? configured.token : null;
    activeProxyConfiguredToken = explicitToken;
    // stdout / 用户刚粘贴的令牌优先。配置地址里若残留旧令牌，不覆盖已知可用的 Cookie。
    const learned = tokenForTarget(url);
    if (learned) proxy.onToken(learned);
    else if (explicitToken) proxy.onToken(explicitToken, cachedToken);
    else if (cachedToken) proxy.onToken(cachedToken);
    return proxy;
  })();
  const result = await authProxyPromise;
  if (result === null) authProxyPromise = null; // 失败允许下次重试
  return result;
}

/**
 * 创建认证代理 HTTP 服务器：
 * - 监听 127.0.0.1 随机端口（localhost 亦可访问，服务于标签页 origin 隔离）；
 * - 每个来源 authority（请求 Host）独立持有换取到的签名 Cookie；
 * - 转发时注入 Host 与 Cookie；遇 401 且持有令牌时自动重换并重试一次；
 * - 响应剥离 Set-Cookie（Cookie 由代理持有，不进 webview 第三方上下文）；
 * - WebSocket 升级按原头转发并双向透传（注入 Host/Cookie）。
 *
 * 远程窗口（Remote-SSH / Dev Containers）下的额外约束：代理经 asExternalUri 把端口
 * 转发给客户端后，服务器回环上就多了一个可被同机其他用户枚举到的端口。因此 remote
 * 模式会对**无密钥请求**要求 Host 属于「扩展已经转发给客户端的 authority」白名单
 * （acceptClientAuthority 登记），扩展自身的请求用 x-dsh-proxy-key 头放行；其他一律 403。
 * 本地模式保持原行为（Host 即代理自身 authority），不做额外校验。
 * @param {string} targetUrl dsh web 服务地址
 * @param {{remote?: boolean}} [options]
 * @returns {Promise<object>} 代理句柄
 */
function createAuthProxy(targetUrl, options) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const targetPort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
    const remoteMode = !!(options && options.remote);
    // 扩展自身访问代理的共享密钥（远程模式下无密钥只能靠客户端 authority 白名单）。
    const proxyKey = crypto.randomBytes(24).toString('base64url');
    // iframe 首次跨站导航的专用能力：不能仅凭 Host 或跨站请求头放行，
    // 否则任意网页都可能借代理注入的认证 Cookie 绕过 DSH 的浏览器围栏。
    const embedKey = crypto.randomBytes(32).toString('base64url');
    const embedParam = '__dsh_vscode_embed';
    const clientAuthorities = new Set(); // 已转发给客户端的 authority（远程模式白名单）
    const cookies = new Map(); // authority -> 'name=value'
    const exchanges = new Map(); // authority -> { token, promise }（同一令牌并发去重）
    let token = null;
    let port = 0;

    /** 扩展自身请求带的密钥头（本地模式同样发送，代理侧本地不校验，无副作用）。 */
    function keyHeaders() {
      return { 'x-dsh-proxy-key': proxyKey };
    }

    /** 远程模式：无密钥请求只放行已登记给客户端的 authority。 */
    function allowsRequest(req) {
      if (!remoteMode) return true;
      if (req.headers && req.headers['x-dsh-proxy-key'] === proxyKey) return true;
      const authority = normAuthority(req.headers && req.headers.host);
      return !!(authority && clientAuthorities.has(authority));
    }

    /** 为指定 authority 换发 Cookie（GET /?token=，Host 指向代理自身 authority）。 */
    function exchangeFor(authority) {
      const key = normAuthority(authority) || String(authority);
      const exchangeToken = token;
      if (!exchangeToken) return Promise.resolve(null);
      const inFlight = exchanges.get(key);
      if (inFlight && inFlight.token === exchangeToken) return inFlight.promise;
      const p = new Promise((done) => {
        const req = http.request({
          hostname: target.hostname,
          port: targetPort,
          path: '/?token=' + encodeURIComponent(exchangeToken),
          method: 'GET',
          headers: { host: key, connection: 'close', accept: '*/*' }
        }, (res) => {
          res.resume();
          let cookieValue = null;
          const setCookies = res.headers['set-cookie'];
          if (res.statusCode === 303 && Array.isArray(setCookies) && setCookies.length > 0) {
            const raw = setCookies[0];
            const eq = raw.indexOf('=');
            const semi = raw.indexOf(';');
            if (eq > 0 && (semi < 0 || semi > eq)) cookieValue = raw.slice(0, semi < 0 ? raw.length : semi).trim();
          }
          if (token !== exchangeToken) return done(null);
          if (cookieValue) cookies.set(key, cookieValue);
          done(cookieValue);
        });
        req.on('error', () => done(null));
        req.setTimeout(5000, () => req.destroy(new Error('auth exchange timeout')));
        req.end();
      }).finally(() => {
        if (exchanges.get(key)?.promise === p) exchanges.delete(key);
      });
      exchanges.set(key, { token: exchangeToken, promise: p });
      return p;
    }

    /** 令牌到位后为两个本机来源静默预换 Cookie。 */
    async function preAuth() {
      if (!token) return false;
      const [baseCookie] = await Promise.all([
        exchangeFor(`127.0.0.1:${port}`),
        exchangeFor(`localhost:${port}`)
      ]);
      return !!baseCookie;
    }

    /** 无 Cookie 时的鉴权探测：直接访问上游首页的状态码（401 = 需认证）。 */
    function probeIndexStatus(timeoutMs = 4000) {
      return new Promise((done) => {
        try {
          const req = http.request({
            hostname: target.hostname,
            port: targetPort,
            path: '/',
            method: 'GET',
            headers: { accept: '*/*' }
          }, (res) => {
            res.resume();
            done(res.statusCode || 0);
          });
          req.on('error', () => done(0));
          req.setTimeout(timeoutMs, () => { req.destroy(); done(0); });
          req.end();
        } catch {
          done(0);
        }
      });
    }

    /** 端到端自检：请求代理自身首页（走完整转发链），200 即「webview 可用」。 */
    function probeSelf(timeoutMs = 2500) {
      return new Promise((done) => {
        try {
          const req = http.get({
            host: '127.0.0.1',
            port,
            path: '/',
            headers: keyHeaders(),
            agent: new http.Agent({ keepAlive: false })
          }, (res) => {
            res.resume();
            done(res.statusCode || 0);
          });
          req.on('error', () => done(0));
          req.setTimeout(timeoutMs, () => { req.destroy(); done(0); });
        } catch {
          done(0);
        }
      });
    }

    /** 只有持有随机能力的 iframe 导航可移除跨站标记；其余请求保留上游围栏。 */
    function embedNavigation(req) {
      let url;
      try { url = new URL(req.url, 'http://proxy.invalid'); } catch { return { allowed: false, hasParam: false, path: req.url }; }
      const keys = url.searchParams.getAll(embedParam);
      if (!keys.length) return { allowed: false, hasParam: false, path: req.url };
      url.searchParams.delete(embedParam); // 能力不能泄漏到上游 DSH 或其访问日志
      const supplied = Buffer.from(keys[0]);
      const expected = Buffer.from(embedKey);
      const authority = normAuthority(req.headers.host);
      const validAuthority = remoteMode ? clientAuthorities.has(authority)
        : authority === `127.0.0.1:${port}` || authority === `localhost:${port}`;
      const panelDocument = validAuthority && url.pathname === '/' && keys.length === 1
        && supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected)
        && req.method === 'GET' && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'iframe';
      const allowed = panelDocument && req.headers['sec-fetch-site'] === 'cross-site';
      return { allowed, panelDocument, hasParam: true, path: url.pathname + url.search };
    }

    /** 清理 hop-by-hop 头，注入 Host/Cookie 后转发。 */
    function buildForwardHeaders(req, authority, cookieValue, embedAllowed) {
      const headers = { ...req.headers };
      delete headers.host;
      delete headers.cookie;
      if (embedAllowed) delete headers['sec-fetch-site'];
      for (const h of ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade']) {
        delete headers[h];
      }
      headers.host = authority;
      if (cookieValue) headers.cookie = cookieValue;
      return headers;
    }

    /** 普通 HTTP 转发（含 401 自动重换重试一次）。 */
    async function forward(req, res) {
      const authority = normAuthority(req.headers.host) || `127.0.0.1:${port}`;
      const embed = embedNavigation(req);
      let cookie = cookies.get(authority) || null;
      if (!cookie && token) cookie = await exchangeFor(authority);
      let status = await attempt(cookie);
      if (status === 401 && token) {
        const fresh = await exchangeFor(authority);
        if (fresh && fresh !== cookie) status = await attempt(fresh);
      }
      // 上游 401 在第一次转发时被截获以重试；最终仍失败必须结束响应，否则面板一直空白。
      if (status === 401 && !res.headersSent) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        res.end('DeepSeek Harness：认证已失效或尚未完成（HTTP 401）。请刷新面板并粘贴当前实例的认证链接；无需重启服务。');
      }
      return status;

      function attempt(cookieValue) {
        return new Promise((done) => {
          let settled = false;
          const finish = (v) => { if (!settled) { settled = true; done(v); } };
          let upstream;
          try {
            upstream = http.request({
              hostname: target.hostname,
              port: targetPort,
              path: embed.path,
              method: req.method,
              headers: buildForwardHeaders(req, authority, cookieValue, embed.allowed)
            }, (ures) => {
              if (ures.statusCode === 401) {
                // 只淘汰刚被拒绝的 Cookie，不覆盖并发请求刚换发的新 Cookie。
                if (cookieValue && cookies.get(authority) === cookieValue) cookies.delete(authority);
                ures.resume();
                finish(401);
                return;
              }
              if (ures.statusCode === 403 && embed.panelDocument) {
                // 不修改 Host / Origin 信任规则；只向本扩展授权的主页面解释真实上游拒绝。
                ures.resume();
                res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
                res.end('DeepSeek Harness：DSH 拒绝了面板请求（HTTP 403）。' + (remoteMode
                  ? '请核对 Remote 设置中的 DSH 地址、实际监听端口及 VS Code 的私有回环端口转发；不要关闭 DSH 的来源校验。'
                  : '请核对 DSH 地址和版本，再刷新面板。'));
                finish(403);
                return;
              }
              const outHeaders = { ...ures.headers };
              delete outHeaders['set-cookie'];
              delete outHeaders['transfer-encoding'];
              delete outHeaders['connection'];
              // 文档 URL 含能力值，不允许导航到其他站点时作为 Referer 泄漏。
              if (embed.hasParam) {
                outHeaders['referrer-policy'] = 'no-referrer';
                outHeaders['cache-control'] = 'no-store';
              }
              res.writeHead(ures.statusCode || 502, outHeaders);
              ures.pipe(res);
              ures.on('end', () => finish(ures.statusCode || 0));
              ures.on('error', () => finish(ures.statusCode || 0));
            });
          } catch {
            finish(0);
            return;
          }
          upstream.on('error', () => {
            if (!res.headersSent) {
              res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            }
            try { res.end('DeepSeek Harness 代理：上游 dsh 连接失败'); } catch { /* noop */ }
            finish(0);
          });
          req.on('error', () => { try { upstream.destroy(); } catch { /* noop */ } });
          req.pipe(upstream);
        });
      }
    }

    /** WebSocket 升级透传（注入 Host/Cookie，原始字节双向转发）。 */
    function onUpgrade(req, socket, head) {
      if (!allowsRequest(req)) {
        try {
          socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          socket.destroy();
        } catch { /* noop */ }
        return;
      }
      const authority = normAuthority(req.headers.host) || `127.0.0.1:${port}`;
      // 即使能力被错误用于 WebSocket，也不能将它转发给上游或清理跨站标记。
      const path = embedNavigation(req).path;
      const cookie = cookies.get(authority) || null;
      const headers = { ...req.headers };
      headers.host = authority;
      if (cookie) headers.cookie = cookie;
      const upstream = http.request({
        hostname: target.hostname,
        port: targetPort,
        path,
        method: req.method,
        headers
      });
      upstream.on('upgrade', (ures, usocket, uhead) => {
        try {
          const lines = [`HTTP/1.1 ${ures.statusCode} ${ures.statusMessage || ''}`.trimEnd()];
          for (const [k, v] of Object.entries(ures.headers)) {
            if (Array.isArray(v)) { for (const vv of v) lines.push(`${k}: ${vv}`); }
            else if (v !== undefined) lines.push(`${k}: ${v}`);
          }
          socket.write(lines.join('\r\n') + '\r\n\r\n');
          if (uhead && uhead.length) usocket.write(uhead);
          const cleanup = () => {
            try { socket.destroy(); } catch { /* noop */ }
            try { usocket.destroy(); } catch { /* noop */ }
          };
          socket.on('error', cleanup);
          usocket.on('error', cleanup);
          socket.on('close', cleanup);
          usocket.on('close', cleanup);
          usocket.pipe(socket);
          socket.pipe(usocket);
        } catch {
          try { socket.destroy(); } catch { /* noop */ }
        }
      });
      upstream.on('response', (ures) => {
        // 上游拒绝升级（如 401/404）：把状态原样回给客户端。
        const chunks = [];
        ures.on('data', (c) => chunks.push(c));
        ures.on('end', () => {
          try {
            socket.write(
              `HTTP/1.1 ${ures.statusCode} ${ures.statusMessage || ''}\r\n` +
              'content-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n' +
              Buffer.concat(chunks).toString('utf8')
            );
            socket.end();
          } catch {
            try { socket.destroy(); } catch { /* noop */ }
          }
        });
      });
      upstream.on('error', () => { try { socket.destroy(); } catch { /* noop */ } });
      upstream.end();
    }

    const server = http.createServer((req, res) => {
      if (!allowsRequest(req)) {
        // 远程模式：无密钥且 Host 不在客户端转发白名单（同机他人枚举到该端口的典型请求）。
        try {
          res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
          res.end('DeepSeek Harness 认证代理：拒绝未授权的来源');
        } catch { /* noop */ }
        return;
      }
      forward(req, res).catch(() => { try { res.destroy(); } catch { /* noop */ } });
    });
    server.on('upgrade', onUpgrade);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      server.removeAllListeners('error');
      server.on('error', (e) => console.error('[DeepSeek Harness] 认证代理错误：', e));
      resolve({
        target: () => targetUrl,
        port: () => port,
        remoteMode: () => remoteMode,
        baseUrl: () => `http://127.0.0.1:${port}`,
        /** 仅供受信 VS Code 面板嵌入；不要用于普通浏览器链接或日志。 */
        embedUrl: (url) => {
          const u = new URL(url);
          u.searchParams.set(embedParam, embedKey);
          return u.toString();
        },
        urlForTab: () => {
          const u = new URL(`http://127.0.0.1:${port}`);
          u.hostname = 'localhost';
          return u.toString();
        },
        hasCookieForBase: () => cookies.has(`127.0.0.1:${port}`),
        hasCookieForTab: () => cookies.has(`localhost:${port}`),
        token: () => token,
        /** 扩展自身访问代理的密钥头（远程模式下无密钥请求会被 403）。 */
        keyHeaders,
        /** 登记一个已转发给客户端的 authority（远程模式白名单，来自 asExternalUri 结果）。 */
        acceptClientAuthority: (authority) => {
          const norm = normAuthority(authority);
          if (norm) clientAuthorities.add(norm);
        },
        status: () => ({
          target: targetUrl,
          proxy: `http://127.0.0.1:${port}`,
          remoteMode,
          clientAuthorities: [...clientAuthorities],
          tokenKnown: !!token,
          authedAuthorities: [...cookies.keys()]
        }),
        /** 供「在浏览器中打开」：携带当前令牌的认证链接（真实浏览器可自行换 Cookie）。 */
        authenticatedUrl: () => {
          if (!token) return targetUrl;
          try {
            const u = new URL(targetUrl);
            u.pathname = '/';
            u.search = '';
            u.hash = '';
            u.searchParams.set('token', token);
            return u.toString();
          } catch {
            return targetUrl;
          }
        },
        onToken: (t, fallback) => {
          token = t;
          preAuth().then((authenticated) => {
            // 配置里可能残留重启前的链接。只在本次换发失败且尚无更新令牌时试缓存。
            if (!authenticated && token === t && fallback && fallback !== t) {
              token = fallback;
              return preAuth();
            }
          }).catch(() => {});
        },
        exchangeFor,
        probeIndexStatus,
        probeSelf,
        /** 等待基础来源（127.0.0.1）的 Cookie 就绪或超时；无令牌时立即返回。 */
        waitAuthed: (ms = 8000) => new Promise((done) => {
          if (!token || cookies.has(`127.0.0.1:${port}`)) { done(); return; }
          const t0 = Date.now();
          const timer = setInterval(() => {
            if (cookies.has(`127.0.0.1:${port}`) || Date.now() - t0 > ms) {
              clearInterval(timer);
              done();
            }
          }, 120);
        }),
        close: () => new Promise((done) => {
          try {
            server.close(() => done());
            setTimeout(() => done(), 1500).unref();
          } catch { done(); }
        })
      });
    });
  });
}

/** 无代理时对 dsh 首页做直接状态探测（401 = 新版需要认证，用于让引导可达）。 */
function probeDirectIndexStatus(timeoutMs = 4000) {
  return new Promise((done) => {
    try {
      const u = new URL(getUrl());
      const lib = u.protocol === 'https:' ? https : http;
      const req = lib.request({
        hostname: u.hostname,
        port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
        path: '/',
        method: 'GET',
        headers: { accept: '*/*' }
      }, (res) => {
        res.resume();
        done(res.statusCode || 0);
      });
      req.on('error', () => done(0));
      req.setTimeout(timeoutMs, () => { req.destroy(); done(0); });
      req.end();
    } catch {
      done(0);
    }
  });
}

/**
 * 为面板解析最终展示地址：
 * - 代理可用且 Cookie 就绪 → 代理地址（webview 由此获得无感认证）；
 * - 代理可用但未认证且上游 401 → { unauthorized: true }（引导接管）；
 * - 无代理（真远程/非回环）但直连探测到 401 → { unauthorized: true }（让中文引导
 *   与「在浏览器中打开（携带令牌）」可达，不再让用户面对英文 401 原文）；
 * - 其余（本地老版 dsh / 无认证远程）→ 原直连展示地址；
 * - 真远程还需要把地址经 asExternalUri 转发给客户端：转发失败时返回
 *   { forwardFailed: true, reason }，由调用方给出可读错误页而不是白屏。
 * @param {boolean} isTab 是否标签页模式
 * @returns {Promise<{displayUrl: string} | {unauthorized: true} | {forwardFailed: true, reason: string}>}
 */
async function resolvePanelTarget(isTab) {
  const proxy = await ensureAuthProxy();
  let displayUrl = null;
  let usingProxy = false;
  if (proxy) {
    await proxy.waitAuthed(8000);
    if (proxy.hasCookieForBase()) {
      displayUrl = isTab ? proxy.urlForTab() : proxy.baseUrl();
      usingProxy = true;
      // 端到端就绪确认：代理链路（注入 Cookie → 上游 → 回包）拿到 200 才交给
      // iframe，避免 dsh 半就绪（端口已监听但插件/连接未加载完）导致首次加载失败。
      const deadline = Date.now() + 6000;
      let status = 0;
      while (Date.now() < deadline) {
        status = await proxy.probeSelf(2500);
        if (status === 200) break;
        await sleep(400);
      }
      // 同地址的外部实例重启后，缓存 Cookie 可能已经失效。等待启动宽限后若仍为
      // 401，进入粘贴认证链接流程，而不是把同样无法认证的 iframe 交给面板。
      if (status === 401) return { unauthorized: true };
    }
  }
  if (!displayUrl) {
    displayUrl = isTab ? getTabDisplayUrl(getUrl()) : getUrl();
    // 无代理（非回环 / 远程代理已关闭 / 创建失败）或代理未认证：探测直连状态，
    // 401 时返回引导（老版本 dsh 无认证则照旧直连）。
    const status = proxy ? await proxy.probeIndexStatus() : await probeDirectIndexStatus();
    if (status === 401) return { unauthorized: true };
    // 非受管的部署可能对 Node 探针和浏览器采取不同策略，不以探针 403 代替实际导航。
    if (proxy && status === 403) return {
      forwardFailed: true,
      reason: 'DSH 拒绝了面板连接（HTTP 403）。请检查 DSH 的来源信任规则和转发地址；不要关闭安全检查。'
    };
  }
  // 真远程（Remote-SSH / Dev Containers）：把「宿主可达」的地址经 asExternalUri
  // 转发成「客户端可达」的地址，webview iframe 才能加载。
  const info = await toClientUrlInfo(displayUrl);
  if (needsPortForwarding() && !info.forwarded) {
    // asExternalUri 失败（端口转发被禁用/被拒）：如果继续返回宿主地址，webview 只会
    // 白屏或连接失败且没有可读原因——这里直接返回可读错误，便于用户自查。
    return {
      forwardFailed: true,
      reason: '面板地址端口转发失败：无法把服务器回环地址经 VS Code 端口转发暴露给客户端' +
        '（请确认 Remote 会话允许端口转发，或检查 remote.autoForwardPorts / 代理设置）。'
    };
  }
  const clientUrl = info.url;
  if (proxy && clientUrl !== displayUrl) {
    // 登记转发后的 authority：远程模式下代理只放行来自该 authority 的匿名请求，
    // 同机他人直接扫宿主回环端口会被 403。
    try { proxy.acceptClientAuthority(new URL(clientUrl).host); } catch { /* noop */ }
  }
  return { displayUrl: usingProxy ? proxy.embedUrl(clientUrl) : clientUrl };
}

/**
 * 认证引导（免打扰策略：仅在确认 401 且无法静默认证时触发，且带 3 分钟冷却）：
 * 优先提供不中断服务的粘贴流程；重启仍需显式选择及确认。
 * @param {boolean} isTab
 */
function maybeGuideAuth(isTab) {
  const now = Date.now();
  if (now - lastAuthPromptAt < 3 * 60 * 1000) return;
  lastAuthPromptAt = now;
  const hasProxy = !!authProxy; // 无代理 = 真远程/非回环：给浏览器认证出路
  const restartAction = '重启并接管 dsh web…';
  const actions = hasProxy
    ? ['粘贴认证链接', restartAction]
    : ['在浏览器中打开（携带令牌）', '粘贴认证链接'];
  const message = hasProxy
    ? '新版 dsh web 启用了浏览器认证，当前实例不是由本窗口启动，无法静默认证。'
    : '新版 dsh web 需要浏览器认证，当前 Remote/非回环场景无法在面板内自动代理认证。';
  vscode.window.showWarningMessage(message, ...actions).then(async (choice) => {
    if (!choice) return;
    if (choice === restartAction) {
      const confirmed = await vscode.window.showWarningMessage(
        '重启会中断正在使用此 dsh web 的浏览器、VS Code 窗口和任务。要继续吗？',
        { modal: true }, '重启'
      );
      if (confirmed !== '重启') return;
      const ok = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: '正在重启 dsh web 以完成自动认证…',
        cancellable: false
      }, async () => {
        const installed = await ensureDshInstalled();
        if (!installed) return false;
        return restartDsh();
      });
      if (ok) {
        lastAuthPromptAt = 0;
        if (isTab && tabReloadFn) tabReloadFn();
        else if (activeView) render(activeView);
      } else {
        vscode.window.showErrorMessage('dsh web 重启失败，请手动重启后重试。');
      }
    } else if (choice === '在浏览器中打开（携带令牌）') {
      await vscode.commands.executeCommand('dshPanel.openInBrowser');
      lastAuthPromptAt = 0;
      // 浏览器完成认证后，用户可手动刷新面板查看（真远程面板仍无法带 Cookie）。
    } else if (choice === '粘贴认证链接') {
      const input = await vscode.window.showInputBox({
        prompt: '粘贴 dsh web 启动时打印的认证链接（形如 http://127.0.0.1:3080/?token=…，整行粘贴即可）',
        ignoreFocusOut: true
      });
      if (input && learnDshToken(input)) {
        lastAuthPromptAt = 0;
        await (authProxy && authProxy.waitAuthed(8000));
        if (isTab && tabReloadFn) tabReloadFn();
        else if (activeView) render(activeView);
      }
    }
  });
}

/** 当前代理的密钥头；无代理时返回 null（供扩展自身的 /api 请求附加）。 */
function remoteAuthProxyKey() {
  return (authProxy && typeof authProxy.keyHeaders === 'function') ? authProxy.keyHeaders() : null;
}

/**
 * 扩展自身访问 dsh /api 的基址：代理就绪时走代理（自动带认证）。
 * 远程窗口下代理同样可用（Remote-SSH / Dev Containers 中扩展宿主与 dsh 同机），
 * 只是 iframe 侧还要把代理端口经 asExternalUri 转发给客户端（见 resolvePanelTarget）。
 */
async function apiBase() {
  if (isLocalLoopbackTarget()) {
    const proxy = await ensureAuthProxy();
    if (proxy) {
      // Cookie 可能尚未换发完成（dsh 刚启动）：短暂等待，避免打到裸地址吃 401。
      await proxy.waitAuthed(5000);
      if (proxy.hasCookieForBase()) {
        return proxy.baseUrl();
      }
    }
  }
  return getUrl().replace(/\/+$/, '');
}

/**
 * 「在浏览器中打开」的目标地址：优先携带启动令牌的认证链接（真实浏览器顶层导航
 * 可正常换取 Cookie）；真远程再经 asExternalUri 转发到客户端——否则在 Remote-SSH
 * 下打开的是**客户端本机**的 127.0.0.1:3080，而不是服务器上的 DSH。
 * @returns {Promise<string>}
 */
async function resolveBrowserUrl() {
  let url = getUrl();
  const proxy = await ensureAuthProxy();
  if (proxy && proxy.token()) {
    url = proxy.authenticatedUrl();
  } else {
    const configured = splitDshTarget(getConfiguredUrl());
    const token = tokenForTarget(url) || (dshAuthTargetKey(configured.url) === dshAuthTargetKey(url) ? configured.token : null);
    if (!token) return toClientUrl(url);
    try {
      const u = new URL(url);
      u.searchParams.set('token', token);
      url = u.toString();
    } catch { /* 保持裸地址 */ }
  }
  return toClientUrl(url);
}

/**
 * 启动 dsh web 进程。Windows 通过 shell 执行以命中 dsh.cmd shim。
 * 兼容新旧版本：--no-open 先经 `dsh web --help` 探测，老版本不支持时不传，
 * 避免未知参数导致启动失败。
 * @returns {Promise<import('child_process').ChildProcess>}
 */
async function startDsh() {
  // 使用 ensureDshInstalled 解析出的启动方式（PATH 上的 dsh / 官网桌面版内置 CLI / npx）。
  // 兜底回退到配置的命令，避免异常时序下拿到空值。
  const inv = dshInvocation || { cmd: getDshCommand(), prefix: [] };
  // host/port 均已净化（getHost 白名单 / getPort 整数），cmd 经 sanitizeCommand
  // 拒绝 shell 元字符——Semgrep detect-child-process 指示的 shell:true 在此数据流
  // 下无注入面（win32 需 shell 命中 dsh.cmd shim，POSIX 不经 shell）。
  // 纵深校验（PR #12 思路）：cmd 来自 getDshCommand()（已净化），此处再拒一次。
  if (typeof inv.cmd !== 'string' || inv.cmd === '' || SHELL_META_PATTERN.test(inv.cmd)) {
    throw new Error('dsh 命令包含 shell 元字符或为空，已拒绝启动');
  }
  const args = [
    ...inv.prefix,
    'web',
    '--host', String(getHost()),
    '--port', String(getPort())
  ];
  // dsh 0.1.2-rc 起的 web 浏览器认证由扩展自动完成（受管认证代理），
  // 默认不再弹系统浏览器；需要保留旧行为时打开 dshPanel.openSystemBrowser。
  // 老版本 dsh 不识别 --no-open：探测支持才传，探测失败按支持处理（仍有回退）。
  if (!cfg().get('dshPanel.openSystemBrowser', false) && (dshNoOpenBroken !== true)) {
    if (await dshWebSupportsNoOpen(inv)) {
      args.push('--no-open');
    }
  }
  // Windows 经 cmd.exe 启动：含空格的 cmd 需区分两种形态——
  //   a) 单个存在的可执行文件（带空格目录，含官网桌面版内置 dsh.cmd）→ 整体加引号；
  //   b) 多 token 命令行前缀（如 "node C:\x\dsh.js"）→ 原样透传由 shell 分词（≤0.8.33 行为）。
  const cmdText = shellCommandText(inv.cmd);
  const startupUrl = getUrl();
  const child = spawn(cmdText, args, {
    cwd: getWorkspaceDir(),
    shell: process.platform === 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  managedChild = child;
  attachDshOutputReader(child, startupUrl);

  child.on('error', (err) => {
    if (activeView) {
      activeView.description = '启动失败';
    }
    vscode.window.showErrorMessage(`DeepSeek Harness 启动失败: ${err.message}`);
  });
  child.on('exit', (code) => {
    if (managedChild === child) {
      managedChild = null;
    }
  });

  return child;
}

/**
 * 探测当前 dsh 的 web 子命令是否支持 --no-open（读 `dsh web --help` 输出）。
 * 结果按进程缓存；探测异常时按支持处理（保留 dshNoOpenBroken 回退兜底）。
 * @param {{cmd: string, prefix: string[]}} inv
 * @returns {Promise<boolean>}
 */
async function dshWebSupportsNoOpen(inv) {
  if (dshNoOpenSupported !== undefined) return dshNoOpenSupported;
  try {
    const out = await runCommandOutput(inv.cmd, [...inv.prefix, 'web', '--help'], 12000);
    dshNoOpenSupported = /--no-open/.test(out);
  } catch {
    dshNoOpenSupported = true;
  }
  if (dshNoOpenSupported === false) {
    dshNoOpenBroken = true; // 老版本：不再尝试该参数（等待逻辑也直接跳过认证链接等待）
  }
  return dshNoOpenSupported;
}

/**
 * 逐行读取 dsh web 的 stdout：
 * - 捕获「完全启动」信号：任何 `dsh web: <url>` 打印行（新版带 token=，
 *   老版为纯 URL，都代表 dsh 自身就绪）；
 * - 带令牌的行交给 learnDshToken（认证代理据此换发 Cookie）；
 * - 不带令牌的行说明当前 dsh 无 web 认证（老版本），记 dshAuthCapable=false。
 * stderr 仅记录日志便于排障。
 * @param {import('child_process').ChildProcess} child
 * @param {string} startupUrl 启动时的目标地址；设置变化后不把旧进程的令牌发给新目标
 */
function attachDshOutputReader(child, startupUrl) {
  let buf = '';
  const onData = (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      const m = line.match(/dsh web:\s*(\S+)/);
      if (m) {
        dshBootAnnouncedAt = Date.now();
        if (extractTokenParam(m[1])) {
          learnDshToken(m[1], startupUrl);
        } else if (dshAuthCapable !== true) {
          setDshAuthCapable(false); // 老版 dsh：URL 无 token 参数
        }
      }
      if (line.indexOf('opening the default browser') >= 0) {
        // --no-open 未生效（老版本不支持该参数等）：提示一次便于定位。
        console.warn('[DeepSeek Harness] dsh 自行打开了系统浏览器（--no-open 未生效）。' +
          '新版 dsh 由扩展自动抑制弹页；若仍弹页请检查 dshPanel.openSystemBrowser 与 dsh 配置。');
      }
    }
    if (buf.length > 64 * 1024) buf = '';
  };
  if (child.stdout) child.stdout.on('data', onData);
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8').trimEnd();
      if (s) console.error('[dsh web]', s);
    });
  }
}

/**
 * 杀掉进程树。Windows 上 spawn 走 shell 时，child.kill() 只能杀 cmd.exe，
 * 需要 taskkill /t 才能连同真正的 node 进程一起结束。
 */
function killTree(child) {
  if (!child || child.pid == null) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (_) {
      child.kill('SIGTERM');
    }
  }
}

/**
 * 确保 DSH 正在运行：检测 ->（未运行时）启动 -> 轮询等待就绪。
 * 返回是否成功就绪。
 * @returns {Promise<boolean>}
 */
async function ensureRunning() {
  const url = getUrl();
  const autoStart = cfg().get('dshPanel.autoStart', true);

  if (await checkUrl(url)) {
    return true; // 已有服务，直接复用
  }

  if (!autoStart) {
    return false;
  }

  return startDshAndWaitReady(url);
}

/**
 * 启动 dsh 并等待就绪（最多约 30 秒）。
 * 老版本 dsh 可能不识别 --no-open（启动即退出）：自动去掉该参数重试一次。
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function startDshAndWaitReady(url) {
  // 记录启动前的「启动广播」快照：dsh 完全就绪（插件/连接加载完）才会打印
  // `dsh web: <url>` 行——新版带 token=，老版为纯 URL。端口可达 ≠ 就绪，
  // 过早渲染 iframe 会让前端在半就绪服务上启动失败（表现为重启后首次
  // 加载不出来、刷新一次才好）。
  const announceBefore = dshBootAnnouncedAt;
  if (!await startDshAndAwaitPort(url)) {
    return false;
  }
  return await waitDshFullBoot(announceBefore);
}

/** 端口可达即返回（401 也算）；含「探测漏判 --no-open」时的一次去参重试。 */
async function startDshAndAwaitPort(url) {
  startDsh().catch(() => {});
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await checkUrl(url)) {
      return true;
    }
  }
  if (!dshNoOpenBroken && !cfg().get('dshPanel.openSystemBrowser', false)) {
    // 兜底：探测误判（如 --help 输出异常）导致带参启动失败，去掉参数重试一次。
    startDsh().catch(() => {});
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      if (await checkUrl(url)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 等待本次启动的 dsh 打印启动广播行（完全启动信号，新旧版本通用）。
 * - 「从不广播的安静 dsh」在 globalState 记忆（dsh.quietBoot），之后直接跳过；
 * - 广播超时的兜底：进程仍存活则放行（渲染前还有代理自检兜底），并记忆
 *   quietBoot，之后不再等待。
 * @param {number} announceBefore 启动前的广播时间戳快照
 * @returns {Promise<boolean>}
 */
async function waitDshFullBoot(announceBefore) {
  if (gContext && gContext.globalState.get('dsh.quietBoot') === true) {
    return true;
  }
  const budget = dshAuthCapable === true ? 30000 : 20000;
  const deadline = Date.now() + budget;
  while (Date.now() < deadline) {
    await sleep(250);
    if (managedChild === null) {
      return false; // 启动即退出/被杀
    }
    if (dshBootAnnouncedAt !== announceBefore) {
      // 广播到位；带令牌时认证代理已开始预换 Cookie，稍候片刻。
      await sleep(300);
      return true;
    }
  }
  if (managedChild === null) {
    return false;
  }
  // 进程存活但始终没有广播行（极老版本的安静 dsh）：记忆后不再等待。
  if (gContext) {
    gContext.globalState.update('dsh.quietBoot', true).then(() => {}, () => {});
  }
  return true;
}

/**
 * 并发去重：确保无论有多少视图同时 resolve，都只跑一次启动流程。
 */
function ensureRunningOnce() {
  if (!ensurePromise) {
    ensurePromise = ensureRunning().finally(() => {
      ensurePromise = null;
    });
  }
  return ensurePromise;
}

/**
 * 释放指定端口上监听的进程（best-effort）。
 * 用于「重启」：本窗口持有的 dsh 由 killTree 结束，这里再兜底清掉本窗口未持有的
 * dsh（外部启动 / 残留进程），确保新进程能成功绑定端口。仅在用户确认重启后调用。
 * @param {number} port
 * @returns {Promise<void>}
 */
function freePort(port) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      exec('netstat -ano -p tcp', { windowsHide: true, timeout: 10000 }, (err, stdout) => {
        if (err) { resolve(); return; }
        const pids = new Set();
        for (const line of (stdout || '').split(/\r?\n/)) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 5 &&
              parts[0].toUpperCase() === 'TCP' &&
              parts[1] && parts[1].endsWith(`:${port}`) &&
              parts[3] && parts[3].toUpperCase() === 'LISTENING' &&
              parts[4]) {
            pids.add(parts[4]);
          }
        }
        if (pids.size === 0) { resolve(); return; }
        let remaining = pids.size;
        const done = () => { if (--remaining === 0) resolve(); };
        for (const pid of pids) {
          const k = spawn('taskkill', ['/pid', pid, '/t', '/f'], { stdio: 'ignore', windowsHide: true });
          k.on('exit', done);
          k.on('error', done);
        }
      });
    } else {
      // POSIX：fuser 优先，失败退回 lsof + kill。命令本身 best-effort，忽略退出码。
      exec(`fuser -k ${port}/tcp 2>/dev/null`, { timeout: 10000 }, () => {
        exec(`lsof -ti:${port} 2>/dev/null | xargs -r kill -9 2>/dev/null`, { timeout: 10000 }, () => resolve());
      });
    }
  });
}

/**
 * 重启 dsh web：停掉当前 dsh、释放端口、重新启动并等待就绪。
 * 本窗口持有的 dsh 直接 killTree；本窗口未持有的（外部启动/残留）由 freePort 按端口释放，
 * 调用方需先征得用户确认，避免误杀其他窗口正在使用的 dsh。
 * @returns {Promise<boolean>} 是否重启成功就绪。
 */
async function restartDsh() {
  const url = getUrl();
  // 1. 结束本窗口启动的 dsh 进程树。
  if (managedChild) {
    killTree(managedChild);
    managedChild = null;
  }
  // 2. 释放端口（兜底外部启动 / 残留进程）。
  await freePort(getPort());
  // 3. 等端口真正释放（最多约 5 秒）。
  for (let i = 0; i < 10; i++) {
    await sleep(500);
    if (!(await checkUrl(url))) break;
  }
  // 4. 重新启动并等待就绪（最多约 30 秒；含 --no-open 兼容回退）。
  return startDshAndWaitReady(url);
}

/**
 * 计算 iframe 的字体缩放比例。
 * DSH 对话正文基准字号为 16px，按 editor.fontSize / 16 缩放，
 * 使面板字号跟随编辑器；编辑器字号安全夹取到 8..72，缩放夹取到 0.5..2。
 * @returns {number}
 */
function getFontScale() {
  const raw = vscode.workspace.getConfiguration('editor').get('fontSize', 16);
  const fontSize = Number(raw);
  const base = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16;
  const clamped = Math.min(72, Math.max(8, base));
  const scale = clamped / 16;
  return Math.min(2, Math.max(0.5, scale));
}

/**
 * 生成一次性 CSP nonce，用于放行内联缩放监听脚本。
 * @returns {string}
 */
function makeNonce() {
  return crypto.randomBytes(16).toString('base64');
}

function buildLoadingHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: var(--vscode-editor-font-family, -apple-system, 'Segoe UI', sans-serif);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .sub { margin-top: 8px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div style="text-align:center;">
    <div>正在启动 DeepSeek Harness…</div>
    <div class="sub">工作区：${escapeHtml(getWorkspaceDir())}</div>
  </div>
</body>
</html>`;
}

function buildErrorHtml(reason) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    font-family: var(--vscode-editor-font-family, -apple-system, 'Segoe UI', sans-serif);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-errorForeground);
    background: var(--vscode-editor-background);
  }
  .box { text-align: center; max-width: 80%; }
  .title { font-weight: 600; }
  .sub { margin-top: 8px; color: var(--vscode-descriptionForeground); word-break: break-all; }
  .hint { margin-top: 12px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div class="box">
    <div class="title">无法连接 DeepSeek Harness</div>
    <div class="sub">${escapeHtml(reason)}</div>
    <div class="hint">请确认 dsh 已安装，或点击面板顶部的“刷新”重试。</div>
    <div class="hint">如未安装 dsh 请参考：https://www.runoob.com/deepseek-harness/deepseek-harness-install.html</div>
  </div>
</body>
</html>`;
}

/**
 * 标签页模式下的侧边栏占位页：DSH 已由标签页接管，侧边栏不再重复加载，
 * 避免两个 webview 同时加载 DSH 导致插件加载互斥（DSH 前端在 webview 双实例场景的限制）。
 */
function buildSuspendedHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body { margin: 0; height: 100%; }
  body {
    display: flex; align-items: center; justify-content: center;
    font-family: var(--vscode-editor-font-family, -apple-system, 'Segoe UI', sans-serif);
    font-size: var(--vscode-editor-font-size, 13px);
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
  }
  .box { text-align: center; max-width: 80%; }
  .title { font-weight: 600; }
  .sub { margin-top: 8px; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
  <div class="box">
    <div class="title">DeepSeek Harness 已在标签页中打开</div>
    <div class="sub">关闭标签页后，本侧边栏面板会自动恢复加载。</div>
  </div>
</body>
</html>`;
}

/**
 * 把字符串编成可安全嵌入 <script> 的 JS 字面量（转义 `<`/`>`/`&` 与行分隔符，
 * 防止内容提前闭合脚本标签）。
 * @param {unknown} value
 * @returns {string}
 */
function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 生成面板 HTML：内嵌 DSH Web GUI 的 iframe + 与 DSH 页面内插件通信的中继脚本。
 * @param {string} url 显示地址（DSH Web GUI）
 * @param {number} scale 字号缩放比例
 * @param {'revealAndOpen'|'revealOnly'|'off'} [requestedFileLinkMode] 工作区文件链接接管开关
 * @returns {string}
 */
function buildIframeHtml(url, scale, requestedFileLinkMode) {
  // 解析显示地址，仅放行 http/https，并把其精确 origin 写入 frame-src，
  // 不再通配整个本机回环地址段，保持 webview 沙箱最小权限。
  // Remote 场景下 asExternalUri 可能返回带转发端口的 localhost 地址，也可能返回 HTTPS 转发域名，
  // 这里都按其实际 origin 精确放行，因此两种形式都兼容。
  let target;
  try {
    target = new URL(url);
  } catch (e) {
    throw new Error(`无法解析显示地址：${url}`);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`不允许的显示地址协议：${target.protocol}`);
  }
  const origin = target.origin; // 形如 http://127.0.0.1:3080 或 https://xxxx.example.com
  const nonce = makeNonce();
  const s = Number.isFinite(scale) ? Math.min(2, Math.max(0.5, scale)) : 1;
  // 工作区文件链接接管开关（off = 只做环境标记，不给握手回执，DSH 页面内的插件保持惰性）。
  const fileLinkMode = FILE_LINK_ACTIONS.includes(requestedFileLinkMode) && requestedFileLinkMode !== 'off' ? requestedFileLinkMode : 'off';
  // 用 CSS zoom 缩放（重新布局、按设备分辨率渲染，任意字号下清晰），
  // 不用 transform:scale（渲染后栅格化缩放，非整数倍缩放时整页模糊）。
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; frame-src ${escapeHtml(origin)}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
</head>
<body style="margin:0;padding:0;width:100vw;height:100vh;overflow:hidden;background:var(--vscode-editor-background);">
<iframe id="dsh-frame" name="${VSCODE_HOST_ID}" src="${escapeHtml(url)}"
        style="width:100%;height:100%;border:none;display:block;zoom:${s};"
        allow="clipboard-read; clipboard-write; autoplay"></iframe>
<script nonce="${nonce}">
(function () {
  var frame = document.getElementById('dsh-frame');
  var current = ${s};
  var vscode = acquireVsCodeApi();
  // 与 DSH 页面内插件 dsh-vscode-file-links 之间的协议常量：插件发消息时带
  // source = PLUGIN_ID，本 webview 回消息时带 source = HOST_ID。
  var HOST_ID = ${jsonForScript(VSCODE_HOST_ID)};
  var PLUGIN_ID = ${jsonForScript(FILE_LINK_PLUGIN_SOURCE)};
  var OPEN_PLUGIN_ID = ${jsonForScript(OPEN_EXTERNAL_PLUGIN_SOURCE)};
  var CLIPBOARD_PLUGIN_ID = ${jsonForScript(CLIPBOARD_PLUGIN_SOURCE)};
  var FRAME_ORIGIN = ${jsonForScript(origin)};
  var fileLinkMode = ${jsonForScript(fileLinkMode)};
  function frameWindow() {
    return frame && frame.contentWindow ? frame.contentWindow : null;
  }
  /** 消息是否来自本面板的 DSH iframe：origin 必须相符；source 正常为 iframe 的
   *  window，个别宿主/沙箱环境下可能为 null（此时 origin 已足以判定——本页可达的
   *  同源窗口只有 DSH iframe 本身）。 */
  function fromOurFrame(event) {
    if (event.origin !== FRAME_ORIGIN) return false;
    return event.source === null || event.source === frameWindow();
  }
  function postToFrame(payload) {
    var w = frameWindow();
    if (!w) return;
    try { w.postMessage(payload, FRAME_ORIGIN); } catch (e) { /* 页面正在切换：忽略 */ }
  }
  /** 握手回执：插件据此确认「外层是本 VS Code 面板」。fileLinks=false 表示不接管
   *  文件链接（插件保持惰性），openExternal=true 表示可以转交外链/登录链接，
   *  clipboard=true 表示可以把剪贴板写操作中继给宿主。 */
  function ackFrame() {
    postToFrame({
      source: HOST_ID,
      type: 'ack',
      fileLinks: fileLinkMode !== 'off',
      openExternal: true,
      clipboard: true,
      mode: fileLinkMode
    });
  }
  if (frame) {
    // iframe 每次加载（刷新 / 重启 dsh web）后重新握手，兼容插件先于或后于本脚本就绪。
    frame.addEventListener('load', function () {
      ackFrame();
      setTimeout(ackFrame, 600);
      setTimeout(ackFrame, 2000);
    });
  }
  function apply(scale) {
    var n = Number(scale);
    if (!isFinite(n)) return;
    n = Math.min(2, Math.max(0.5, n));
    if (n === current) return;
    current = n;
    frame.style.zoom = String(n);
  }
  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data) return;
    if (data.source === PLUGIN_ID) {
      // DSH 页面内插件发来的消息：只认自己那个 iframe、且 origin 必须是 DSH 地址。
      if (!fromOurFrame(event)) return;
      if (data.type === 'hello') {
        ackFrame();
        return;
      }
      if (data.type === 'reveal' && fileLinkMode !== 'off' && typeof data.token === 'string' && typeof data.path === 'string') {
        // 点击了工作区文件/文件夹链接：交给扩展宿主去资源管理器里定位并打开。
        vscode.postMessage({
          type: 'dsh-reveal-path',
          token: data.token.slice(0, 64),
          path: data.path.slice(0, 4096)
        });
      }
      return;
    }
    if (data.source === OPEN_PLUGIN_ID) {
      // 外链/登录链接插件：DSH 页面里的 window.open 无法真正打开浏览器窗口，
      // 由插件把 http(s) 链接转交宿主，用系统默认浏览器（Remote/WSL 下即客户端）打开。
      if (!fromOurFrame(event)) return;
      if (data.type === 'hello') {
        ackFrame();
        return;
      }
      if (data.type === 'open' && typeof data.url === 'string') {
        var link = data.url.trim();
        if (link.length > 0 && link.length <= 8192 && /^https?:\\/\\//i.test(link)) {
          vscode.postMessage({ type: 'dsh-open-link', url: link });
        }
      }
      return;
    }
    if (data.source === CLIPBOARD_PLUGIN_ID) {
      // 剪贴板兼容插件：面板 iframe 的异步 Clipboard API 被 Electron 权限处理器拒绝
      // （microsoft/vscode#182642），由插件把 writeText 的文本转交宿主写入剪贴板。
      if (!fromOurFrame(event)) return;
      if (data.type === 'hello') {
        ackFrame();
        return;
      }
      if (data.type === 'copy' && typeof data.token === 'string' && typeof data.text === 'string') {
        vscode.postMessage({
          type: 'dsh-clipboard-write',
          token: data.token.slice(0, 64),
          text: data.text.slice(0, 4 * 1024 * 1024)
        });
      }
      return;
    }
    if (data.type === 'dsh-reveal-result' && typeof data.token === 'string') {
      // 扩展宿主的处理结果：转发回 DSH 页面，由插件决定是否回放原始点击。
      postToFrame({ source: HOST_ID, type: 'reveal-result', token: data.token, ok: data.ok === true });
      return;
    }
    if (data.type === 'dsh-clipboard-result' && typeof data.token === 'string') {
      // 扩展宿主的剪贴板写入结果：转发回 DSH 页面，由插件 resolve/reject 复制 Promise。
      postToFrame({ source: HOST_ID, type: 'clipboard-result', token: data.token, ok: data.ok === true });
      return;
    }
    if (data.type === 'dsh-font-scale' && typeof data.scale === 'number') {
      apply(data.scale);
    } else if (data.type === 'dsh-open-link' && typeof data.url === 'string') {
      // DSH 页面内点击外部链接：转发给扩展宿主，用系统浏览器打开。
      var u = data.url;
      // 注意：此处必须写成 \\/\\/ —— 模板字面量会把 \/ 折叠成 /，
      // 若写成 \/\/ 则注入的脚本变成 /^https?:///i，整段内联脚本语法错误，
      // 导致 insert-selection 消息监听器注册失败（发送选中内容不生效）。
      if (/^https?:\\/\\//i.test(u)) {
        vscode.postMessage({ type: 'dsh-open-link', url: u });
      }
    } else if (data.type === 'insert-selection') {
      // 扩展宿主发来的「选中代码」：转发给 DSH iframe，由 dsh-drop-caret 插件插入对话框。
      try {
        if (!frame || !frame.contentWindow) {
          vscode.postMessage({ type: 'insert-selection-ack', status: 'no-frame' });
        } else {
          frame.contentWindow.postMessage(data, '*');
          vscode.postMessage({ type: 'insert-selection-ack', status: 'forwarded' });
        }
      } catch (e) {
        try {
          vscode.postMessage({ type: 'insert-selection-ack', status: 'error' });
        } catch (e2) { /* ignore */ }
      }
    }
  });
}());
</script>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// =====================================================================
// DSH 配套插件自动安装/管理
// 架构原因：面板把 DSH Web GUI 内嵌在跨域 iframe 中，扩展（webview 是
// iframe 的父容器）受安全隔离无法直接操作 DSH 页面内部的输入框。
// 「拖文件/文件夹/选中代码段插入对话框」必须在 DSH 页面内部由插件接收，
// 因此扩展自动在 DSH web profile 中补齐配套插件 dsh-drop-caret，
// 用户只需安装本扩展，无需手动安装 DSH 插件。
// =====================================================================
const DSH_PLUGIN_NAME = 'dsh-drop-caret';
const DSH_PLUGIN_MIN = '0.2.3';
const NPMJS_REGISTRY = 'https://registry.npmjs.org/';
// 内置分发的兼容插件（源码在 dsh-plugins/ 目录，随扩展文件直接写入 DSH web profile，
// 不经 npm）：① macOS 上 DSH 页面被跨源 iframe 内嵌时 ⌘C/⌘V/⌘X 失效；
// ② 跨平台：面板内 navigator.clipboard.writeText 被 Electron 权限处理器拒绝，
// 复制按钮静默失效——插件把写操作经宿主 vscode.env.clipboard.writeText 中继。
const CLIPBOARD_PLUGIN_NAME = 'dsh-webview-clipboard';
// 内置分发的工作区文件链接插件（源码在 dsh-plugins/ 目录，随扩展文件直接写入
// DSH web profile，不经 npm）：点对话里的工作区文件/文件夹链接时，改为在本窗口的
// VS Code 资源管理器中定位并打开。
const FILE_LINK_PLUGIN_NAME = 'dsh-vscode-file-links';
// 内置分发的外链/登录链接插件（源码在 dsh-plugins/ 目录，随扩展文件直接写入
// DSH web profile，不经 npm）：DSH 页面被跨源 iframe 内嵌时 window.open 打不开
// 浏览器窗口（DeepSeek 账号登录正是这条路径），由插件把链接交给宿主的
// vscode.env.openExternal，在客户端（如 WSL/Remote 下的 Windows 本机）浏览器打开。
const OPEN_EXTERNAL_PLUGIN_NAME = 'dsh-vscode-open-external';
// 插件源码所在目录（打包进 .vsix，运行时按单一源头读取，避免模板字面量转义问题）。
const BUNDLED_PLUGINS_DIR = 'dsh-plugins';
// DSH 页面（iframe）与 webview 之间的握手 / 转发协议标识。
const VSCODE_HOST_ID = 'dsh-vscode-host';
const FILE_LINK_PLUGIN_SOURCE = 'dsh-vscode-file-links';
const OPEN_EXTERNAL_PLUGIN_SOURCE = 'dsh-vscode-open-external';
const CLIPBOARD_PLUGIN_SOURCE = 'dsh-webview-clipboard';
// 文件链接点击行为：资源管理器定位 + 打开文件 / 仅定位 / 不接管（保持 DSH 行为）。
const FILE_LINK_ACTION_KEY = 'dshPanel.workspaceFileLinkAction';
const FILE_LINK_ACTIONS = ['revealAndOpen', 'revealOnly', 'off'];
// Copilot 桥接的「条目 ↔ DSH 在册模型」漂移自检是否已有结论（见 checkDshModelDrift）。
let dshModelDriftChecked = false;

function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function dshWebProfileDir() {
  return path.join(dshHomeDir(), 'profiles', 'web');
}

/** 简单版本比较：a >= b 返回 >=0，a < b 返回 <0。 */
function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

async function readJsonFile(file) {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

async function writeJsonFile(file, obj) {
  await fs.promises.writeFile(file, JSON.stringify(obj, null, 2) + '\n', 'utf8');
}

/**
 * 幂等：确保 profile 的 package.json 声明该插件（dependencies + dsh.profile.bundles）。
 * @param {string|null} versionSpec 依赖版本范围；传 null 表示不写入 dependencies
 *   （用于随扩展内置分发、直接落盘的插件——npm 注册表上没有该包，写进
 *   dependencies 反而会让用户后续 pnpm / dsh plugin add 解析失败）。
 */
async function ensureProfileDeclaration(profileDir, plugin, versionSpec) {
  const pkgFile = path.join(profileDir, 'package.json');
  const pkg = (await readJsonFile(pkgFile)) || { name: 'dsh-profile-web', private: true, dependencies: {}, dsh: { profile: { bundles: [] } } };
  pkg.dependencies = pkg.dependencies || {};
  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || [];
  let changed = false;
  if (versionSpec !== null && !pkg.dependencies[plugin]) {
    pkg.dependencies[plugin] = versionSpec;
    changed = true;
  }
  if (!pkg.dsh.profile.bundles.includes(plugin)) {
    pkg.dsh.profile.bundles.push(plugin);
    changed = true;
  }
  if (changed) await writeJsonFile(pkgFile, pkg);
}

/** 读取已安装插件版本；未安装返回 null。 */
async function installedPluginVersion(profileDir, plugin) {
  const pkg = await readJsonFile(path.join(profileDir, 'node_modules', plugin, 'package.json'));
  return pkg && pkg.version ? pkg.version : null;
}

/** 读取「插件包根目录」下的 package.json 版本（用于 vendor 副本）；不存在返回 null。 */
async function pluginVersionAt(dir) {
  const pkg = await readJsonFile(path.join(dir, 'package.json'));
  return pkg && pkg.version ? pkg.version : null;
}

/** 随扩展分发的内置插件在 profile 里的 vendored 副本目录名。 */
const VENDORED_PLUGINS_DIR = 'vendor';

/**
 * 内置插件在 profile package.json 里的依赖声明：`file:./vendor/<name>`。
 *
 * 为什么要写 dependencies（Issue #31）：扩展把插件直接写进 profile 的
 * node_modules，但 pnpm（`dsh plugin add/install` 的底层）会把不在 dependencies
 * 里的包当 extraneous 移到 node_modules/.ignored，dsh 启动时于是静默跳过这些
 * bundle——文件链接跳转、剪贴板中继、window.open 重定向全部悄悄失效。
 * 把插件同时写一份到 profile/vendor/ 并以 file: 依赖声明，pnpm 就会把它们当正常
 * 依赖保留并链接回 node_modules。
 * @param {string} name
 * @returns {string}
 */
function vendoredPluginSpec(name) {
  return 'file:./' + VENDORED_PLUGINS_DIR + '/' + name;
}

/**
 * 幂等写入内置插件文件：同时写 vendor/<name>（pnpm 保留的稳定副本）与
 * node_modules/<name>（dsh 立即加载用；若已被 pnpm 链接到 vendor，写入等价）。
 * @param {string} profileDir
 * @param {string} name
 * @param {Record<string, string>} files 相对路径 → 内容
 */
async function writeBundledPlugin(profileDir, name, files) {
  const bases = [
    path.join(profileDir, VENDORED_PLUGINS_DIR, name),
    path.join(profileDir, 'node_modules', name)
  ];
  for (const base of bases) {
    for (const rel of Object.keys(files)) {
      const dest = path.join(base, rel);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      await fs.promises.writeFile(dest, files[rel], 'utf8');
    }
  }
}

/**
 * 内置插件是否需要（重新）落盘：node_modules 缺失/版本不符（例如被 dsh plugin
 * 命令清理进了 .ignored），或 vendor 副本缺失/版本不符（v1.1.3 起才有的副本）。
 * @param {string} profileDir
 * @param {string} name
 * @param {string} version
 * @returns {Promise<boolean>}
 */
async function bundledPluginNeedsInstall(profileDir, name, version) {
  const installed = await installedPluginVersion(profileDir, name);
  const vendored = await pluginVersionAt(path.join(profileDir, VENDORED_PLUGINS_DIR, name));
  return installed !== version || vendored !== version;
}

/**
 * 通用：确保随扩展分发的内置插件已落盘（vendor + node_modules）并声明为
 * `file:./vendor/<name>` 依赖。
 * @param {string} profileDir
 * @param {string} name
 * @param {string} version 扩展内置版本
 * @param {() => Record<string, string>} filesGetter
 * @param {string} label 报错时给人看的插件名
 * @returns {Promise<boolean>} 本次是否发生新增/升级/修复（true 时需重启 dsh web 生效）
 */
async function ensureBundledPlugin(profileDir, name, version, filesGetter, label) {
  try {
    if (!(await bundledPluginNeedsInstall(profileDir, name, version))) {
      await ensureProfileDeclaration(profileDir, name, vendoredPluginSpec(name));
      return false;
    }
    await writeBundledPlugin(profileDir, name, filesGetter());
    await ensureProfileDeclaration(profileDir, name, vendoredPluginSpec(name));
    return true;
  } catch (e) {
    console.error(`[DeepSeek Harness] 安装内置插件 ${name} 失败：`, e);
    vscode.window.showWarningMessage(`安装 ${label} ${name} 失败：${e.message}`);
    return false;
  }
}

/** 用 npm pack 拉取插件并解压到 profile 的 node_modules（不依赖 pnpm）。 */
async function installPluginViaNpm(profileDir, plugin) {
  // 安全面守卫：plugin 仅允许内置常量（npm pack/tar 的命令拼接不做通用转义）。
  if (plugin !== DSH_PLUGIN_NAME) {
    throw new Error('installPluginViaNpm 仅支持内置插件 ' + DSH_PLUGIN_NAME);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-plugin-'));
  try {
    const packOut = await new Promise((resolve, reject) => {
      exec(
        `npm pack ${plugin} --pack-destination "${tmp}" --registry ${NPMJS_REGISTRY} --json`,
        { timeout: 180000, windowsHide: true },
        (err, stdout) => (err ? reject(new Error((stdout || '').trim() || err.message)) : resolve(stdout))
      );
    });
    const parsed = JSON.parse(packOut);
    const tarball = parsed && parsed[0] && parsed[0].filename ? parsed[0].filename : null;
    if (!tarball) throw new Error('npm pack 未能解析 tarball 文件名');
    const extractDir = path.join(tmp, 'extract');
    await fs.promises.mkdir(extractDir, { recursive: true });
    await new Promise((resolve, reject) => {
      exec(`tar -xzf "${path.join(tmp, tarball)}" -C "${extractDir}"`, { timeout: 60000, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
    });
    const pkgSrc = path.join(extractDir, 'package');
    const dest = path.join(profileDir, 'node_modules', plugin);
    await fs.promises.rm(dest, { recursive: true, force: true });
    await fs.promises.cp(pkgSrc, dest, { recursive: true });
    return true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** 尝试用官方 dsh plugin add 安装（依赖 dsh + pnpm；桌面版则用其自带 pnpm）；成功返回 true。 */
function tryDshPluginAdd(plugin) {
  // 安全面守卫：plugin 仅允许内置常量（win32 经 shell 拼接）。
  if (plugin !== DSH_PLUGIN_NAME) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    // 用已解析的启动方式（PATH 上的 dsh / 官网桌面版内置 CLI / npx）：桌面版用户
    // 没有全局 dsh，写死 'dsh.cmd' 会让配套插件永远装不上。
    const inv = dshInvocation || { cmd: process.platform === 'win32' ? 'dsh.cmd' : 'dsh', prefix: [] };
    const env = Object.assign({}, process.env, {
      // npm 全局 bin 前置，避开旧 corepack shim 干扰 pnpm
      Path: path.join(os.homedir(), 'AppData', 'Roaming', 'npm') + path.delimiter + (process.env.Path || process.env.PATH || ''),
      npm_config_registry: NPMJS_REGISTRY
    });
    const child = spawn(shellCommandText(inv.cmd), [...inv.prefix, 'plugin', '--profile', 'web', 'add', plugin], {
      stdio: 'ignore',
      env,
      windowsHide: true,
      shell: process.platform === 'win32'
    });
    let done = false;
    const finish = (ok) => {
      if (!done) {
        done = true;
        resolve(ok);
      }
    };
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
    setTimeout(() => {
      try { child.kill(); } catch (_) { /* noop */ }
      finish(false);
    }, 180000);
  });
}

/**
 * 读取随扩展分发的内置插件文件（相对路径 → 内容）。
 * 插件源码以真实文件形式放在 dsh-plugins/ 目录里（而非扩展内的模板字面量），
 * 避免正则反斜杠被模板转义折叠这类问题，也让插件可以单独语法检查。
 * @param {string} name 插件包名（= dsh-plugins/ 下的目录名）
 * @returns {Record<string, string>} 相对路径 → 文件内容
 */
function readBundledPluginFiles(name) {
  const base = path.join(__dirname, BUNDLED_PLUGINS_DIR, name);
  const rels = ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js'];
  const files = {};
  for (const rel of rels) {
    files[rel] = fs.readFileSync(path.join(base, rel), 'utf8');
  }
  return files;
}

/**
 * 内置剪贴板兼容插件 dsh-webview-clipboard 的文件清单（相对路径 → 内容）。
 *
 * 职责（v0.3.0 起）：
 * 1. **跨平台剪贴板写中继**：面板内 DSH 页面（跨源 iframe）的
 *    navigator.clipboard.writeText 被 Electron 权限处理器拒绝（只对
 *    vscode-webview:// 来源放行 clipboard-*，见 microsoft/vscode#182642），而 DSH
 *    前端的复制工具在被拒时静默返回 false → 复制按钮毫无反应。插件在宿主握手后
 *    把 writeText 经 webview 中继交给扩展宿主的 vscode.env.clipboard.writeText
 *    写入（Remote-WSL / Remote-SSH 下即客户端剪贴板），结果沿原路返回。
 * 2. **macOS 快捷键修复**（v0.2.x 既有）：与 Electron 内嵌组合时 ⌘C/⌘V/⌘X 失效，
 *    改用 document.execCommand 显式执行。
 * @returns {Record<string, string>} 相对路径 → 文件内容
 */
function clipboardPluginFiles() {
  return readBundledPluginFiles(CLIPBOARD_PLUGIN_NAME);
}

/** 内置剪贴板兼容插件的版本（以插件自己的 package.json 为单一源头）。 */
function clipboardPluginVersion() {
  try {
    return JSON.parse(clipboardPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 确保内置兼容插件 dsh-webview-clipboard 已落盘并声明（不经 npm）。
 * v1.1.3 起同时写 vendor/ 副本并声明 `file:` 依赖，避免被 `dsh plugin` 的 pnpm
 * 当成 extraneous 清理（Issue #31）。
 * @returns {Promise<boolean>} 本次是否发生新增/升级/修复（true 时需重启 dsh web 生效）。
 */
async function ensureClipboardPlugin(profileDir) {
  return ensureBundledPlugin(
    profileDir,
    CLIPBOARD_PLUGIN_NAME,
    clipboardPluginVersion(),
    clipboardPluginFiles,
    'DSH 剪贴板兼容插件'
  );
}

/**
 * 内置工作区文件链接插件 dsh-vscode-file-links 的文件清单（相对路径 → 内容）。
 * 源码以真实文件形式放在扩展的 dsh-plugins/ 目录里（而非扩展内的模板字面量），
 * 避免正则反斜杠被模板转义折叠这类问题，也让插件可以单独语法检查。
 * @returns {Record<string, string>} 相对路径 → 文件内容
 */
function fileLinkPluginFiles() {
  const base = path.join(__dirname, BUNDLED_PLUGINS_DIR, FILE_LINK_PLUGIN_NAME);
  const rels = ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js'];
  const files = {};
  for (const rel of rels) {
    files[rel] = fs.readFileSync(path.join(base, rel), 'utf8');
  }
  return files;
}

/** 内置工作区文件链接插件的版本（以插件自己的 package.json 为单一源头）。 */
function fileLinkPluginVersion() {
  try {
    return JSON.parse(fileLinkPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 确保内置插件 dsh-vscode-file-links 已落盘并声明（不经 npm）。
 * v1.1.3 起同时写 vendor/ 副本并声明 `file:` 依赖（Issue #31）。
 * @returns {Promise<boolean>} 本次是否发生新增/升级/修复（true 时需重启 dsh web 生效）。
 */
async function ensureFileLinkPlugin(profileDir) {
  return ensureBundledPlugin(
    profileDir,
    FILE_LINK_PLUGIN_NAME,
    fileLinkPluginVersion(),
    fileLinkPluginFiles,
    'DSH 工作区文件链接插件'
  );
}

/**
 * 内置外链/登录链接插件 dsh-vscode-open-external 的文件清单（相对路径 → 内容）。
 * @returns {Record<string, string>} 相对路径 → 文件内容
 */
function openExternalPluginFiles() {
  const base = path.join(__dirname, BUNDLED_PLUGINS_DIR, OPEN_EXTERNAL_PLUGIN_NAME);
  const rels = ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js'];
  const files = {};
  for (const rel of rels) {
    files[rel] = fs.readFileSync(path.join(base, rel), 'utf8');
  }
  return files;
}

/** 内置外链/登录链接插件的版本（以插件自己的 package.json 为单一源头）。 */
function openExternalPluginVersion() {
  try {
    return JSON.parse(openExternalPluginFiles()['package.json']).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * 确保内置插件 dsh-vscode-open-external 已落盘并声明（不经 npm）。
 * v1.1.3 起同时写 vendor/ 副本并声明 `file:` 依赖（Issue #31）。
 * @returns {Promise<boolean>} 本次是否发生新增/升级/修复（true 时需重启 dsh web 生效）。
 */
async function ensureOpenExternalPlugin(profileDir) {
  return ensureBundledPlugin(
    profileDir,
    OPEN_EXTERNAL_PLUGIN_NAME,
    openExternalPluginVersion(),
    openExternalPluginFiles,
    'DSH 外链打开插件'
  );
}

/**
 * 工作区文件链接的点击行为配置。
 * @returns {'revealAndOpen'|'revealOnly'|'off'}
 */
function fileLinkAction() {
  const raw = String(cfg().get(FILE_LINK_ACTION_KEY, 'revealAndOpen') || '');
  return FILE_LINK_ACTIONS.includes(raw) ? raw : 'revealAndOpen';
}

/**
 * 确保 DSH web profile 已安装并声明 dsh-drop-caret 插件。
 * @returns {Promise<boolean>} 本次是否发生了新增/升级安装（true 时通常需重启 dsh web 生效）。
 */
async function ensureDshPlugins() {
  const profileDir = dshWebProfileDir();
  try {
    const installed = await installedPluginVersion(profileDir, DSH_PLUGIN_NAME);
    await ensureProfileDeclaration(profileDir, DSH_PLUGIN_NAME, `^${DSH_PLUGIN_MIN}`);
    let changed = false;
    if (installed && compareVersions(installed, DSH_PLUGIN_MIN) >= 0) {
      // dsh-drop-caret 已满足，无需安装
    } else {
      // 未安装或版本过低：先试官方 dsh plugin add，失败回退 npm pack。
      const viaCli = await tryDshPluginAdd(DSH_PLUGIN_NAME);
      if (!viaCli) {
        await installPluginViaNpm(profileDir, DSH_PLUGIN_NAME);
      }
      await ensureProfileDeclaration(profileDir, DSH_PLUGIN_NAME, `^${DSH_PLUGIN_MIN}`);
      changed = true;
    }
    // 内置剪贴板兼容插件（文件随扩展直接写入，不走 npm）。
    // 仅在 macOS 的 VS Code webview 内嵌场景激活（DSH 页面本地判定），
    // Windows/Linux 上为惰性文件；可经 dshPanel.installClipboardPlugin 关闭。
    if (cfg().get('dshPanel.installClipboardPlugin', true)) {
      if (await ensureClipboardPlugin(profileDir)) {
        changed = true;
      }
    }
    // 内置工作区文件链接插件（文件随扩展直接写入，不走 npm）：
    // 让 DSH 对话里的工作区文件/文件夹链接改在 VS Code 资源管理器中定位并打开。
    // 配置为 off（不接管）时不安装/不更新，插件不动 DSH 既有行为。
    if (fileLinkAction() !== 'off') {
      if (await ensureFileLinkPlugin(profileDir)) {
        changed = true;
      }
    }
    // 内置外链/登录链接插件（文件随扩展直接写入，不走 npm）：
    // 面板内 window.open（典型：DeepSeek 账号登录的授权页）改为在客户端系统浏览器打开。
    // 可经 dshPanel.installOpenExternalPlugin 关闭。
    if (cfg().get('dshPanel.installOpenExternalPlugin', true)) {
      if (await ensureOpenExternalPlugin(profileDir)) {
        changed = true;
      }
    }
    return changed;
  } catch (e) {
    console.error(`[DeepSeek Harness] 自动安装 ${DSH_PLUGIN_NAME} 失败：`, e);
    vscode.window.showWarningMessage(`自动安装 DSH 插件 ${DSH_PLUGIN_NAME} 失败：${e.message}`);
    return false;
  }
}

/**
 * 规范化链接里的路径文本：去成对引号与首尾空白、反斜杠统一为 `/`、去掉 `./` 前缀。
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeLinkPath(raw) {
  let s = typeof raw === 'string' ? raw.trim() : '';
  if (s.length === 0) return '';
  if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/\\/g, '/');
  return s.replace(/^(?:\.\/)+/, '');
}

/** 是否绝对路径（POSIX /、Windows 盘符 `C:/`、UNC `//server/share`）。 */
function isAbsoluteLinkPath(p) {
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p);
}

/** 路径比较用规范形式：统一分隔符、去尾斜杠，Windows/macOS 下大小写不敏感。 */
function normalizePathForCompare(p) {
  let s = path.normalize(String(p)).replace(/\\/g, '/');
  if (process.platform === 'win32' || process.platform === 'darwin') s = s.toLowerCase();
  return s.replace(/\/+$/, '');
}

/** abs 是否位于 folder（含 folder 自身）之内。 */
function isInsideFolder(abs, folder) {
  const a = normalizePathForCompare(abs);
  const f = normalizePathForCompare(folder);
  if (f === '') return false;
  return a === f || a.startsWith(f + '/');
}

/** 由链接路径生成候选 Uri：绝对路径按原样；相对路径对每个工作区文件夹各拼一个。 */
function candidateLinkUris(p, folders) {
  const out = [];
  if (isAbsoluteLinkPath(p)) {
    try {
      out.push(vscode.Uri.file(p));
    } catch {
      // 非法路径：无候选
    }
    return out;
  }
  const segments = p.split('/').filter((s) => s !== '');
  for (const folder of folders) {
    try {
      // joinPath 会规范化 `.` / `..`，越出工作区的候选稍后被 isInsideFolder 拒掉。
      out.push(vscode.Uri.joinPath(folder.uri, ...segments));
    } catch {
      // 非法路径：跳过该候选
    }
  }
  return out;
}

/**
 * 把链接里的路径解析为「当前 VS Code 工作区内真实存在的文件/文件夹」。
 * 解析顺序：原样 → 去掉尾部行号（`:12` / `#L12`）再试；相对路径对每个工作区文件夹
 * 各拼一个候选，绝对路径按原样；候选一律要求落在某个工作区文件夹内且 stat 成功。
 * 这是「前提：VS Code 打开的工作区里包含该文件/文件夹」的落点。
 * @param {unknown} raw 链接里的路径文本
 * @returns {Promise<{uri: any, kind: 'file'|'folder'} | null>}
 */
async function resolveWorkspaceTarget(raw) {
  const folders = (vscode.workspace.workspaceFolders || []).filter((f) => f.uri && f.uri.scheme === 'file');
  if (folders.length === 0) return null;
  const cleaned = normalizeLinkPath(raw);
  if (cleaned === '' || cleaned.length > 4096 || /[\u0000-\u001f\u007f]/.test(cleaned)) return null;
  const variants = [cleaned];
  const withoutLine = cleaned.replace(/[:#]L?\d+(?:-\d+)?$/i, '');
  if (withoutLine !== cleaned && withoutLine !== '') variants.push(withoutLine);
  for (const v of variants) {
    for (const uri of candidateLinkUris(v, folders)) {
      if (!folders.some((f) => isInsideFolder(uri.fsPath, f.uri.fsPath))) continue;
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        return { uri, kind: stat.type === vscode.FileType.Directory ? 'folder' : 'file' };
      } catch {
        // 该候选不存在：试下一个
      }
    }
  }
  return null;
}

/** 把处理结果回执给 webview（由 webview 转发回 DSH 页面里的插件）。 */
function replyRevealResult(webview, token, ok) {
  if (!webview || typeof webview.postMessage !== 'function') return;
  try {
    webview.postMessage({ type: 'dsh-reveal-result', token: token, ok: ok === true });
  } catch {
    // webview 已销毁：忽略
  }
}

/** 单次中继的剪贴板文本上限（与 webview 中继、页面插件保持一致）。 */
const CLIPBOARD_TEXT_MAX = 4 * 1024 * 1024;

/**
 * 把面板内复制操作中继到 VS Code 剪贴板，并回执给 webview。
 * 面板 iframe 的异步 Clipboard API 被 Electron 权限处理器拒绝，扩展宿主的
 * vscode.env.clipboard 不受该限制；Remote-WSL / Remote-SSH 下写入的正是客户端剪贴板。
 * @param {any} [webview]
 * @param {string} token 页面插件生成的请求标识
 * @param {string} text 待写入文本
 */
function replyClipboardResult(webview, token, text) {
  const safeToken = String(token || '').slice(0, 64);
  const reply = (ok) => {
    if (!webview || typeof webview.postMessage !== 'function') return;
    try {
      webview.postMessage({ type: 'dsh-clipboard-result', token: safeToken, ok: ok === true });
    } catch {
      // webview 已销毁：忽略
    }
  };
  const value = typeof text === 'string' ? text : '';
  if (safeToken === '' || value.length === 0 || value.length > CLIPBOARD_TEXT_MAX) {
    reply(false);
    return;
  }
  const clipboard = vscode.env && vscode.env.clipboard;
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    reply(false);
    return;
  }
  Promise.resolve(clipboard.writeText(value)).then(
    () => reply(true),
    () => reply(false)
  );
}

/**
 * 处理「DSH 对话里点击工作区文件/文件夹链接」：在当前窗口的 VS Code 资源管理器中
 * 定位并打开，再把结果回执给 webview。
 *
 * 只有确认能打开（目标在当前工作区内且真实存在）才回执成功；否则回执失败，DSH 页面里
 * 的插件会回放原始点击，保持 DSH 自身行为（在 DSH 侧边栏打开）——不会出现点了没反应。
 * @param {{token?: unknown, path?: unknown}} msg
 * @param {any} webview 发起请求的 webview（侧边栏视图或编辑器标签页）
 */
async function revealWorkspaceTarget(msg, webview) {
  const token = typeof msg.token === 'string' ? msg.token.slice(0, 64) : '';
  let target = null;
  if (fileLinkAction() !== 'off') {
    target = await resolveWorkspaceTarget(msg.path);
  }
  if (!target) {
    replyRevealResult(webview, token, false);
    const shown = typeof msg.path === 'string' ? msg.path : '';
    vscode.window.setStatusBarMessage(
      'DSH 链接不在当前 VS Code 工作区内：' + (shown.length > 60 ? shown.slice(0, 57) + '…' : shown),
      4000
    );
    return;
  }
  await vscode.commands.executeCommand('revealInExplorer', target.uri);
  if (fileLinkAction() === 'revealAndOpen' && target.kind === 'file') {
    // 用 vscode.open 交给 VS Code 自己挑编辑器（文本/图片/PDF 都能打开）。
    await vscode.commands.executeCommand('vscode.open', target.uri, { preview: false, preserveFocus: false });
  }
  replyRevealResult(webview, token, true);
}

/**
 * 处理 webview 消息：DSH 页面内点击外部链接用系统浏览器打开；点击工作区文件链接在
 * VS Code 资源管理器中定位并打开；写入剪贴板（面板内复制按钮的宿主中继）；发送选中
 * 内容回执提示。侧边栏面板与编辑器标签页共用。
 * @param {any} msg
 * @param {any} [webview] 发起消息的 webview（用于回执；老调用点可省略）
 */
function handleWebviewMessage(msg, webview) {
  if (msg && msg.type === 'dsh-open-link' && typeof msg.url === 'string') {
    const u = msg.url;
    if (/^https?:\/\//i.test(u)) {
      vscode.env.openExternal(vscode.Uri.parse(u));
    }
  } else if (msg && msg.type === 'dsh-clipboard-write' && typeof msg.token === 'string' && typeof msg.text === 'string') {
    // 面板 iframe 的异步 Clipboard API 被 Electron 权限处理器拒绝（只对
    // vscode-webview:// 来源放行 clipboard-*，见 microsoft/vscode#182642），
    // 由页面内插件把 writeText 的文本中继到这里，用扩展 API 写入剪贴板
    // （Remote-WSL / Remote-SSH 下写入的正是客户端剪贴板）。
    replyClipboardResult(webview, msg.token, msg.text);
  } else if (msg && msg.type === 'dsh-reveal-path') {
    const token = typeof msg.token === 'string' ? msg.token.slice(0, 64) : '';
    revealWorkspaceTarget(msg, webview).catch(() => replyRevealResult(webview, token, false));
  } else if (msg && msg.type === 'insert-selection-ack') {
    if (msg.status === 'forwarded') {
      vscode.window.showInformationMessage('已转发到 DSH 对话框');
    } else if (msg.status === 'no-frame') {
      vscode.window.showErrorMessage('转发失败：面板未加载 DSH iframe，请点「刷新」后重试');
    } else {
      vscode.window.showErrorMessage('转发失败：未知错误');
    }
  }
}

/**
 * 标签页专用显示地址：本地场景把 host 在 127.0.0.1 与 localhost 之间互换，
 * 制造与侧边栏不同的 origin，避免两个 webview 同 origin 时 DSH 前端的插件加载互斥。
 * 仅当 host 为 127.0.0.1 或 localhost 时互换；其它地址（如远程转发域名）原样返回。
 * @param {string} displayUrl
 * @returns {string}
 */
function getTabDisplayUrl(displayUrl) {
  try {
    const u = new URL(displayUrl);
    if (u.hostname === '127.0.0.1') {
      u.hostname = 'localhost';
      return u.toString();
    }
    if (u.hostname === 'localhost') {
      u.hostname = '127.0.0.1';
      return u.toString();
    }
    return displayUrl;
  } catch {
    return displayUrl;
  }
}

/**
 * 准备面板内容 HTML：确保 dsh 已安装、配套插件在位、服务就绪，
 * 返回 iframe HTML 或错误。侧边栏视图与编辑器标签页共用。
 * @param {boolean} [isTab] 是否为标签页模式（标签页用不同 origin 以与侧边栏隔离）。
 * @returns {Promise<{ok: true, html: string} | {ok: false, kind: 'not-installed'|'unreachable'|'unloadable'|'unauthorized', reason: string}>}
 */
async function preparePanelHtml(isTab) {
  // 先确保 dsh 已安装（远程场景即在服务器上检查/安装）。
  const installed = await ensureDshInstalled();
  if (!installed) {
    return {
      ok: false,
      kind: 'not-installed',
      reason: process.platform === 'win32'
        ? '未检测到 DeepSeek Harness（npm 版 dsh 或官网 Windows 桌面版），且已取消安装。请安装后点击“刷新”。'
        : '未检测到 DeepSeek Harness (dsh)，且已取消安装。请手动安装后点击“刷新”。'
    };
  }

  // 自动确保 DSH 侧配套插件（dsh-drop-caret + 三个内置兼容插件）在位。
  // v1.1.3 起还会修复被 `dsh plugin` 命令清理进 node_modules/.ignored 的插件（Issue #31）。
  const pluginInstalled = await ensureDshPlugins();
  if (pluginInstalled && (await checkUrl(getUrl()))) {
    // 服务已在运行但插件刚装上/被修复，需重启 dsh web 才加载。
    vscode.window.showInformationMessage('已自动安装/更新或修复 DSH 配套插件（dsh-drop-caret / dsh-webview-clipboard / dsh-vscode-file-links / dsh-vscode-open-external）。这些插件可能被 dsh plugin 命令清理过（Issue #31），请点击面板顶部的「重启 dsh web」使其生效。');
  }

  const ok = await ensureRunningOnce();
  if (!ok) {
    const endpoint = dshConnectionHint(getUrl());
    return {
      ok: false,
      kind: 'unreachable',
      reason: `无法连接 ${endpoint}，且自动启动未成功（或已关闭自动启动）。` + (needsPortForwarding()
        ? '请在 VS Code 的 Remote 设置中核对 dshPanel.url 与远程 DSH 实际监听地址；若使用自动启动，也请核对 dshPanel.port。'
        : '')
    };
  }

  // 服务就绪后，尽力把 VSCode 当前工作区注册进 DSH 工作区列表（不阻塞渲染）。
  registerWorkspace().catch(() => {});
  // 解析最终展示地址：回环目标走受管认证代理（无感通过 dsh web 浏览器认证）；
  // 真远程（Remote-SSH / Dev Containers）再把地址经 asExternalUri 转发到客户端。
  const target = await resolvePanelTarget(isTab);
  if (target.forwardFailed) {
    return { ok: false, kind: 'unreachable', reason: target.reason };
  }
  if (target.unauthorized) {
    maybeGuideAuth(isTab);
    const hasProxy = !!authProxy;
    return {
      ok: false,
      kind: 'unauthorized',
      reason: hasProxy
        ? 'dsh web 新版启用了浏览器认证，当前实例不是由本窗口启动，无法静默认证。' +
          '请在通知中粘贴当前实例打印的认证链接，无需重启服务。'
        : 'dsh web 新版需要浏览器认证，当前 Remote/非回环场景无法在面板内自动代理认证。' +
          '请查看通知：在浏览器中打开携带令牌的链接完成认证，或粘贴 dsh web 打印的认证链接。'
    };
  }
  try {
    return { ok: true, html: buildIframeHtml(target.displayUrl, getFontScale(), fileLinkAction()) };
  } catch (e) {
    // 显示地址无法解析或协议不是 http/https 时，拒绝加载 iframe 并展示错误页。
    return { ok: false, kind: 'unloadable', reason: e.message };
  }
}

async function render(view) {
  // 标签页已接管 DSH 时，侧边栏不再重复加载（避免双 webview 插件加载互斥），显示占位。
  if (activeTab) {
    view.description = '在标签页中打开';
    view.webview.html = buildSuspendedHtml();
    return;
  }
  view.description = dshConnectionHint(getUrl());
  view.webview.html = buildLoadingHtml();
  let r;
  try {
    r = await preparePanelHtml(false);
  } catch {
    r = { ok: false, kind: 'unloadable', reason: '面板加载失败。请核对 DSH 地址及远程端口转发后刷新。' };
  }
  // await 期间视图可能已被关闭；只有仍是当前活动视图时才继续渲染。
  if (activeView !== view || activeTab) return;
  if (!r.ok) {
    view.description = r.kind === 'not-installed' ? '未安装 dsh' : (r.kind === 'unloadable' ? '无法加载' : '未连接');
    view.webview.html = buildErrorHtml(r.reason);
    return;
  }
  view.description = dshConnectionHint(getUrl());
  view.webview.html = r.html;
}

// dsh 0.1.2-rc 起把 /api RPC 端点从「点号」改为「命名空间/方法」斜杠规范
// （如 workspace.create → workspace/create）。这里维护新旧名字映射：
// 先请求新端点，得到 404（老版本 dsh 无此路由）时自动回退旧点号端点。
const DSH_RPC_ENDPOINT_RENAME = {
  'workspace.create': 'workspace/create',
  'session.create': 'session/create',
  'session.prompt': 'session/prompt',
  'session.selectModel': 'session/selectModel',
  'session.page': 'session/page'
};

/** 响应是否为「路由不存在」（用于新旧端点回退判断）。 */
function isRpcRouteMissing(resp) {
  return !!resp && (resp.__httpStatus === 404 || resp.raw === 'not found');
}

/**
 * 执行 DSH RPC（client-request 信封），成功返回 result.value，失败抛错。
 * 兼容两代 dsh：
 * - 新版（0.1.2-rc.x）：斜杠端点（如 workspace/create），payload 必须为
 *   「恰好一个普通对象字段」的命名参数包裹 { args: { request: <业务参数> } }；
 * - 老版本：点号端点（workspace.create），payload 即业务参数本体。
 * 先按新格式请求，路由不存在（404）时自动回退旧格式。
 * @param {string} base
 * @param {string} method
 * @param {object} payload
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
async function dshRpc(base, method, payload, timeoutMs) {
  const renamed = DSH_RPC_ENDPOINT_RENAME[method];
  const rpcId = 'dsh-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
  const attempts = [];
  if (renamed) {
    attempts.push({
      path: '/api/' + renamed,
      body: {
        type: 'client-request',
        rpcId,
        method: renamed,
        payload: { args: { request: payload } }
      }
    });
  }
  attempts.push({
    path: '/api/' + method,
    body: { type: 'client-request', rpcId, method, payload }
  });

  let resp = null;
  for (const attempt of attempts) {
    resp = await httpPostJson(base + attempt.path, attempt.body, timeoutMs || 15000);
    if (!isRpcRouteMissing(resp)) break;
  }
  const result = resp && resp.result;
  if (result && result.ok) {
    return result.value;
  }
  const err = result && result.error;
  const msg = (err && (err.message || err.code)) || ('DSH RPC 失败: ' + method);
  const error = new Error(msg);
  error.routeMissing = resp?.__httpStatus === 404;
  throw error;
}

/**
 * 拉取 DSH 会话历史（供流式回放轮询）。
 * 新版 dsh（0.1.2-rc.x）端点改名为 session/page，入参变为
 * { address: {kind:'session', sessionId}, throughSeq, maxMessages }，其中
 * throughSeq 不可超过会话当前游标（超出时网关以 "past cursor N" 或
 * "session history cut X exceeds N" 回带 N）。
 * 这里先用超大值探测游标，再按游标取尾部一页，并归一化为旧 { events: [...] }
 * 形态；老版本 dsh 回退 session.history（{sessionId}）。
 * @param {string} base
 * @param {string} sid DSH 会话 id
 * @returns {Promise<{events: any[]}>}
 */
async function fetchSessionHistory(base, sid) {
  const pagePayload = (seq, maxMessages) => ({
    address: { kind: 'session', sessionId: sid },
    throughSeq: seq,
    maxMessages
  });
  try {
    // 1) 游标探测：空会话的最新游标为 -1；非空会话 throughSeq=0 总是合法，
    //    但为了拿到“最新游标”，这里直接解析探测错误的 cursor 值更省一轮——
    //    因此先用一个必然越界的大值试探，从错误里解析当前游标。
    let cursor = -1;
    try {
      await dshRpc(base, 'session.page', pagePayload(Number.MAX_SAFE_INTEGER, 1), 15000);
      // 理论不可达（MAX_SAFE_INTEGER 必然越界）；可达时说明没有游标校验，直接按 0 取。
      cursor = 0;
    } catch (e) {
      const message = String((e && e.message) || '');
      // 0.2.2-rc.4+ 使用 "session history cut X exceeds N"；N 才是最新游标。
      const m = /past cursor (-?\d+)/.exec(message) || /session history cut -?\d+ exceeds (-?\d+)/.exec(message);
      if (!m) throw e;
      cursor = parseInt(m[1], 10);
      if (!Number.isFinite(cursor)) cursor = -1;
    }
    if (cursor < 0) {
      return { events: [] }; // 空会话
    }
    // 2) 按游标取尾部一页（从最新事件向前回溯 maxMessages 条）。
    const page = await dshRpc(base, 'session.page', pagePayload(cursor, 4000), 15000);
    const records = Array.isArray(page && page.records) ? page.records : [];
    return { events: records.map((x) => (x && x.event) ? x.event : x) };
  } catch (_) {
    // 老版本 dsh：旧端点 + 旧入参。
    const hist = await dshRpc(base, 'session.history', { sessionId: sid }, 15000);
    return hist;
  }
}


// =====================================================================
// 磁盘直读：解析 VS Code 私有的 chatSessions/*.jsonl 会话文件
// 优点：不动任何模型配置（无代理依赖），卸载扩展零残留
// =====================================================================

/**
 * 解析一个会话 .jsonl 文件，回放 kind:0/kind:2 补丁。
 * 轮次结构：{ ts, agent, model, user, assistant }
 * @param {string} filePath
 * @returns {{ sessionId: string|null, turns: any[] }}
 */
function parseChatSessionText(text) {
  const turns = [];
  let sessionId = null;
  try {
    const lines = String(text || '').split(/\r?\n/).filter(Boolean);
    let state = null;
    const seen = new Set();
    for (const line of lines) {
      let j;
      try { j = JSON.parse(line); } catch (_) { continue; }
      if (j && j.kind === 0 && j.v) {
        state = j.v;
        sessionId = (j.v && typeof j.v.sessionId === 'string') ? j.v.sessionId : null;
      }
      if (!state) continue;
      if (!Array.isArray(state.requests)) state.requests = [];
      if (j && j.kind === 2 && Array.isArray(j.k) && j.k[0] === 'requests') {
        if (j.k.length === 1 && Array.isArray(j.v)) {
          // k:["requests"] → 追加新请求
          for (const r of j.v) {
            if (r && r.requestId) state.requests.push(r);
          }
        } else if (j.k.length === 3 && typeof j.k[1] === 'number' && j.k[2] === 'response' && Array.isArray(j.v)) {
          // k:["requests",i,"response"] → 把回复补进第 i 个请求
          const idx = j.k[1];
          if (state.requests[idx]) state.requests[idx].response = j.v;
        }
      }
    }
    for (const req of state.requests || []) {
      if (!req || !req.requestId || seen.has(req.requestId)) continue;
      seen.add(req.requestId);
      const user = (req.message && (typeof req.message.text === 'string'
        ? req.message.text
        : (Array.isArray(req.message.parts)
          ? req.message.parts.map((pp) => (pp && typeof pp.text === 'string' ? pp.text : '')).join('\n')
          : ''))) || '';
      const assistant = ((req.response || [])
        .map((p) => (p && typeof p.value === 'string' ? p.value : ''))
        .filter(Boolean))
        .join('\n');
      turns.push({
        ts: typeof req.timestamp === 'number' ? req.timestamp : 0,
        agent: (req.agent && req.agent.id) || '',
        model: req.modelId || '',
        user,
        assistant
      });
    }
  } catch (e) {
    console.warn('[DeepSeek Harness] 解析会话文本失败：', e && e.message);
  }
  return { sessionId, turns };
}

/**
 * 同步解析一个会话 .jsonl 文件（读盘 + 解析）。
 * @param {string} filePath
 * @returns {{sessionId: string|null, turns: any[]}}
 */
function parseChatSessionFile(filePath) {
  try {
    return parseChatSessionText(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    console.warn('[DeepSeek Harness] 解析会话文件失败：', filePath, e && e.message);
    return { sessionId: null, turns: [] };
  }
}

/**
 * 异步 + 缓存的会话文件读取（mtime+size 不变则 10 秒内命中缓存）：
 * 并发聊天时避免每个请求重复全量读盘/解析，减少扩展宿主阻塞。
 * @param {string} file
 * @returns {Promise<{sessionId: string|null, turns: any[]}|null>}
 */
const chatFileReadCache = new Map();
async function readChatSessionCached(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return null; }
  const hit = chatFileReadCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && (Date.now() - hit.ts) < 10000) {
    return hit.value;
  }
  let text;
  try { text = await fs.promises.readFile(file, 'utf8'); } catch (_) { return null; }
  const value = parseChatSessionText(text);
  chatFileReadCache.set(file, { ts: Date.now(), mtimeMs: st.mtimeMs, size: st.size, value });
  if (chatFileReadCache.size > 40) {
    const oldest = chatFileReadCache.keys().next().value;
    if (oldest) chatFileReadCache.delete(oldest);
  }
  return value;
}

/**
 * 枚举 VS Code 用户数据目录（跨平台 + 远程）：
 * - Windows: %APPDATA%\Code\User
 * - macOS: ~/Library/Application Support/Code/User
 * - Linux 桌面: ~/.config/Code/User
 * - vscode-server（Remote-SSH / WSL / 容器）: ~/.vscode-server/data/User
 * - 旧版 vscode-remote: ~/.vscode-remote/data/User
 * 全部候选都会尝试，不存在的自动跳过（存在性由调用方检查）。
 * @returns {string[]}
 */
function chatUserDataDirs() {
  const home = os.homedir();
  const dirs = [];
  if (process.platform === 'win32') dirs.push(path.join(home, 'AppData', 'Roaming', 'Code', 'User'));
  if (process.platform === 'darwin') dirs.push(path.join(home, 'Library', 'Application Support', 'Code', 'User'));
  dirs.push(path.join(home, '.config', 'Code', 'User'));
  dirs.push(path.join(home, '.vscode-server', 'data', 'User'));
  dirs.push(path.join(home, '.vscode-remote', 'data', 'User'));
  const seen = new Set();
  return dirs.filter((d) => { if (seen.has(d)) return false; seen.add(d); return true; });
}

/**
 * 从 workspace.json 的 folder 字段提取本地路径（file:/// 与 vscode-remote:// 均支持），
 * 用于判断某个 workspaceStorage 哈希目录是否属于当前工作区。
 * @param {string} folderUri
 * @returns {string|null}
 */
function folderPathFromWorkspaceJson(folderUri) {
  if (!folderUri || typeof folderUri !== 'string') return null;
  try {
    const u = new URL(folderUri);
    let p = decodeURIComponent(u.pathname || '');
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
    return path.normalize(p);
  } catch (_) {
    return null;
  }
}

/**
 * 枚举最近修改的会话文件（工作区窗口 + 空窗口），当前工作区优先、其余工作区兜底。
 * @param {number} [lookbackMinOverride]
 * @returns {{file: string, mtimeMs: number}[]} 按（当前工作区优先 →）修改时间倒序。
 */
function listChatSessionFiles(lookbackMinOverride) {
  const out = [];
  const now = Date.now();
  const lookbackMs = ((lookbackMinOverride != null ? lookbackMinOverride : (Number(cfg().get('dshPanel.chatSyncLookbackMin', 60)) || 60))) * 60 * 1000;
  const localDir = getWorkspaceDir();
  const normLocal = (() => {
    try {
      const n = path.normalize(String(localDir || ''));
      return process.platform === 'win32' ? n.toLowerCase() : n;
    } catch (_) { return String(localDir || ''); }
  })();
  const roots = []; // { dir, pri } pri=1 当前工作区，0 其他
  for (const u of chatUserDataDirs()) {
    const ws = path.join(u, 'workspaceStorage');
    try {
      for (const d of fs.readdirSync(ws)) {
        let pri = 0;
        try {
          const wj = JSON.parse(fs.readFileSync(path.join(ws, d, 'workspace.json'), 'utf8'));
          const folder = (wj && (wj.folder || (wj.workspace && typeof wj.workspace === 'string' ? wj.workspace : null))) || null;
          const fp = folderPathFromWorkspaceJson(folder);
          if (fp) {
            const n = process.platform === 'win32' ? fp.toLowerCase() : fp;
            if (n === normLocal || n.startsWith(normLocal + path.sep) || normLocal.startsWith(n + path.sep)) pri = 1;
          }
        } catch (_) { /* workspace.json 缺失/异常则视为其他工作区 */ }
        const p = path.join(ws, d, 'chatSessions');
        if (fs.existsSync(p)) roots.push({ dir: p, pri });
      }
    } catch (_) { /* 不存在则跳过 */ }
    const empty = path.join(u, 'globalStorage', 'emptyWindowChatSessions');
    if (fs.existsSync(empty)) roots.push({ dir: empty, pri: 1 });
  }
  for (const r of roots) {
    let files = [];
    try { files = fs.readdirSync(r.dir).filter((f) => f.endsWith('.jsonl')); } catch (_) { continue; }
    for (const f of files) {
      const fp = path.join(r.dir, f);
      let st;
      try { st = fs.statSync(fp); } catch (_) { continue; }
      if (now - st.mtimeMs < lookbackMs) out.push({ file: fp, mtimeMs: st.mtimeMs, pri: r.pri });
    }
  }
  out.sort((a, b) => (b.pri - a.pri) || (b.mtimeMs - a.mtimeMs));
  return out;
}

// =====================================================================
// DSH 语言模型提供方（v0.7.0）：把 DSH 注册为 VS Code 聊天模型，
// 模型选择器中出现「DSH (DeepSeek Harness)」——选中它，VS Code 会把
// 组织好的完整对话直接交给扩展（含 VS Code 负责的 compact），
// 过滤杂音后转发 DSH 执行，流式回写。卸载扩展零残留。
// =====================================================================

const DSH_MODEL_MAP_KEY = 'dsh.modelSessions';

/**
 * 提取消息列表里第一个/最后一个/倒数第二个真实用户提问。
 * 注意：记忆块消息（【Copilot 记忆】开头）不是提问，跳过。
 */
function firstLmQuestionText(messages) {
  for (const m of messages || []) {
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (full.startsWith('用户：')) return stripAttachSuffix(full.slice(3));
  }
  return '';
}

function lastLmUserText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (full.startsWith('用户：')) return stripAttachSuffix(full.slice(3));
  }
  return '';
}

function prevLmUserText(messages) {
  let seen = 0;
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (!full.startsWith('用户：')) continue;
    const t = stripAttachSuffix(full.slice(3));
    if (!t) continue;
    seen++;
    if (seen === 2) return t;
  }
  return '';
}

function findLmUserIndex(messages, lastUserText) {
  if (!lastUserText) return -1;
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    if (role !== 1 && role !== 'user' && role !== 'User') continue;
    const full = lmMessageText(m);
    if (full.startsWith('用户：') && stripAttachSuffix(full.slice(3)) === lastUserText) return i;
  }
  return -1;
}

/**
 * 归一化聊天文件里记录的原始用户提问（去掉 <prompt>/<userRequest>/instructions 包裹），
 * 与 lmMessageText 对 VS Code 消息的清洗规则对齐。
 * @param {string} u
 * @returns {string}
 */
function normalizeFileUserText(u) {
  const raw = String(u || '').trim();
  if (!raw) return '';
  const inner = extractUserRequest(raw);
  if (inner !== null) return stripAttachSuffix(inner);
  const cleaned = stripCopilotContext(raw);
  if (!cleaned) return '';
  const inner2 = extractUserRequest(cleaned);
  if (inner2 !== null) return stripAttachSuffix(inner2);
  return stripAttachSuffix(cleaned);
}

/**
 * 定位当前 Copilot 聊天的 sessionId（聊天文件名）。
 * 主路径（零竞态）：当前请求落盘有几秒延迟，但「上一轮提问」早已落盘——
 * 用「文件最后一条提问（归一化）== 当前转录里的上一个提问（prevPrompt）」认领聊天文件；
 * 多个候选（多聊天同开、镜像聊天）时取「最后提问时间戳最大」者 = 最近活跃的那个聊天。
 * 兜底：首轮（无 prevPrompt）或历史被编辑时，轮询等当前请求落盘（文本全等 + ts 新鲜）。
 * @param {string} currentPrompt
 * @param {any[]} messages
 * @returns {Promise<string|null>}
 */
async function locateModelChatSessionId(currentPrompt, messages) {
  const q = String(currentPrompt || '').trim();
  const prevPrompt = prevLmUserText(messages);
  if (!q && !prevPrompt) return null;
  const FRESH_TURN_MS = 3 * 60 * 1000;
  const FRESH_EMPTY_MS = 60 * 1000;
  // 单次扫描：宽回看（24h）+ 最近 12 文件（当前工作区优先 + mtime 倒序）。
  // - hitPrev：文件最后一条提问（归一化）== 上一轮提问（无 ts 门控，老聊天恢复兼容）；
  // - hitCur：文件最后一条提问 == 当前提问且 ts 新鲜（请求已落盘的快路径）；
  // - 空聊天文件（只有 kind:0 元数据、无任何请求）：新建聊天在第一问期间就是这种状态
  //   （实测请求在回答完成后才写入文件），记录最近 60 秒内最新的一个作为首轮候选。
  const scanOnce = async () => {
    const now = Date.now();
    let bestId = null;
    let bestTs = 0;
    let newestEmptyId = null;
    let newestEmptyMtime = 0;
    try {
      const files = listChatSessionFiles(60 * 24).slice(0, 12);
      for (const f of files) {
        const p = await readChatSessionCached(f.file);
        if (!p || !p.sessionId) continue;
        if (!Array.isArray(p.turns) || !p.turns.length) {
          if ((now - f.mtimeMs) < FRESH_EMPTY_MS && f.mtimeMs > newestEmptyMtime) {
            newestEmptyMtime = f.mtimeMs;
            newestEmptyId = p.sessionId;
          }
          continue;
        }
        const last = p.turns[p.turns.length - 1];
        if (!last || !last.user) continue;
        const nu = normalizeFileUserText(last.user);
        const lastTs = (typeof last.ts === 'number' && last.ts > 0) ? last.ts : 0;
        const hitPrev = prevPrompt ? (nu === prevPrompt) : false;
        const hitCur = q ? (nu === q && (now - lastTs) < FRESH_TURN_MS) : false;
        if ((hitPrev || hitCur) && lastTs > bestTs) {
          bestTs = lastTs;
          bestId = p.sessionId;
        }
      }
    } catch (_) { /* 定位失败回退哈希键 */ }
    return { bestId, newestEmptyId };
  };
  if (prevPrompt) {
    // 非首轮：上一轮必已落盘，通常一次命中；仍轻量重试两次覆盖「恢复很久没聊的聊天」
    // （当前请求一落盘即可通过 hitCur 命中）。
    for (let i = 0; i < 3; i++) {
      if (i > 0) await sleep(i === 1 ? 600 : 1500);
      const { bestId } = await scanOnce();
      if (bestId) return bestId;
    }
    return null;
  }
  // 首轮：不轮询等落盘（实测请求在回答完成后才写入文件，等待只会白耗约 8 秒、
  // 拖慢新聊天第一问并造成并发聊天「串行」观感）。先试 hitCur 快路径，
  // 再取「最近 60 秒内新建的空聊天文件」= 当前新聊天（零等待）。
  const { bestId, newestEmptyId } = await scanOnce();
  return bestId || newestEmptyId || null;
}

/**
 * 构造文本响应 part（优先用官方类，兼容旧版本回落普通对象）。
 * @param {string} text
 * @returns {any}
 */
function makeTextPart(text) {
  try {
    if (vscode.LanguageModelTextPart) {
      return new vscode.LanguageModelTextPart(String(text));
    }
  } catch (_) { /* 回落 */ }
  return { type: 'text', value: String(text) };
}

/**
 * 单条消息 → 纯对话文本（过滤系统提示词/工具/环境等 harness 噪音）。
 * @param {any} m
 * @returns {string}
 */
/**
 * 提取 Copilot 记忆注入块（userMemory/sessionMemory/repoMemory）的正文——
 * 这些是 Copilot 侧独有的有效记忆，只去掉 XML 包装与"空"提示，转纯文本保留。
 * @param {string} t
 * @returns {string}
 */
function extractMemoryBlocks(t) {
  const re = /<(userMemory|sessionMemory|repoMemory)>\s*([\s\S]*?)\s*<\/\1>/g;
  const parts = [];
  let m;
  while ((m = re.exec(t))) {
    let inner = m[2].trim();
    // 去掉 Copilot 的说明性引言（如 "The following are your persistent user memory notes..."），
    // 只保留实际记忆正文（从第一个 markdown 标题开始）
    const lines = inner.split('\n');
    const headIdx = lines.findIndex((l) => /^\s*#{1,6}\s/.test(l));
    if (headIdx > 0) inner = lines.slice(headIdx).join('\n').trim();
    if (!inner) continue;
    if (/is empty\.|no [^.]+ notes have been created/i.test(inner)) continue; // 跳过"空"提示
    parts.push(inner);
  }
  return parts.join('\n\n');
}

/**
 * 剥离 VS Code 注入的垃圾块前缀（context/reminderInstructions/environment 等），
 * 保留其后的真实内容（用户提问可能混在同一条消息的尾部）。
 * @param {string} t
 * @returns {string}
 */
function stripJunkPrefix(t) {
  const markers = ['</reminderInstructions>', '</editorContext>', '</context>', '</environment_info>', '</workspace_info>', '</instructions>', '</skills>', '</agents>', '</user_info>', '</userMemory>', '</sessionMemory>', '</repoMemory>'];
  let idx = -1;
  for (const marker of markers) {
    const i = t.lastIndexOf(marker);
    if (i >= 0 && i + marker.length > idx) idx = i + marker.length;
  }
  if (idx > 0) {
    const rest = t.slice(idx).trim();
    // 尾注本身就是 VS Code 元信息（如 "This is the state of the context..."）→ 丢弃
    if (/^This is the state of the context/i.test(rest)) return '';
    if (rest) return rest;
  }
  return '';
}

/**
 * 解析一条「附件消息」（VS Code 把拖进聊天框的文件作为独立的 user 消息投递，
 * 整条消息形如 <attachment id="...">…文件内容…</attachment>）并提取文件路径。
 * 路径来源（按优先级）：
 *  1) 正文 filepath 注释（三种实测变体：<!-- filepath: p --> / // filepath: p / # filepath: p）；
 *  2) 开标签 filePath/path/uri 属性（file:// URI 归一化为本地路径）；
 *  3) id 属性（"file:NAME" 或 "NAME"，仅文件名——拼接当前工作区路径，找不到就原样传）。
 * 注意不能用「<attachment …>…</attachment>」内部配对正则剥离：文件内容里可能有
 * 字面 <attachment> 文本（比如拖进本扩展的源码），配对会被内容里的字面量击穿。
 * @param {string} t 整条消息文本
 * @returns {string[]}
 */
function stripAndExtractAttachments(t) {
  const s = String(t || '');
  const paths = [];
  const push = (p) => { if (p && !paths.includes(p)) paths.push(p); };
  // 路径提取：优先开标签 filePath 属性（实测主格式 <attachment id=... filePath="...">），
  // 其次正文 filepath 注释（<!-- --> / // / # 变体），最后 id 属性兜底（拼工作区）。
  const attrRe = /<attachment\b[^>]*\bfilePath\s*=\s*"([^"]+)"/gi;
  let m;
  while ((m = attrRe.exec(s))) push(m[1].trim());
  if (!paths.length) {
    const attrRe2 = /<attachment\b[^>]*\b(?:path|uri)\s*=\s*"([^"]+)"/gi;
    while ((m = attrRe2.exec(s))) {
      let p = m[1].trim();
      if (/^file:\/\//i.test(p)) {
        try { p = decodeURIComponent(new URL(p).pathname); } catch (_) { /* 保持原样 */ }
        if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) p = p.slice(1);
      }
      push(p);
    }
  }
  if (!paths.length) {
    const cm = s.match(/<!--\s*filepath:\s*([^>\r\n]+?)\s*-->/i)
      || s.match(/(?:^|\n)\s*(?:\/\/|#)\s*filepath:\s*(.+?)(?:\r?\n|$)/i);
    if (cm) push(cm[1].trim());
  }
  if (!paths.length) {
    const im = s.match(/<attachment\b[^>]*\bid\s*=\s*"([^"]+)"/i);
    if (im) {
      let name = im[1].trim().replace(/^file:/i, '').replace(/^active editor:/i, '').trim();
      if (name && !/^[A-Za-z]:[\\/]/.test(name) && !/^[\\/]/.test(name)) {
        const ws = getWorkspaceDir();
        if (ws) name = path.join(ws, name);
      }
      push(name);
    }
  }
  // 容器剥离：优先 <attachments>…</attachments>（复数包裹是 VS Code 专用，
  // 文件内容里几乎不可能出现 </attachments>，可安全取最后一个）；
  // 回退 <attachment>…</attachment>（首个开标签到最后一个闭标签，内容里的
  // 字面 <attachment> 文本位于中间，不影响首尾定位）。
  let cleaned = s;
  const a1 = s.search(/<attachments\b/i);
  const z1 = s.lastIndexOf('</attachments>');
  if (a1 >= 0 && z1 > a1) {
    cleaned = s.slice(0, a1) + s.slice(z1 + '</attachments>'.length);
  } else {
    const a2 = s.search(/<attachment\b/i);
    const z2 = s.lastIndexOf('</attachment>');
    if (a2 >= 0 && z2 > a2) {
      cleaned = s.slice(0, a2) + s.slice(z2 + '</attachment>'.length);
    }
  }
  return { cleaned: cleaned.trim(), paths };
}

/**
 * 身份键清洗：把「用户：提问」末尾的【文件引用】段截掉，
 * 让 lastLmUserText/prevLmUserText/findLmUserIndex 等身份判定只比对真实提问文本。
 * @param {string} t
 * @returns {string}
 */
function stripAttachSuffix(t) {
  const idx = String(t || '').indexOf('\n\n【文件引用】');
  return idx >= 0 ? t.slice(0, idx).trim() : t;
}

function lmMessageText(m) {
  const role = m && m.role;
  const isUser = role === 'user' || role === 1 || role === 'User';
  const isAssistant = role === 'assistant' || role === 2 || role === 'Assistant';
  if (!isUser && !isAssistant) return ''; // system(role=3)/tool 等一律忽略（DSH 有自己的 harness）
  let text = '';
  if (typeof m.content === 'string') {
    text = m.content;
  } else if (Array.isArray(m.content)) {
    text = m.content
      .map((p) => {
        if (!p) return '';
        if (typeof p === 'string') return p;
        if (typeof p.value === 'string') return p.value;
        if (typeof p.content === 'string') return p.content;
        if (typeof p.text === 'string') return p.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (!text.trim()) return '';
  if (isUser) {
    // 环境/工作区快照消息：整条丢弃（DSH 有实时文件访问，静态快照无用；尾注也是 VS Code 元信息）
    if (/^\s*<(environment_info|workspace_info)>/.test(text)) return '';
    // 文件引用处理：VS Code 把拖进聊天框的文件以 <attachments>/<attachment> 容器包裹在
    // user 消息里（独立消息或与 <userRequest> 提问同消息两种形态均有）。统一先剥离
    // 附件容器、提取 filePath 路径，再对剩余文本走提问解析——只透传路径不传内容。
    const noInstr0 = text.replace(/<instructions>[\s\S]*?<\/instructions>/gi, '').trim();
    const { cleaned: noAttach, paths: attachPaths } = stripAndExtractAttachments(noInstr0);
    const attachSuffix = attachPaths.length ? ('\n\n【文件引用】\n' + attachPaths.map((p) => '- ' + p).join('\n')) : '';
    if (!noAttach) {
      // 整条消息只有附件：输出引用块（不带「用户：」前缀，身份键会自动跳过，
      // 引用块与其后真正的问题消息一起序列化发给 DSH）
      return attachPaths.length ? ('【文件引用】\n' + attachPaths.map((p) => '- ' + p).join('\n')) : '';
    }
    text = noAttach; // 后续解析都基于剥离附件后的文本，文件内容绝不透传
    // 保留 Copilot 独有记忆（userMemory/sessionMemory/repoMemory 的正文，去掉 XML 包装）
    const memText = extractMemoryBlocks(text);
    if (memText) {
      const rest = text.replace(/<(userMemory|sessionMemory|repoMemory)>\s*[\s\S]*?\s*<\/\1>/g, '').trim();
      if (rest) {
        const innerQ = extractUserRequest(rest);
        return '【Copilot 记忆】\n' + memText + '\n\n用户：' + (innerQ !== null ? innerQ : rest) + attachSuffix;
      }
      return '【Copilot 记忆】\n' + memText + attachSuffix;
    }
    // 优先提取 <userRequest> / <prompt> 内的真实提问（VS Code 会把提问包在 <prompt> 里，
    // 前面是 instructions/AGENTS.md 等上下文——只保留提问本身，避免污染会话与身份键）
    const inner = extractUserRequest(text);
    if (inner !== null) return '用户：' + inner + attachSuffix;
    // 剥掉 Copilot instructions 前置说明与 <instructions> 块后，若还有真实内容则继续
    const cleaned = stripCopilotContext(text);
    if (cleaned !== text) {
      if (!cleaned) return ''; // 纯 instructions/上下文 → 丢弃
      text = cleaned;
      const inner2 = extractUserRequest(text);
      if (inner2 !== null) return '用户：' + inner2 + attachSuffix;
    }
    // 垃圾块开头：剥离前缀保留尾部真实内容，而不是整条丢弃
    if (isJunkUserText(text)) {
      const stripped = stripJunkPrefix(text);
      if (stripped) return '用户：' + stripped + attachSuffix;
      return '';
    }
    return '用户：' + text + attachSuffix;
  }
  // 助手消息：剥掉我们上一轮发出的「⏳ 已提交给 DeepSeek Harness…」占位前缀，
  // 避免它作为对话上下文回传给 DSH（保留其后真正的回答内容）
  {
    // 新回答使用不可见标记；旧会话里可能还留着历史版本的可见 ⏳ 前缀，一并清理。
    text = text.split(DSH_ANSWER_MARKER).join('');
    const marker = LEGACY_DSH_ANSWER_MARKER;
    const mi = text.indexOf(marker);
    if (mi >= 0) {
      const nl = text.indexOf('\n\n', mi + marker.length);
      if (nl >= 0) {
        text = text.slice(nl + 2);
      } else {
        text = '';
      }
    }
  }
  // 助手消息里的 VS Code 注入块（<system-reminder> 等）：剥离前缀只留回答正文，
  // 避免 system 提示词作为「已答内容」重复回传给 DSH
  {
    const sm = text.match(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/i);
    if (sm) text = text.replace(sm[0], '');
  }
  if (!text.trim()) return '';
  return '助手：' + text;
}

/**
 * DSH 答案在 VS Code 转录里的产地标记。
 * 使用不可见 Unicode 序列，避免把「⏳ 已提交给 DeepSeek Harness…」这类提示词留在
 * 用户看到的回答开头；同时仍能让桥接识别哪些助手消息由 DSH 产出，做增量上下文边界。
 * 旧版本留下的可见前缀由 LEGACY_DSH_ANSWER_MARKER 兼容清理。
 */
const DSH_ANSWER_MARKER = '\u200B\u2063\u200B';
const LEGACY_DSH_ANSWER_MARKER = '⏳ 已提交给 DeepSeek Harness';

/**
 * 提取单条消息的原始文本（不做任何清洗），用于产地标记检测。
 * @param {any} m
 * @returns {string}
 */
function lmRawText(m) {
  if (!m) return '';
  let text = '';
  if (typeof m.content === 'string') {
    text = m.content;
  } else if (Array.isArray(m.content)) {
    text = m.content
      .map((p) => {
        if (!p) return '';
        if (typeof p === 'string') return p;
        if (typeof p.value === 'string') return p.value;
        if (typeof p.content === 'string') return p.content;
        if (typeof p.text === 'string') return p.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return text;
}

// DSH 会话 prompt 接受的图片媒体类型（见 dsh-attachment 的 ImageMediaType）。
const DSH_IMAGE_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const DSH_IMAGE_MAX_BASE64_BYTES = 24 * 1024 * 1024;

function isLmImagePart(p) {
  if (!p || typeof p !== 'object') return false;
  const src = (p.value && typeof p.value === 'object') ? p.value : p;
  return typeof src.mimeType === 'string' && src.data != null;
}

function lmImageDataToBase64(data) {
  try {
    if (typeof data === 'string') return data; // 透传已经是 base64 的实现
    if (Buffer.isBuffer(data)) return data.toString('base64');
    if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('base64');
    if (Array.isArray(data)) return Buffer.from(data).toString('base64');
  } catch (_) { /* 非法二进制数据按无图片处理 */ }
  return '';
}

/**
 * 从单条 Copilot 模型消息中提取可转发给 DSH 的图片。
 * VS Code 模型协议的图片是 LanguageModelDataPart（mimeType + Uint8Array data）；
 * 这里同时兼容普通对象形态，便于测试和不同 VS Code 版本。
 * @param {any} m
 * @returns {{mediaType:string, base64:string, name?:string}[]}
 */
function lmImagesFromMessage(m) {
  if (!m || !Array.isArray(m.content)) return [];
  const out = [];
  for (const p of m.content) {
    if (!isLmImagePart(p)) continue;
    const src = (p.value && typeof p.value === 'object') ? p.value : p;
    let mediaType = String(src.mimeType || '').toLowerCase();
    if (mediaType === 'image/jpg') mediaType = 'image/jpeg';
    if (!DSH_IMAGE_MEDIA_TYPES.has(mediaType)) continue;
    const base64 = lmImageDataToBase64(src.data);
    if (!base64 || base64.length > DSH_IMAGE_MAX_BASE64_BYTES) continue;
    const name = typeof src.name === 'string' && src.name
      ? src.name
      : (typeof src.fileName === 'string' && src.fileName ? src.fileName : undefined);
    out.push(name ? { mediaType, base64, name } : { mediaType, base64 });
  }
  return out;
}

/**
 * 收集「当前这一轮」用户消息里的图片（从末尾回溯到上一条 assistant 为止）。
 * 之前轮次的图片已经在 DSH 会话中，无需重复提交；这也给去重签名提供图片内容哈希。
 * @param {any[]} messages
 * @returns {{mediaType:string, base64:string, name?:string}[]}
 */
function collectCurrentLmImages(messages) {
  const out = [];
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    const role = m && m.role;
    const isAssistant = role === 'assistant' || role === 2 || role === 'Assistant';
    if (isAssistant) break;
    const isUser = role === 'user' || role === 1 || role === 'User';
    if (!isUser) continue;
    out.unshift(...lmImagesFromMessage(m));
  }
  return out;
}

function lmImagesSignature(images) {
  if (!images || images.length === 0) return '';
  const h = crypto.createHash('sha1');
  for (const img of images) {
    h.update(img.mediaType || '');
    h.update(':');
    h.update(img.base64 || '');
    h.update('|');
  }
  return h.digest('hex').slice(0, 16);
}

function buildLmPromptContent(text, images) {
  const content = [{ type: 'text', text: String(text) }];
  for (const img of images || []) {
    const part = { type: 'image', mediaType: img.mediaType, data: img.base64 };
    if (img.name) part.name = img.name;
    content.push(part);
  }
  return content;
}

function isDshImageRejectedError(e) {
  const s = String((e && (e.message || e.code)) || e || '');
  return /session\/attachment-invalid|UNSUPPORTED_IMAGE_TYPE|image (?:type|.*not accepted)|attachment-invalid|mediaType/i.test(s);
}

function isMissingDshSessionError(e) {
  if (e && e.routeMissing) return false;
  const s = String((e && (e.message || e.code)) || e || '');
  return /session\/not-found|session\s+"[^"]+"\s+not found|session\s+not found|会话不存在|session\/archived|session\s+is archived/i.test(s);
}

/**
 * 判断一条消息是否为 DSH 自己产出的回答（带 ⏳ 产地标记的 assistant 消息）。
 * @param {any} m
 * @returns {boolean}
 */
function isDshProducedAnswer(m) {
  const role = m && m.role;
  const isAssistant = role === 'assistant' || role === 2 || role === 'Assistant';
  if (!isAssistant) return false;
  const raw = lmRawText(m);
  return raw.indexOf(DSH_ANSWER_MARKER) >= 0 || raw.indexOf(LEGACY_DSH_ANSWER_MARKER) >= 0;
}

/**
 * 找到 messages 里最后一条「DSH 已知」消息的下标（边界）。
 * - 主信号：最后一条带 ⏳ 产地标记的 assistant（DSH 自己流式产出的答案），最可靠；
 * - 辅信号（无标记时兜底）：lastUserText 对应的用户提问，紧邻其后的 assistant 即 DSH 同轮答案；
 * 找不到返回 -1。
 * 边界之后 = 切走期间其他模型的问答（外来段）+ 当前提问，是 DSH 唯一需要接收的增量。
 */
function findDshKnownBoundary(messages, lastUserText) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    if (isDshProducedAnswer(messages[i])) return i;
  }
  // 辅信号（无 ⏳ 标记时兜底）：从末尾扫描所有与 lastUserText 同文本的提问，
  // 取第一个「其后紧跟 assistant」的——支持用户重复提问同一文本的场景
  //（最后一次提问尚无答案，会被跳过，取上一组问答的答案为边界）。
  if (lastUserText) {
    for (let i = (messages || []).length - 1; i >= 0; i--) {
      const m = messages[i];
      const role = m && m.role;
      if (role !== 1 && role !== 'user' && role !== 'User') continue;
      const full = lmMessageText(m);
      if (!full.startsWith('用户：') || stripAttachSuffix(full.slice(3)) !== lastUserText) continue;
      for (let j = i + 1; j < (messages || []).length; j++) {
        const mm = messages[j];
        const r2 = mm && mm.role;
        const isUser = r2 === 'user' || r2 === 1 || r2 === 'User';
        const isAssistant = r2 === 'assistant' || r2 === 2 || r2 === 'Assistant';
        if (isAssistant) return j;
        if (isUser) break; // 答案被编辑/丢失 → 该组问答不完整，继续找更早的同文本提问
      }
    }
  }
  return -1;
}

/**
 * 把 VS Code 交给模型的消息列表序列化为纯对话文本。
 * @param {any[]} messages
 * @param {{markForeignAssistant?: boolean}} [opts] markForeignAssistant=true 时给外来 assistant 打产地标签
 * @returns {string}
 */
function serializeLmMessages(messages, opts) {
  const markForeign = !!(opts && opts.markForeignAssistant);
  const out = [];
  const emittedBlocks = new Set();
  for (const m of messages || []) {
    const s = lmMessageText(m);
    if (!s) continue;
    if (s.startsWith('【文件引用】')) {
      // 引用块消息：跨消息去重——VS Code 会把同一文件以 active file 与附件各传一次
      if (emittedBlocks.has(s)) continue;
      emittedBlocks.add(s);
      out.push(s);
      continue;
    }
    if (markForeign && s.startsWith('助手：')) {
      out.push('【Copilot 其他模型回答】' + s);
    } else {
      out.push(s);
    }
  }
  return out.join('\n\n');
}

/**
 * 给 DSH 的 prompt 文本：普通续聊只发干净的当前提问，不把「用户：」前缀塞进 DSH 会话；
 * 只有当增量/新会话需要带上历史或其他模型的回答时，才用一次明确的「历史上下文」包起来。
 * 这样 Copilot（上下文通道）与 DSH（会话展示）两边看到的问答都更干净。
 * @param {any[]} messages
 * @param {{markForeignAssistant?: boolean}} [opts]
 * @returns {string}
 */
function buildDshTaskText(messages, opts) {
  const markForeign = !!(opts && opts.markForeignAssistant);
  const blocks = [];
  for (const m of messages || []) {
    const s = lmMessageText(m);
    if (!s) continue;
    if (s.startsWith('用户：')) blocks.push({ role: 'user', text: s.slice(3) });
    else if (s.startsWith('助手：')) blocks.push({ role: 'assistant', text: s.slice(3) });
    else blocks.push({ role: 'context', text: s });
  }
  if (blocks.length === 0) return '';
  let current = null;
  if (blocks[blocks.length - 1].role === 'user') current = blocks.pop();
  // 常见续聊：只有当前用户问题 → 原样发送，去掉所有桥接标签。
  if (blocks.length === 0 && current) return current.text;
  // 只有文件引用/记忆等上下文块、没有历史助手回答：直接拼接，不额外包一层标题。
  if (!blocks.some((b) => b.role === 'assistant')) {
    const plain = blocks.map((b) => b.text);
    if (current) plain.push(current.text);
    return plain.join('\n\n');
  }
  const parts = [];
  if (blocks.length > 0) {
    parts.push('【历史对话上下文】');
    for (const b of blocks) {
      if (b.role === 'assistant') {
        parts.push((markForeign ? '【其他模型回答】\n' : '') + b.text);
      } else if (b.role === 'user') {
        parts.push('用户：\n' + b.text);
      } else {
        parts.push(b.text);
      }
    }
  }
  if (current) {
    parts.push(parts.length > 0 ? '【当前提问】\n' + current.text : current.text);
  }
  return parts.join('\n\n');
}

/**
 * 识别 VS Code 的 UI 辅助合成请求（进度文案/标题生成等），返回 { kind, count, scenario, titleSeed } 或 null。
 * 这些请求不是用户提问，不应转发给 DSH。
 * @param {any[]} messages
 * @returns {any|null}
 */
function detectSyntheticRequest(messages) {
  const q = lastLmUserText(messages);
  if (!q) return null;
  let m = q.match(/generate exactly (\d+) unique progress messages for the "([^"]+)" scenario/i);
  if (m) return { kind: 'progress', count: parseInt(m[1], 10) || 10, scenario: m[2] || 'task' };
  m = q.match(/write a brief title for the following request[:：]\s*([\s\S]*)/i);
  if (m) return { kind: 'title', titleSeed: (m[1] || '').trim() };
  if (/^Please generate/i.test(q) || /^Return only a JSON array/i.test(q)) {
    return { kind: 'generic' };
  }
  return null;
}

const SYNTHETIC_PROGRESS_TEXTS = {
  'edit code': ['正在读取文件…', '正在分析代码结构…', '正在生成修改方案…', '正在编辑文件…', '正在校验修改…', '正在应用更改…', '正在检查语法…', '正在运行测试…', '正在复查结果…', '即将完成…'],
  'generate code': ['正在理解需求…', '正在设计结构…', '正在生成代码…', '正在组织模块…', '正在补充细节…', '正在检查语法…', '正在优化逻辑…', '正在生成测试…', '正在复查结果…', '即将完成…']
};

/**
 * 回放/等待 DSH 会话当前轮的回答到本次 provider 调用（去重场景专用）：
 * 同一提问被 VS Code 重复投递时，不新建会话、不重复提交 prompt，只把已有/正在产出的回答
 * 再流式给本调用，保证「裸提问」与「带上下文」两次调用都能拿到答案。
 */
/**
 * 从一条 DSH 会话事件里取出「要回写给 Copilot 的助手正文」。
 *
 * 两代协议：
 *  - DSH 0.2.x（当前）：`assistant/message`——每个 step 一条助手消息，正文在
 *    `data.message.content` 的 `text` 块里（`reasoning` / `tool-call` 块不外发）；
 *  - DSH 0.1.x（旧）：`assistant/chunk` 的 `text-delta` 增量，历史里则只有整块
 *    `block-end`（此时用整块文本，见 alreadyEmitted 语义）。
 *
 * 注意：0.2.x 起 DSH **不再发 `assistant/chunk`**，只认旧事件会让 Copilot 侧
 * 「任务已提交、却收不到任何回答」——这是 v0.8.48 之前版本的线上问题根因。
 * @param {any} event
 * @param {boolean} alreadyEmitted 本轮是否已经回写过正文（决定整块 block-end 是否要发）
 * @returns {{kind: 'message'|'delta', text: string} | null}
 */
function dshEventText(event, alreadyEmitted) {
  const e = event || {};
  const data = e.data || {};
  if (e.type === 'assistant/message') {
    const content = data.message && data.message.content;
    if (!Array.isArray(content)) return null;
    let text = '';
    for (const c of content) {
      if (c && c.type === 'text' && typeof c.text === 'string') text += c.text;
    }
    return text ? { kind: 'message', text } : null;
  }
  if (e.type === 'assistant/chunk' && data.chunk) {
    const c = data.chunk;
    if (c.type === 'block-end' && c.block && typeof c.block.text === 'string' && c.block.text.length > 0) {
      // 增量已经流过就不再重发整块（旧协议的历史回放里只有整块）。
      return alreadyEmitted ? null : { kind: 'message', text: c.block.text };
    }
    if (c.type === 'text-delta' && typeof c.text === 'string' && c.text.length > 0) {
      return { kind: 'delta', text: c.text };
    }
  }
  return null;
}

/**
 * 消费一批 DSH 会话事件：把助手正文回写给 Copilot，推进游标并报告回合是否结束。
 * 抽成纯函数（只依赖 progress.report）便于单测；实时轮询与历史回放共用同一套语义。
 * @param {any[]} events
 * @param {{lastSeq?: number, started?: boolean, emitted?: boolean}} state
 * @param {{report: (part: any) => void}} progress
 * @returns {{lastSeq: number, started: boolean, emitted: boolean, ended: boolean, endReason: any}}
 */
function applyDshEvents(events, state, progress) {
  const st = {
    lastSeq: (state && state.lastSeq) || 0,
    started: !!(state && state.started),
    emitted: !!(state && state.emitted),
    ended: false,
    endReason: undefined
  };
  for (const item of events || []) {
    const e = item && item.event ? item.event : item;
    if (!e || typeof e.seq !== 'number' || e.seq <= st.lastSeq) continue;
    st.lastSeq = e.seq;
    if (e.type === 'turn/start') {
      st.started = true; // 防御：错过 turn/start 也照常流式
      continue;
    }
    if (e.type === 'turn/end') {
      st.started = true; // 防御：即使错过 turn/start 也正常结束
      st.ended = true;
      st.endReason = e.data && e.data.reason;
      continue;
    }
    const piece = dshEventText(e, st.emitted);
    if (piece === null) continue;
    let text = piece.text;
    if (piece.kind === 'message') {
      // 整段消息去外层空白：DSH 多步回答/收尾换行不要以空行或尾随空白进入 Copilot 回答。
      text = text.trim();
      if (!text) continue;
    }
    st.started = true;
    // 同一个回合里多条助手消息之间补空行，避免正文粘连。
    const sep = piece.kind === 'message' && st.emitted ? '\n\n' : '';
    progress.report(makeTextPart(sep + text));
    st.emitted = true;
  }
  return st;
}

async function replayDshAnswer(base, sid, timeoutMs, progress, token) {
  const deadline = Date.now() + timeoutMs;
  let lastSeq = 0;
  let started = false;
  let emitted = false;
  try {
    const pre = await fetchSessionHistory(base, sid);
    const events = (pre && Array.isArray(pre.events)) ? pre.events : [];
    for (const item of events) {
      const e = item && item.event ? item.event : item;
      if (e && typeof e.seq === 'number' && e.type === 'turn/start') lastSeq = e.seq > 0 ? e.seq - 1 : 0;
    }
  } catch (_) { /* 拿不到起点就从 0 开始 */ }
  while (Date.now() < deadline) {
    if (token.isCancellationRequested) return;
    let hist;
    try {
      hist = await fetchSessionHistory(base, sid);
    } catch (_) { return; }
    const events = (hist && Array.isArray(hist.events)) ? hist.events : [];
    const res = applyDshEvents(events, { lastSeq, started, emitted }, progress);
    lastSeq = res.lastSeq;
    started = res.started;
    emitted = res.emitted;
    if (res.ended) {
      const reason = res.endReason;
      if (reason && reason.kind !== 'completed') {
        const errDesc = reason.error ? (reason.error.code + ': ' + reason.error.message) : reason.kind;
        progress.report(makeTextPart('\n\n> ⚠️ DSH 任务未正常完成（' + errDesc + '）。可到 DSH 面板查看。'));
      } else if (!res.emitted) {
        // 静默空回答是上一版最坑的故障形态（事件通道变了却看不出原因），这里明确提示。
        progress.report(makeTextPart('> ⚠️ DSH 本轮没有产生可回写的正文（可能只执行了工具调用）。可到 DSH 面板查看完整执行过程。'));
      }
      return;
    }
    await sleep(1000);
  }
}

/**
 * dsh 语言模型提供方的请求处理。
 * @param {any[]} messages
 * @param {any} progress Progress<LanguageModelResponsePart>
 * @param {any} token CancellationToken
 * @returns {Promise<void>}
 */
async function handleDshModelRequest(model, messages, options, progress, token) {
  const base = await apiBase();
  // 解析模型选择：dsh-deepseek-* 固定映射 DeepSeek 官方模型；dsh 条目跟随 VS Code 配置
  const fixed = resolveDshModelSelection((model && model.id) || 'dsh');
  const provider = fixed ? fixed.provider : cfg().get('dshPanel.chatProvider', '');
  const chatModel = fixed ? fixed.model : cfg().get('dshPanel.chatModel', '');
  // 推理档位：VS Code 界面选择（options.modelConfiguration.reasoningEffort）优先，
  // 其次 dshPanel.dshReasoningEffort 配置兜底，最后跟随 DSH 默认。
  // 映射：none/off → off；low/high/max 直通（DSH 实测支持值）；其余忽略。
  const DSH_EFFORTS = ['off', 'low', 'high', 'max'];
  const EFFORT_MAP = { none: 'off', off: 'off', low: 'low', high: 'high', max: 'max' };
  const uiEffort = String((options && (options.modelConfiguration || {}).reasoningEffort) || (options && (options.configuration || {}).reasoningEffort) || '');
  let effort = uiEffort || String(cfg().get('dshPanel.dshReasoningEffort', '') || '');
  if (EFFORT_MAP[effort]) effort = EFFORT_MAP[effort];
  if (effort && !DSH_EFFORTS.includes(effort)) effort = ''; // 无效档位 → 跟随 DSH 默认
  const selectionKey = provider && chatModel ? (provider + '/' + chatModel + (effort ? '/' + effort : '')) : '';
  // 当前轮图片：DSH 模型支持视觉输入（图片会作为 DSH prompt 的 image part 转发）。
  // 纯图片提问没有可见文本，用占位文本保持会话映射和去重语义。
  const currentImages = collectCurrentLmImages(messages);
  const currentPrompt = lastLmUserText(messages) || (currentImages.length ? '[图片]' : '');
  // 提前并行定位当前聊天 sessionId（聊天文件名）：落盘有几秒竞态，
  // 提前开始轮询可把等待藏在 DSH 就绪检查之后，不拖慢首答。
  const sessionIdPromise = currentPrompt ? locateModelChatSessionId(currentPrompt, messages) : Promise.resolve(null);
  try {
    // 合成请求（VS Code UI 辅助）：本地秒答，不转发 DSH、不建 DSH 会话
    const synthetic = detectSyntheticRequest(messages);
    if (synthetic) {
      if (synthetic.kind === 'progress') {
        const texts = SYNTHETIC_PROGRESS_TEXTS[synthetic.scenario]
          || Array.from({ length: Math.min(synthetic.count, 10) }, (_, i) => '正在处理（' + (i + 1) + '/' + Math.min(synthetic.count, 10) + '）…');
        progress.report(makeTextPart(JSON.stringify(texts.slice(0, Math.min(synthetic.count, 10)))));
      } else if (synthetic.kind === 'title') {
        const title = (synthetic.titleSeed || 'DeepSeek Harness 对话').slice(0, 40);
        progress.report(makeTextPart(title));
      } else {
        progress.report(makeTextPart('[]'));
      }
      return;
    }
    const installed = await ensureDshInstalled();
    if (!installed) {
      progress.report(makeTextPart('❌ 未检测到 DeepSeek Harness (dsh)。请安装 npm install -g @deepseek-ai/dsh，或打开 DSH 面板触发自动安装。'));
      return;
    }
    const running = await ensureRunningOnce();
    if (!running) {
      progress.report(makeTextPart('❌ 无法连接 DSH 服务（' + getUrl() + '）。请打开 DSH 面板确认其已启动。'));
      return;
    }
    // 映射漂移自检（每次扩展会话一次，DSH 已确认可达）：模型改名后不再静默回落。
    checkDshModelDrift().catch(() => {});

    const fullConvText = serializeLmMessages(messages);
    const fullTaskText = buildDshTaskText(messages, {
      markForeignAssistant: cfg().get('dshPanel.markForeignAssistant', true)
    });

    // 调试捕获：把 VS Code 交给模型的消息结构原样落盘（排查序列化问题用）
    if (cfg().get('dshPanel.debugModelMessages', false)) {
      try {
        const debugDir = path.join(getWorkspaceDir(), '.dsh-debug');
        fs.mkdirSync(debugDir, { recursive: true });
        const dump = {
          ts: Date.now(),
          model: {
            id: model && model.id,
            vendor: model && model.vendor,
            family: model && model.family,
            version: model && model.version,
            name: model && model.name,
            modelKeys: model ? Object.keys(model) : []
          },
          options: {
            allKeys: options ? Object.keys(options) : [],
            shallow: (() => {
              const o = {};
              if (!options) return o;
              for (const k of Object.keys(options)) {
                try {
                  const v = options[k];
                  if (v === null || v === undefined) { o[k] = String(v); continue; }
                  if (typeof v === 'object') {
                    if (Array.isArray(v)) { o[k] = 'array[' + v.length + ']'; continue; }
                    o[k] = { keys: Object.keys(v), json: JSON.stringify(v).slice(0, 600) };
                  } else {
                    o[k] = String(v).slice(0, 300);
                  }
                } catch (e) { o[k] = '<unserializable>'; }
              }
              return o;
            })()
          },
          messages: (messages || []).map((m) => ({
            role: m.role,
            name: m.name,
            parts: Array.isArray(m.content)
              ? m.content.map((p) => {
                  if (p == null) return null;
                  const o = (typeof p === 'object' && p !== null) ? p : null;
                  return {
                    ctor: (o && o.constructor && o.constructor.name) || typeof p,
                    keys: o ? Object.keys(o) : [],
                    value: o && typeof o.value === 'string' ? o.value : undefined,
                    content: o && typeof o.content === 'string' ? o.content : undefined,
                    text: o && typeof o.text === 'string' ? o.text : undefined
                  };
                })
              : (typeof m.content === 'string' ? m.content : null)
          })),
          convText: fullConvText
        };
        fs.writeFileSync(path.join(debugDir, 'lm-messages-' + Date.now() + '.json'), JSON.stringify(dump, null, 2), 'utf8');
      } catch (e) {
        console.warn('[DeepSeek Harness] 写模型消息调试文件失败：', e && e.message);
      }
    }

    // 聊天身份 → DSH 会话映射：直接以 Copilot 聊天文件名（sessionId）为键——
    // 每个聊天唯一且稳定，一聊天对应一个 DSH 会话；仅当请求迟迟未落盘（极罕见）
    // 才退到首问哈希兜底（仅供同题二次投递去重，转录校验防撞）。
    const workspacePath = getWorkspaceDir();
    const map = Object.assign({}, gContext.globalState.get(DSH_MODEL_MAP_KEY) || {});
    const diskId = await sessionIdPromise;
    const chatKey = diskId
      ? ('m-' + String(diskId))
      : ('m-' + crypto.createHash('sha1').update(firstLmQuestionText(messages) || currentPrompt || 'first').digest('hex').slice(0, 16));
    const FRESH_MS = 15 * 60 * 1000;
    const entryFresh = (e, ms) => e && typeof e.lastUsedAt === 'number' && (Date.now() - e.lastUsedAt) < (ms || FRESH_MS);
    let entry = map[chatKey];
    // 直接命中校验（防串线）：同一聊天的转录里必然还留着「上次已发提问」；
    // 找不到说明键撞车（别的聊天/旧聊天）→ 视作无条目（宁可新建，不可串线）。
    // 首轮（无上一个提问）无法用转录校验，只能靠「同题 + 60 秒内活跃」判定是否为
    // 同一提问的二次投递（VS Code 裸提问/带上下文两次调用相隔仅数秒）；
    // 超过 60 秒视为别的聊天撞题 → 新建会话。
    if (entry && entry.dshSessionId && entry.workspacePath === workspacePath) {
      const prevPrompt = prevLmUserText(messages);
      const isSameChat = prevPrompt
        ? findLmUserIndex(messages, entry.lastUserText) >= 0
        : (entry.lastUserText === currentPrompt && entryFresh(entry, 60 * 1000));
      if (!isSameChat) entry = null;
    }
    // 兜底找回：极少数「请求迟迟未落盘 → 上一轮走了哈希键、本轮才拿到 sessionId 键」的情况，
    // 在映射表里找回属于同一聊天的条目（sessionId 直接映射下的安全网）。
    if (!entry || !entry.dshSessionId || entry.workspacePath !== workspacePath) {
      const prevPrompt = prevLmUserText(messages);
      if (prevPrompt) {
        // 非首轮转录找回：在所有同工作区、15 分钟内活跃的条目里，找「记录的上个提问仍出现在
        // 当前转录中」的候选，优先选出现位置最靠后的（最接近当前提问 → 最可能是同一条对话）。
        // 注意不能锚定 prevPrompt：切到其它模型后，紧邻的上一个提问是别的模型答的，
        // 而条目记录的是最后一次 DSH 提问，两者未必相同（第二次切回时的断链根因）。
        let best = null;
        let bestIdx = -1;
        for (const k of Object.keys(map)) {
          const e = map[k];
          if (!e || !e.dshSessionId || e.workspacePath !== workspacePath || !entryFresh(e)) continue;
          const idx = findLmUserIndex(messages, e.lastUserText);
          if (idx >= 0 && idx > bestIdx) { best = e; bestIdx = idx; }
        }
        if (best) {
          entry = best;
          map[chatKey] = best; // 登记到当前键下，后续保持一致
        }
      } else {
        // 首轮：只允许 60 秒内的同题合并（VS Code 裸提问/带上下文两次调用相隔数秒）
        for (const k of Object.keys(map)) {
          const e = map[k];
          if (e && e.dshSessionId && e.workspacePath === workspacePath
            && e.lastUserText === currentPrompt && entryFresh(e, 60 * 1000)) {
            entry = e;
            map[chatKey] = e;
            break;
          }
        }
      }
    }
    // 当前提问（最后一条用户消息）的附件签名：引用变化说明带来了新文件，
    // 不属于「同一提问的重复投递」，必须放行发送（否则新拖的文件永远发不出去）。
    // 只取最后一条用户消息——裸提问/带上下文两次投递的 history 序列化可能不同，
    // 全对话拼接会误伤去重（此前 v0.8.30 的教训）。
    let currentAttachSig = currentImages.length ? ('|images:' + lmImagesSignature(currentImages)) : '';
    for (let i = (messages || []).length - 1; i >= 0; i--) {
      const mm = messages[i];
      const r2 = mm && mm.role;
      if (r2 !== 1 && r2 !== 'user' && r2 !== 'User') continue;
      const s = lmMessageText(mm);
      if (s) {
        const ai = s.indexOf('【文件引用】');
        if (ai >= 0) currentAttachSig = s.slice(ai);
        break;
      }
    }
    // 去重：VS Code 会把同一次提问投递两次（「裸提问」+「instructions+<prompt>提问」），
    // 归一化后 currentPrompt 相同且附件签名一致；此时若该会话已有进行中/已完成的同题
    // 回合（20 秒内），直接回放答案，避免 DSH 出现两个会话或同题重复提交。
    if (entry && entry.dshSessionId && entry.workspacePath === workspacePath
      && entry.lastUserText === currentPrompt
      && (entry.lastAttachSig || '') === currentAttachSig
      && (entry.pending || entry.completed)
      && entryFresh(entry, 20 * 1000)) {
      progress.report(makeTextPart(DSH_ANSWER_MARKER));
      await replayDshAnswer(base, entry.dshSessionId, Number(cfg().get('dshPanel.chatTimeoutMs', 900000)) || 900000, progress, token);
      return;
    }
    let sid = null;
    let taskText = fullTaskText;
    let isNewSession = false;
    if (entry && entry.dshSessionId && entry.workspacePath === workspacePath) {
      sid = entry.dshSessionId;
      // 增量（方案A）：定位最后一条「DSH 已知」消息的边界，只发其后的内容——
      // DSH 自己答过的轮次由 DSH 会话回放、不回传（省 token）；
      // 切走期间其他模型的问答（外来段）+ 当前提问是 DSH 唯一缺失的信息，补发并打产地标签。
      const boundary = findDshKnownBoundary(messages, entry.lastUserText);
      if (boundary >= 0) {
        const delta = buildDshTaskText((messages || []).slice(boundary + 1), { markForeignAssistant: cfg().get('dshPanel.markForeignAssistant', true) });
        if (delta.trim()) taskText = delta;
      } else {
        // 兜底：找不到产地标记（历史被编辑等）→ 退化为「上次已发提问之后」的增量
        const idx = findLmUserIndex(messages, entry.lastUserText);
        if (idx >= 0) {
          const delta = buildDshTaskText((messages || []).slice(idx + 1), { markForeignAssistant: cfg().get('dshPanel.markForeignAssistant', true) });
          if (delta.trim()) taskText = delta;
        }
      }
      // 模型/档位切换：与上次选择不一致时重新 selectModel（同一聊天保持同一 DSH 会话）
      if (selectionKey && entry.selection !== selectionKey) {
        try {
          await selectModelForSession(base, sid, provider, chatModel, effort);
          entry.selection = selectionKey;
        } catch (e) {
          // 会话已不存在时让后面的 session.prompt 走统一恢复流程，不在这里提前失败。
          if (!isMissingDshSessionError(e)) throw e;
        }
      }
      // 找不到上次提问（消息被编辑等）则用全量（重复但正确）
    } else {
      const createPayload = { cwd: workspacePath };
      const preset = cfg().get('dshPanel.chatAgentPreset', '');
      if (preset) createPayload.agentPreset = preset;
      const created = await dshRpc(base, 'session.create', createPayload, 20000);
      sid = created.sessionId;
      isNewSession = true;
      entry = { dshSessionId: sid, workspacePath, lastUserText: '', selection: '', pending: false, completed: false, lastUsedAt: Date.now() };
      map[chatKey] = entry;
      if (selectionKey) {
        await selectModelForSession(base, sid, provider, chatModel, effort);
        entry.selection = selectionKey;
      }
    }
    entry.lastUserText = currentPrompt;
    entry.lastAttachSig = currentAttachSig;
    entry.pending = true;
    entry.completed = false;
    entry.lastUsedAt = Date.now();
    await gContext.globalState.update(DSH_MODEL_MAP_KEY, map);
    if (!taskText.trim()) taskText = currentPrompt || '[图片]';
    // 先取事件游标（必须在提交任务之前，避免把 turn/start 一并吃掉导致流式判定失效）
    const timeoutMs = Number(cfg().get('dshPanel.chatTimeoutMs', 900000)) || 900000;
    const deadline = Date.now() + timeoutMs;
    let lastSeq = 0;
    let started = false;
    let emitted = false;
    try {
      const pre = await fetchSessionHistory(base, sid);
      const preEvents = (pre && Array.isArray(pre.events)) ? pre.events : [];
      for (const item of preEvents) {
        const e = item && item.event ? item.event : item;
        if (e && typeof e.seq === 'number' && e.seq > lastSeq) lastSeq = e.seq;
      }
    } catch (_) { /* 读不到游标从 0 开始 */ }

    let promptContent = buildLmPromptContent(taskText, currentImages);
    const submitPrompt = async (content) => {
      await dshRpc(base, 'session.prompt', {
        requestId: 'vscode-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'),
        sessionId: sid,
        mode: 'queue',
        content
      }, 30000);
    };
    try {
      try {
        await submitPrompt(promptContent);
      } catch (imageErr) {
        if (currentImages.length > 0 && isDshImageRejectedError(imageErr)) {
          console.warn('[DeepSeek Harness] DSH 拒绝图片输入，回退为纯文本发送：', imageErr && imageErr.message);
          progress.report(makeTextPart('⚠️ 当前 DSH 未能接收图片输入，已按纯文本发送。\n\n'));
          promptContent = buildLmPromptContent(taskText + '\n\n[图片未能转发：' + (imageErr && imageErr.message ? imageErr.message : 'unsupported image') + ']', []);
          await submitPrompt(promptContent);
        } else {
          throw imageErr;
        }
      }
    } catch (promptErr) {
      if (isMissingDshSessionError(promptErr) && !isNewSession) {
        console.warn('[DeepSeek Harness] DSH 会话已不可用，自动新建并回放上下文：', promptErr && promptErr.message);
        const createPayload = { cwd: workspacePath };
        const preset = cfg().get('dshPanel.chatAgentPreset', '');
        if (preset) createPayload.agentPreset = preset;
        const created = await dshRpc(base, 'session.create', createPayload, 20000);
        const newSid = created && created.sessionId;
        if (!newSid) throw promptErr;
        sid = newSid;
        isNewSession = true;
        lastSeq = 0;
        started = false;
        emitted = false;
        entry.dshSessionId = newSid;
        entry.selection = '';
        entry.lastUserText = currentPrompt;
        entry.lastAttachSig = currentAttachSig;
        entry.pending = true;
        entry.completed = false;
        entry.lastUsedAt = Date.now();
        if (selectionKey) {
          try {
            await selectModelForSession(base, newSid, provider, chatModel, effort);
            entry.selection = selectionKey;
          } catch (_) { /* 模型选择失败不阻断会话恢复，按 DSH 默认模型运行 */ }
        }
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        taskText = fullTaskText || taskText;
        promptContent = buildLmPromptContent(taskText, currentImages);
        await submitPrompt(promptContent);
        progress.report(makeTextPart('⚠️ 原 DSH 会话已不可用，已自动创建新会话并回放本次上下文。\n\n'));
      } else {
        throw promptErr;
      }
    }
    // 不再把「⏳ 已提交给 DeepSeek Harness…」写进用户回答；用不可见标记保留产地识别。
    progress.report(makeTextPart(DSH_ANSWER_MARKER));
    console.log('[DeepSeek Harness] dsh 模型请求已提交，session=' + sid);

    while (Date.now() < deadline) {
      if (token.isCancellationRequested) {
        entry.pending = false;
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        progress.report(makeTextPart('\n\n> ⏹ 已停止等待。任务仍在 DSH 中运行，可到 DSH 面板查看。'));
        return;
      }
      let hist;
      try {
        hist = await fetchSessionHistory(base, sid);
      } catch (e) {
        entry.pending = false;
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        progress.report(makeTextPart('\n\n> ⚠️ 读取 DSH 任务状态失败：' + e.message + '（任务可能仍在运行，可到 DSH 面板查看）'));
        return;
      }
      const events = (hist && Array.isArray(hist.events)) ? hist.events : [];
      const res = applyDshEvents(events, { lastSeq, started, emitted }, progress);
      lastSeq = res.lastSeq;
      started = res.started;
      emitted = res.emitted;
      if (res.ended) {
        const reason = res.endReason;
        if (reason && reason.kind !== 'completed') {
          const errDesc = reason.error ? (reason.error.code + ': ' + reason.error.message) : reason.kind;
          progress.report(makeTextPart('\n\n> ⚠️ DSH 任务未正常完成（' + errDesc + '）。可到 DSH 面板查看。'));
        } else if (!res.emitted) {
          // 静默空回答是上一版最坑的故障形态（事件通道变了却看不出原因），这里明确提示。
          progress.report(makeTextPart('> ⚠️ DSH 本轮没有产生可回写的正文（可能只执行了工具调用）。可到 DSH 面板查看完整执行过程。'));
        }
        console.log('[DeepSeek Harness] dsh 模型请求完成');
        entry.pending = false;
        entry.completed = true;
        try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
        return;
      }
      await sleep(1000);
    }
    entry.pending = false;
    try { await gContext.globalState.update(DSH_MODEL_MAP_KEY, map); } catch (_) {}
    progress.report(makeTextPart('\n\n> ⏱ 超过等待上限（' + Math.round(timeoutMs / 60000) + ' 分钟）仍未完成。任务仍在 DSH 面板运行。'));
  } catch (e) {
    progress.report(makeTextPart('❌ DSH 模型执行出错：' + (e && e.message ? e.message : String(e))));
  }
}

/**
 * 解析 DSH 模型条目 → DeepSeek 官方固定选择；'dsh' 条目返回 null（跟随 VS Code 配置）。
 *
 * 与 DeepSeek 现役模型对齐（2026-09-10 API 变更，模型选择器里只保留现役条目）：
 *  - `deepseek-flash` = DeepSeek-V4.1-Flash（原生多模态），取代旧的 `deepseek-v4-flash`；
 *  - 旧名 `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` 官方仅保留兼容路由
 *    （请求由 V4.1-Flash 承接、按 Flash 计价），DSH 侧**不存在**这两个模型 id，
 *    对应条目已从选择器移除；这里仍解析这些历史 id，兼容老聊天/配置里留存的条目；
 *  - `deepseek-v4-pro` = DeepSeek-V4-Pro-0813，继续提供。
 * 映射值必须是 DSH `llm-deepseek` 配置里实际登记的模型 id——DSH 的
 * `session.selectModel` 会用 `llm.listModels` 校验，选不中的模型会报
 * `session/model-unavailable` 并回落到 DSH 默认模型（见 {@link checkDshModelDrift}）。
 * @param {string} modelId
 * @returns {{provider: string, model: string} | null}
 */
function resolveDshModelSelection(modelId) {
  if (modelId === 'dsh-deepseek-v4-pro') return { provider: 'deepseek-official', model: 'deepseek-v4-pro' };
  if (modelId === 'dsh-deepseek-flash') return { provider: 'deepseek-official', model: 'deepseek-flash' };
  // 历史条目 id（0.8.47 及更早的版本用过）：老会话/设置里可能还留着，继续指向同一模型。
  if (modelId === 'dsh-deepseek-v4-flash') return { provider: 'deepseek-official', model: 'deepseek-flash' };
  if (modelId === 'dsh-deepseek-v4-flash-vision-exp') return { provider: 'deepseek-official', model: 'deepseek-flash' };
  return null;
}

/**
 * 纯函数：把「条目 → DSH 模型」的映射与 DSH 模型目录的 groups
 * 比对，返回未在册的映射。抽出来便于单测（不依赖真实 DSH）。
 * @param {Array<{id: string, models: Array<{id: string}>}>} groups
 * @param {Array<{id: string}>} defs
 * @returns {Array<{entryId: string, provider: string, model: string}>}
 */
function findMissingDshModels(groups, defs) {
  const list = Array.isArray(groups) ? groups : [];
  const missing = [];
  for (const def of defs) {
    const sel = resolveDshModelSelection(def.id);
    if (sel === null) continue; // 'dsh' 条目跟随 DSH 设置，不固定模型
    const group = list.find((g) => g && g.id === sel.provider);
    const hit = group && Array.isArray(group.models) && group.models.some((m) => m && m.id === sel.model);
    if (!hit) missing.push({ entryId: def.id, provider: sel.provider, model: sel.model });
  }
  return missing;
}

/** 新版 DSH 由 models 提供目录；只在找不到新路由时回退，不掩盖认证/服务错误。 */
async function fetchDshModelCatalog(base) {
  const payload = { args: {} };
  let catalog;
  try {
    catalog = await dshRpc(base, 'models/catalog', payload, 15000);
  } catch (error) {
    if (!error?.routeMissing) throw error;
    catalog = await dshRpc(base, 'session/modelCatalog', payload, 15000);
  }
  if (!Array.isArray(catalog?.groups) || catalog.groups.some((group) => (
    !group || typeof group.id !== 'string' || !Array.isArray(group.models) ||
    group.models.some((model) => !model || typeof model.id !== 'string')
  ))) {
    throw new Error('DSH 模型目录格式无效');
  }
  return catalog;
}

/**
 * 校验「VS Code 条目 → DSH 模型 id」的映射在 DSH 里真实存在（每次扩展会话最多一次）。
 *
 * 为什么需要：DSH 的 `session.selectModel` 校验失败时扩展会**静默**回落 DSH 默认模型，
 * 用户只在选择器里看到选项、却不知道实际跑的是别的模型（模型改名后就是这样翻车的）。
 * 这里在 DSH 可达时读一次模型目录（DSH Web 模型选择器的同一数据源），
 * 发现失配就明确告警，避免再次静默。
 * @returns {Promise<void>}
 */
async function checkDshModelDrift() {
  if (dshModelDriftChecked) return;
  try {
    if (!(await checkUrl(getUrl()))) return; // DSH 没在跑：本次不置位，下次提问再查
    const base = await apiBase();
    const catalog = await fetchDshModelCatalog(base);
    dshModelDriftChecked = true; // 拿到确定结论后才置位
    const groups = catalog.groups;
    const missing = findMissingDshModels(groups, DSH_MODEL_DEFS);
    if (missing.length === 0) return;
    const registered = groups
      .filter((g) => g && g.id === 'deepseek-official')
      .flatMap((g) => (g.models || []).map((m) => m.id));
    const text = 'DSH 模型条目与 DSH 在册模型不一致：'
      + missing.map((m) => m.entryId + ' → ' + m.provider + '/' + m.model).join('；')
      + '。DSH 当前在册：' + (registered.length ? registered.join(', ') : '（未配置 deepseek-official）')
      + '。选中这些条目会静默回落 DSH 默认模型，请升级扩展或在 dshPanel.chatModel 里手动指定。';
    console.warn('[DeepSeek Harness] ' + text);
    vscode.window.showWarningMessage(text);
  } catch (e) {
    // 更老的 dsh 没有模型目录、或认证不可用：不打断对话（映射仍按现有约定工作）。
    dshModelDriftChecked = true;
  }
}

/**
 * 为 DSH 会话选择模型（含可选推理档位）；失败静默回退 DSH 默认。
 * @param {string} base
 * @param {string} sid
 * @param {string} provider
 * @param {string} chatModel
 * @param {string} effort
 * @returns {Promise<boolean>}
 */
async function selectModelForSession(base, sid, provider, chatModel, effort) {
  const payload = { sessionId: sid, provider, model: chatModel };
  if (effort) payload.reasoningEffort = effort;
  try {
    await dshRpc(base, 'session.selectModel', payload, 20000);
    return true;
  } catch (_) {
    return false; // 选择失败则用 DSH 默认模型/档位
  }
}

/**
 * VS Code 模型选择器里的 DSH 条目定义——只列 DeepSeek **现役**模型（退役模型不再出现，
 * 否则用户会选到一个 DSH 根本不认的条目并被静默回落）。
 *
 * 成本口径：DeepSeek 官网 Models & Pricing（2026-09 调价后的**峰值价**，每 1M tokens；
 * 非高峰时段为半价）。字段名对齐 vizards 的 toModelCostInfo。
 */
const DSH_MODEL_DEFS = [
  { id: 'dsh', name: 'DSH (DeepSeek Harness)', detail: '默认：跟随 DSH 设置模型 · 档位可配',
    imageInput: true,
    cost: { inputCost: '$0.3', outputCost: '$1.2', cacheCost: '$0.006' } },
  { id: 'dsh-deepseek-flash', name: 'DeepSeek-V4.1-Flash (DSH)',
    detail: 'DSH 模型 id：deepseek-flash · 原生多模态（桥接转发当前轮图片）· 档位 off/low/high/max',
    imageInput: true,
    cost: { inputCost: '$0.3', outputCost: '$1.2', cacheCost: '$0.006' } },
  { id: 'dsh-deepseek-v4-pro', name: 'DeepSeek-V4-Pro (DSH)',
    detail: 'DSH 模型 id：deepseek-v4-pro（V4-Pro-0813）· 档位 off/low/high/max',
    imageInput: false,
    cost: { inputCost: '$1.32', outputCost: '$3.96', cacheCost: '$0.044' } }
];

/**
 * 注册 dsh 语言模型提供方（VS Code 1.94+，vscode.lm）。
 * @param {import('vscode').ExtensionContext} context
 */
function registerDshModelProvider(context) {
  if (!vscode.lm || typeof vscode.lm.registerLanguageModelChatProvider !== 'function') {
    console.warn('[DeepSeek Harness] vscode.lm 不可用，跳过 dsh 语言模型提供方注册');
    return;
  }
  if (!cfg().get('dshPanel.enableDshModel', true)) return;
  try {
    // 关键（借鉴 vizards.deepseek-v4-for-copilot）：提供 onDidChangeLanguageModelChatInformation
    // 事件，并在注册后触发一次——VS Code 会缓存模型信息，若不触发变更事件，
    // 缓存里可能是不含 configurationSchema 的旧数据，导致「推理档位」UI 不渲染。
    const dshModelEmitter = new vscode.EventEmitter();
    // 与 vizards.deepseek-v4-for-copilot 对齐：VS Code 核心依据 provider 返回的
    // languageModelChatInformation 顶级字段渲染「推理档位」配置 pill。成本用合法货币串
    // （避免 '—' 这类非法值），reasoningEffort 属性带 group:'navigation'。
    const dshModelDefs = DSH_MODEL_DEFS;
    const dshReasoningEffortSchema = {
      type: 'string',
      title: '推理档位',
      default: 'high',
      enum: ['none', 'low', 'high', 'max'],
      enumItemLabels: ['关闭（off）', '低', '高', '最高'],
      enumDescriptions: [
        '关闭推理（对应 DSH 档位 off）',
        '低档推理',
        '高档推理（DSH 默认档位）',
        '最高档推理'
      ],
      group: 'navigation'
    };
    const provider = {
      onDidChangeLanguageModelChatInformation: dshModelEmitter.event,
      provideLanguageModelChatInformation(_options, _token) {
        const info = dshModelDefs.map((m) => ({
          id: m.id,
          name: m.name,
          family: 'dsh',
          version: '0.8.9',
          detail: m.detail,
          tooltip: 'DeepSeek Harness：在工作区解析任务、执行工具后解答；模型与推理档位可配置',
          // 上下文/输出上限对齐 DSH 侧实际模型配置（llm-deepseek：contextWindow 1000000、
          // maxTokens 393216）——VS Code 据此决定塞给 DSH 的历史长度，写小了会静默截断。
          maxInputTokens: 1000000,
          maxOutputTokens: 393216,
          // 门控字段（对齐 vizards：isBYOK/isUserSelectable 让模型可被选、可配置）
          isBYOK: true,
          isUserSelectable: true,
          // toolCalling 声明为 true：Agent 模式的模型选择器只列出支持工具的模型。
          // DSH 用自己的工具执行，VS Code 传入的工具（options.tools）一律忽略、不返回工具调用，无冲突。
          // 当前轮图片会作为 image part 转发给 DSH；每个模型按自己的输入模态声明。
          // 若某个旧版 DSH 不接受图片，请求会自动回退为纯文本并在回答中说明，不阻断对话。
          capabilities: { toolCalling: true, imageInput: m.imageInput !== false },
          // 成本信息（对齐 vizards toModelCostInfo 字段，用合法货币串以免核心解析异常）
          priceCategory: 'low',
          ...m.cost,
          // 模型配置 schema：让 VS Code 在模型选择器里显示「推理档位」下拉，
          // 用户选中值经 options.modelConfiguration.reasoningEffort 传回 provider。
          configurationSchema: { properties: { reasoningEffort: dshReasoningEffortSchema } }
        }));
        // 落盘实际返回的 provider info，便于确认 configurationSchema 是否传给 VS Code。
        try {
          const dbgDir = path.join(os.homedir(), '.dsh-debug');
          fs.mkdirSync(dbgDir, { recursive: true });
          fs.writeFileSync(path.join(dbgDir, 'provider-info.json'), JSON.stringify({ ts: Date.now(), models: info }, null, 2), 'utf8');
        } catch (_) { /* 忽略 */ }
        return info;
      },
      provideLanguageModelChatResponse(model, messages, options, progress, token) {
        return handleDshModelRequest(model, messages, options, progress, token);
      },
      provideTokenCount(_model, text, _token) {
        const s = typeof text === 'string' ? text : (text && text.value ? text.value : '');
        return Promise.resolve(Math.max(1, Math.ceil(String(s).length / 3)));
      }
    };
    context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider('dsh', provider));
    // ① 激活 Copilot Chat（若已安装），确保模型信息的实时监听器存在；
    // ② 多次触发变更事件 + 主动 selectChatModels 强制重查，覆盖核心/聊天扩展的模型缓存。
    try {
      const copilotChat = vscode.extensions.getExtension('github.copilot-chat');
      if (copilotChat) {
        copilotChat.activate().then(() => {
          setTimeout(() => { try { dshModelEmitter.fire(); } catch (_) { /* 已释放则忽略 */ } }, 50);
        }).catch(() => { /* 无监听器则忽略 */ });
      }
    } catch (_) { /* 未安装或无监听器则忽略 */ }
    [300, 1200, 3000, 6000].forEach((ms) => {
      setTimeout(() => { try { dshModelEmitter.fire(); } catch (_) { /* 已释放则忽略 */ } }, ms);
    });
    setTimeout(() => { try { vscode.lm.selectChatModels({ vendor: 'dsh' }).catch(() => {}); } catch (_) { /* 忽略 */ } }, 700);
    context.subscriptions.push(dshModelEmitter);
    dshModelProviderRegistered = true;
    console.log('[DeepSeek Harness] dsh 语言模型提供方已注册（模型选择器可见），已触发模型信息刷新');
  } catch (e) {
    console.error('[DeepSeek Harness] 注册 dsh 语言模型提供方失败：', e);
  }
}

/**
 * 诊断：列出 VS Code 语言模型注册表里的模型及其 metadata（含 configurationSchema 是否存在），
 * 与 vizards（vendor=deepseek）对比，用于定位「推理档位」UI 不渲染的原因。
 */
async function diagnoseModels() {
  // 固定输出到用户主目录（不依赖当前工作区，保证一定可找到）
  const debugDir = path.join(os.homedir(), '.dsh-debug');
  try {
    fs.mkdirSync(debugDir, { recursive: true });
    const all = await vscode.lm.selectChatModels();
    const vendors = {};
    for (const m of all || []) {
      const obj = m;
      const vendor = String(obj.vendor || '?');
      vendors[vendor] = vendors[vendor] || [];
      const meta = obj.metadata !== undefined ? obj.metadata : null;
      vendors[vendor].push({
        id: obj.id,
        name: obj.name,
        family: obj.family,
        version: obj.version,
        maxInputTokens: obj.maxInputTokens,
        maxOutputTokens: obj.maxOutputTokens,
        priceCategory: obj.priceCategory,
        category: obj.category,
        inputCost: obj.inputCost,
        outputCost: obj.outputCost,
        cacheCost: obj.cacheCost,
        capabilities: obj.capabilities,
        isUserSelectable: obj.isUserSelectable,
        isBYOK: obj.isBYOK,
        hasConfigSchema: !!(meta && meta.configurationSchema),
        metaKeys: meta ? Object.keys(meta) : [],
        metaPreview: meta ? JSON.stringify(meta).slice(0, 500) : null,
        objKeys: Object.keys(obj)
      });
    }
    const file = path.join(debugDir, 'models-diagnose.json');
    fs.writeFileSync(file, JSON.stringify({ ts: Date.now(), vendors }, null, 2), 'utf8');
    vscode.window.showInformationMessage('模型注册表诊断已写入：' + file);
  } catch (e) {
    vscode.window.showErrorMessage('诊断失败：' + (e && e.message ? e.message : String(e)));
  }
}

/**
 * 「DSH 状态」诊断命令：报告模型提供方注册情况、DSH 连通性与当前模型配置。
 */
async function showChatStatus() {
  const reachable = await checkUrl(getUrl());
  const provider = cfg().get('dshPanel.chatProvider', '');
  const model = cfg().get('dshPanel.chatModel', '');
  const effort = cfg().get('dshPanel.dshReasoningEffort', '');
  const lines = [
    'DeepSeek Harness DSH 状态',
    'DSH 服务可达: ' + (reachable ? '是 (' + getUrl() + ')' : '否'),
    'Web 认证: ' + (await authStatusText()),
    'dsh 语言模型提供方: ' + (dshModelProviderRegistered ? '已注册（模型选择器可见）' : '未注册'),
    '模型配置: provider=' + (provider || '(跟随 DSH 默认)') + ' / model=' + (model || '(跟随 DSH 默认)'),
    '推理档位: ' + (effort || '(跟随 DSH 默认)'),
    '已映射聊天数: ' + Object.keys(gContext.globalState.get(DSH_MODEL_MAP_KEY) || {}).length
  ];
  vscode.window.showInformationMessage(lines.join('\n'), { modal: false });
}

/**
 * 生成认证状态的诊断文本（「DSH 状态」命令用）。
 * @returns {Promise<string>}
 */
async function authStatusText() {
  const proxy = await ensureAuthProxy();
  if (!proxy) {
    return '未启用受管认证代理（目标非回环地址，或远程场景已在设置中关闭），面板走直连';
  }
  const s = proxy.status();
  const mode = s.remoteMode ? '远程模式' : '本地模式';
  if (proxy.hasCookieForBase()) {
    return '已认证（' + mode + '受管代理 ' + s.proxy + '）';
  }
  if (!s.tokenKnown) {
    return '未认证（尚未捕获 dsh 启动令牌；若 dsh 正在运行且返回 401，请重启 dsh web 由扩展接管）';
  }
  return '令牌已捕获，Cookie 换发中/失败（' + mode + '受管代理 ' + s.proxy + '）';
}

function activate(context) {
  gContext = context;
  registerDshModelProvider(context);

  const provider = {
    resolveWebviewView(view) {
      activeView = view;
      view.title = 'DeepSeek Harness';

      view.webview.options = {
        enableScripts: true
      };

      render(view);

      // DSH 页面（iframe）内点击外部链接时，由 dsh-open-links 插件通过
      // postMessage 逐级转发到这里，用系统默认浏览器打开。
      view.webview.onDidReceiveMessage((m) => handleWebviewMessage(m, view.webview));

      const cfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('dshPanel')) {
          render(view);
        } else if (e.affectsConfiguration('editor.fontSize')) {
          // 仅字号变化时不重载 iframe（避免打断当前对话），只推送新的缩放值。
          view.webview.postMessage({ type: 'dsh-font-scale', scale: getFontScale() });
        }
      });

      view.onDidDispose(() => {
        cfgSub.dispose();
        if (activeView === view) {
          activeView = null;
        }
      });
    }
  };

  const viewSub = vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
    webviewOptions: { retainContextWhenHidden: true }
  });

  // 编辑器标签页模式：在编辑器区域以标签页打开 DSH（页面宽度最大化、可右键 Pin 住）。
  // 复用侧边栏的渲染与消息逻辑，单例：已打开则聚焦，未打开则新建。
  const openInTabCmd = vscode.commands.registerCommand('dshPanel.openInTab', async () => {
    if (activeTab) {
      activeTab.reveal();
      return;
    }
    // 在当前活跃编辑器所在的列打开（不另开一栏）；无活跃编辑器时用第一列。
    const column = (vscode.window.activeTextEditor && vscode.window.activeTextEditor.viewColumn) || vscode.ViewColumn.One;
    const panel = vscode.window.createWebviewPanel(
      'dsh.tab',
      'DeepSeek Harness',
      column,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    activeTab = panel;
    // 标签页接管 DSH：侧边栏若已打开则改为占位，避免双 webview 同时加载 DSH 互斥。
    if (activeView) {
      activeView.description = '在标签页中打开';
      activeView.webview.html = buildSuspendedHtml();
    }
    let disposed = false;
    const reloadTab = async () => {
      if (disposed) return;
      panel.webview.html = buildLoadingHtml();
      try {
        const r = await preparePanelHtml(true);
        if (disposed) return;
        panel.webview.html = r.ok ? r.html : buildErrorHtml(r.reason);
      } catch (e) {
        if (disposed) return;
        console.error('[DeepSeek Harness] 标签页渲染失败：', e);
        panel.webview.html = buildErrorHtml('标签页渲染失败：' + (e && e.message ? e.message : String(e)));
      }
    };
    tabReloadFn = reloadTab;

    const cfgSub = vscode.workspace.onDidChangeConfiguration((e) => {
      if (disposed) return;
      if (e.affectsConfiguration('dshPanel')) {
        reloadTab();
      } else if (e.affectsConfiguration('editor.fontSize')) {
        // 仅字号变化时不重载 iframe（避免打断当前对话），只推送新的缩放值。
        panel.webview.postMessage({ type: 'dsh-font-scale', scale: getFontScale() });
      }
    });

    panel.onDidDispose(() => {
      disposed = true;
      cfgSub.dispose();
      if (activeTab === panel) activeTab = null;
      if (tabReloadFn === reloadTab) tabReloadFn = null;
      // 标签页关闭后，恢复侧边栏（若侧边栏仍存在）。
      if (activeView) {
        render(activeView);
      }
    });
    panel.webview.onDidReceiveMessage((m) => handleWebviewMessage(m, panel.webview));

    await reloadTab();
  });

  const refreshCmd = vscode.commands.registerCommand('dshPanel.refresh', () => {
    if (activeView) {
      // 始终重载面板页面：render 会重建 iframe 重新加载 DSH Web GUI；
      // 服务在线时 ensureRunningOnce 仅复用不重启，不影响 dsh web 进程与运行中的任务。
      render(activeView);
    } else {
      vscode.window.showInformationMessage('DeepSeek Harness 面板尚未打开，请先点击侧边栏图标。');
    }
  });

  const openBrowserCmd = vscode.commands.registerCommand('dshPanel.openInBrowser', async () => {
    vscode.env.openExternal(vscode.Uri.parse(await resolveBrowserUrl()));
  });

  const restartCmd = vscode.commands.registerCommand('dshPanel.restart', async () => {
    if (!activeView) {
      vscode.window.showInformationMessage('DeepSeek Harness 面板尚未打开，请先点击侧边栏图标。');
      return;
    }
    const view = activeView;

    // dsh 正在运行、且不是本窗口启动时，重启会中断其他窗口的任务，先征得确认。
    // dsh 未运行、或本就是本窗口启动时，无需确认直接重启/启动。
    const running = await checkUrl(getUrl());
    if (running && !managedChild) {
      const choice = await vscode.window.showWarningMessage(
        '当前 dsh web 不是由本窗口启动的，重启会中断所有正在使用它的窗口及其任务。确定要重启吗？',
        { modal: true },
        '重启'
      );
      if (choice !== '重启') {
        return;
      }
    }

    view.description = '正在重启';
    view.webview.html = buildLoadingHtml();

    const installed = await ensureDshInstalled();
    if (activeView !== view) return;
    if (!installed) {
      view.description = '未安装 dsh';
      view.webview.html = buildErrorHtml('未检测到 DeepSeek Harness (dsh)，无法重启。请先安装后重试。');
      return;
    }

    const ok = await restartDsh();
    if (activeView !== view) return;
    if (ok) {
      registerWorkspace().catch(() => {});
      const target = await resolvePanelTarget(false);
      if (activeView !== view) return;
      if (target.unauthorized) {
        maybeGuideAuth(false);
        view.description = '等待认证';
        view.webview.html = buildErrorHtml('dsh web 需要浏览器认证，且当前实例无法静默认证。请查看通知提示完成接管或粘贴认证链接。');
        return;
      }
      if (target.forwardFailed) {
        view.description = '无法加载';
        view.webview.html = buildErrorHtml(target.reason);
        return;
      }
      view.description = dshConnectionHint(getUrl());
      try {
        view.webview.html = buildIframeHtml(target.displayUrl, getFontScale(), fileLinkAction());
      } catch (e) {
        view.description = '无法加载';
        view.webview.html = buildErrorHtml(e.message);
      }
    } else {
      view.description = '重启失败';
      view.webview.html = buildErrorHtml('重启 dsh web 后仍无法连接，请确认端口未被占用或 dsh 可正常启动。');
    }
  });

  // VS Code 切换工作区（文件夹）时，把新工作区也注册进 DSH 列表。
  const wsSub = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    registerWorkspace().catch(() => {});
  });

  // 发送选中内容到 DSH 对话框
  const sendSelectionCmd = vscode.commands.registerCommand('dsh.sendSelection', async () => {
    const editor = vscode.window.activeTextEditor;
    // 发送目标：优先编辑器标签页，其次侧边栏面板。
    const target = activeTab || activeView;
    if (!editor || !target) {
      vscode.window.showWarningMessage('请先打开 DeepSeek Harness 面板或标签页并选中代码');
      return;
    }
    const selection = editor.selection;
    if (selection.isEmpty) {
      vscode.window.showWarningMessage('请先选中代码片段');
      return;
    }
    const document = editor.document;
    const selectedText = document.getText(selection);
    const filePath = document.uri.fsPath;
    const startLine = selection.start.line + 1;
    const endLine = selection.end.line + 1;
    
    const ok = await target.webview.postMessage({
      type: 'insert-selection',
      filePath: filePath,
      startLine: startLine,
      endLine: endLine,
      content: selectedText,
      language: document.languageId
    });

    if (ok) {
      vscode.window.showInformationMessage('已发送选中内容到 DSH，等待面板转发…');
    } else {
      vscode.window.showErrorMessage('发送失败：DSH 面板 webview 未就绪，请先打开面板并等待加载完成');
    }
  });

  const diagnoseModelsCmd = vscode.commands.registerCommand('dshPanel.diagnoseModels', () => {
    diagnoseModels().catch((e) => vscode.window.showErrorMessage('诊断失败：' + (e && e.message ? e.message : String(e))));
  });

  const chatStatusCmd = vscode.commands.registerCommand('dshPanel.chatStatus', () => {
    showChatStatus().catch((e) => vscode.window.showErrorMessage('检查 DSH 状态失败：' + (e && e.message ? e.message : String(e))));
  });

  const resetChatCmd = vscode.commands.registerCommand('dshPanel.resetChatMapping', async () => {
    if (gContext) {
      await gContext.globalState.update(DSH_MODEL_MAP_KEY, {});
    }
    vscode.window.showInformationMessage('已重置 DSH 会话映射：下次提问将创建新的 DSH 会话。');
  });

  context.subscriptions.push(viewSub, openInTabCmd, refreshCmd, openBrowserCmd, restartCmd, wsSub, sendSelectionCmd, chatStatusCmd, diagnoseModelsCmd, resetChatCmd);
}

function deactivate() {
  // 扩展停用时，按配置决定是否结束由本扩展启动的 dsh 进程。
  const killOnDispose = cfg().get('dshPanel.killOnDispose', true);
  if (killOnDispose && managedChild) {
    killTree(managedChild);
    managedChild = null;
  }
  // 关闭受管认证代理（令牌已缓存进 globalState，下次启动可无感复用）。
  if (authProxy) {
    const p = authProxy;
    authProxy = null;
    p.close().catch(() => {});
  }
}

module.exports = { activate, deactivate };

// 仅供测试钩子使用（打包体积无影响；运行时行为不变）。
module.exports.__internals = {
  createAuthProxy,
  ensureAuthProxy,
  learnDshToken,
  extractTokenParam,
  apiBase,
  normAuthority,
  startDshAndWaitReady,
  clipboardPluginFiles,
  clipboardPluginVersion,
  ensureClipboardPlugin,
  CLIPBOARD_PLUGIN_NAME,
  CLIPBOARD_PLUGIN_SOURCE,
  fileLinkPluginFiles,
  fileLinkPluginVersion,
  ensureFileLinkPlugin,
  FILE_LINK_PLUGIN_NAME,
  fileLinkAction,
  openExternalPluginFiles,
  openExternalPluginVersion,
  ensureOpenExternalPlugin,
  OPEN_EXTERNAL_PLUGIN_NAME,
  OPEN_EXTERNAL_PLUGIN_SOURCE,
  buildIframeHtml,
  handleWebviewMessage,
  resolveWorkspaceTarget,
  normalizeLinkPath,
  isInsideFolder,
  jsonForScript,
  DSH_MODEL_DEFS,
  fetchDshModelCatalog,
  resolveDshModelSelection,
  findMissingDshModels,
  checkDshModelDrift,
  registerDshModelProvider,
  dshRpc,
  httpPostJson,
  fetchSessionHistory,
  dshEventText,
  applyDshEvents,
  replayDshAnswer,
  lmImagesFromMessage,
  collectCurrentLmImages,
  lmImagesSignature,
  buildLmPromptContent,
  isMissingDshSessionError,
  isDshImageRejectedError,
  buildDshTaskText,
  lmMessageText,
  isDshProducedAnswer,
  DSH_ANSWER_MARKER,
  sanitizeCommand,
  getHost,
  getPort,
  getDshCommand,
  shellCommandText,
  parseRegInstallLocations,
  parseRegKeyPaths,
  parseRegSubkeyDirs,
  expandRegEnv,
  windowsDirname,
  pickDesktopCli,
  probeDesktopDshCli,
  findDesktopDshCli,
  resolveDshInvocation,
  runCommandOk,
  runCommandOutput,
  isLocalLoopbackTarget,
  needsPortForwarding,
  toClientUrl,
  authProxyWanted,
  resolvePanelTarget,
  resolveBrowserUrl,
  probeDirectIndexStatus,
  getUrl
};
