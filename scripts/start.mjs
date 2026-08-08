#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PROJECT_ROOT = resolve(dirname(SCRIPT_PATH), "..");
const MINIMUM_NODE_MAJOR = 24;

const HELP = `
DS 娘象棋跨平台源码启动器

用法：node scripts/start.mjs [选项]

  --mode desktop|lan|termux  desktop/termux 仅本机；lan 供同一局域网设备访问
  --host <主机或 IP>         desktop 默认 127.0.0.1；lan 默认 0.0.0.0
  --port <1-65535>           默认 8787
  --install                  缺少依赖时自动执行 npm install
  --no-install               缺少依赖时直接退出，不询问
  --skip-build               复用已有 apps/web/dist（不存在时会退出）
  --help                     显示帮助
`;

function takeValue(argv, index, option) {
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`${option} 缺少参数。`);
  }
  return value;
}

export function parseLaunchArguments(argv) {
  const options = {
    mode: "desktop",
    host: undefined,
    port: 8787,
    install: undefined,
    skipBuild: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === "--mode") {
      options.mode = takeValue(argv, index, option);
      index += 1;
    } else if (option === "--host") {
      options.host = takeValue(argv, index, option);
      index += 1;
    } else if (option === "--port") {
      const value = takeValue(argv, index, option);
      if (!/^\d{1,5}$/u.test(value)) {
        throw new Error("--port 必须是 1 到 65535 之间的整数。");
      }
      options.port = Number.parseInt(value, 10);
      index += 1;
    } else if (option === "--install") {
      if (options.install === false) {
        throw new Error("--install 与 --no-install 不能同时使用。");
      }
      options.install = true;
    } else if (option === "--no-install") {
      if (options.install === true) {
        throw new Error("--install 与 --no-install 不能同时使用。");
      }
      options.install = false;
    } else if (option === "--skip-build") {
      options.skipBuild = true;
    } else if (option === "--help" || option === "-h") {
      options.help = true;
    } else {
      throw new Error(`未知参数：${option}`);
    }
  }
  return options;
}

function isLoopback(host) {
  if (host.toLowerCase() === "localhost" || host === "::1") return true;
  return isIP(host) === 4 && host.split(".")[0] === "127";
}

function validHost(host) {
  if (host !== host.trim() || host.length === 0 || /[\s/\\\0]/u.test(host)) {
    return false;
  }
  if (isIP(host)) return true;
  return host.length <= 253 && host.split(".").every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(label),
  );
}

export function resolveLaunchPolicy(options) {
  if (!["desktop", "lan", "termux"].includes(options.mode)) {
    throw new Error("--mode 只支持 desktop、lan 或 termux。");
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535) {
    throw new Error("--port 必须是 1 到 65535 之间的整数。");
  }
  const host = options.host ?? (options.mode === "lan" ? "0.0.0.0" : "127.0.0.1");
  if (!validHost(host)) {
    throw new Error("--host 必须是纯主机名或 IP，不能包含协议、端口或路径。");
  }
  const exposedToNetwork = !isLoopback(host);
  if (exposedToNetwork && options.mode !== "lan") {
    throw new Error("非回环地址只能与 --mode lan 一起使用，以确认这是有意开放局域网访问。");
  }
  if (options.mode === "lan" && !exposedToNetwork) {
    throw new Error("--mode lan 需要非回环地址；省略 --host 即可使用 0.0.0.0。");
  }
  return {
    ...options,
    host,
    exposedToNetwork,
    allowLan: exposedToNetwork,
  };
}

export function formatHttpUrl(host, port) {
  const formattedHost = isIP(host) === 6 ? `[${host.replaceAll("%", "%25")}]` : host;
  return `http://${formattedHost}:${port}/`;
}

function privateIPv4(address) {
  const [first = 0, second = 0] = address.split(".").map(Number);
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 100 && second >= 64 && second <= 127)
  );
}

export function discoverLanUrls(port, interfaces = networkInterfaces()) {
  const addresses = [];
  for (const records of Object.values(interfaces)) {
    for (const record of records ?? []) {
      if (!record.internal && record.family === "IPv4") addresses.push(record.address);
    }
  }
  const preferred = addresses.filter(privateIPv4);
  return [...new Set(preferred.length > 0 ? preferred : addresses)].map((address) =>
    formatHttpUrl(address, port),
  );
}

export function resolveLanToken(policy, environment = process.env, generate = randomBytes) {
  if (!policy.allowLan) return { token: undefined, generated: false };
  const configured = environment.DS_LAN_TOKEN;
  if (configured !== undefined) {
    if (
      configured.length < 24 ||
      configured.length > 256 ||
      /[\r\n\0]/u.test(configured)
    ) {
      throw new Error("DS_LAN_TOKEN 必须是 24 到 256 个字符且不能包含换行。");
    }
    return { token: configured, generated: false };
  }
  return { token: generate(24).toString("base64url"), generated: true };
}

function dependenciesPresent() {
  return [
    join(PROJECT_ROOT, "node_modules/fastify/package.json"),
    join(PROJECT_ROOT, "node_modules/vite/package.json"),
    join(PROJECT_ROOT, "node_modules/react/package.json"),
  ].every(existsSync);
}

function npmCommand() {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function ensureNpmAvailable() {
  const result = spawnSync(npmCommand(), ["--version"], {
    cwd: PROJECT_ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error("找不到 npm。请安装包含 npm 的 Node.js 24，然后重试。");
  }
}

async function run(command, args, environment = process.env) {
  const child = spawn(command, args, {
    cwd: PROJECT_ROOT,
    env: environment,
    stdio: "inherit",
    windowsHide: true,
  });
  const code = await new Promise((resolveCode, reject) => {
    child.once("error", reject);
    child.once("exit", (exitCode, signal) =>
      resolveCode(exitCode ?? (signal ? 1 : 0)),
    );
  });
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} 运行失败（退出码 ${code}）。`);
  }
}

async function confirmInstall() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question("缺少 npm 依赖。现在执行 npm install？[Y/n] ");
    return answer.trim() === "" || /^[yY](?:es)?$/u.test(answer.trim());
  } finally {
    prompt.close();
  }
}

async function ensureDependencies(installPreference) {
  if (dependenciesPresent()) return;
  console.warn("未找到完整的 node_modules，项目还不能启动。");
  const install = installPreference ?? (await confirmInstall());
  if (!install) {
    throw new Error("依赖未安装。请执行 npm install，或重新运行时加入 --install。");
  }
  ensureNpmAvailable();
  await run(npmCommand(), ["install"]);
  if (!dependenciesPresent()) {
    throw new Error("npm install 已结束，但关键依赖仍不完整。");
  }
}

function printAddresses(policy) {
  if (!policy.exposedToNetwork) {
    const label = policy.mode === "termux" ? "安卓本机地址" : "本机地址";
    console.log(`${label}：${formatHttpUrl(policy.host, policy.port)}`);
    return;
  }

  console.warn("\n⚠ 已显式开启局域网模式。私有 API 和 WebSocket 必须先用配对码换取 HttpOnly 会话。");
  console.warn("  仅在可信的家庭/私人网络使用；不要做公网端口映射，也不要在公共 Wi-Fi 开放。");
  console.warn("  局域网 IP 的普通 HTTP 通常不是安全上下文：可浏览，但 Service Worker 和 PWA 安装不保证可用。");
  console.warn("  如需在安卓安装 PWA，请优先在 Termux 本机运行，或自行配置可信 HTTPS 反向代理。\n");
  const urls = policy.host === "0.0.0.0"
    ? discoverLanUrls(policy.port)
    : [formatHttpUrl(policy.host, policy.port)];
  if (urls.length === 0) {
    console.log(`监听地址：${formatHttpUrl(policy.host, policy.port)}`);
    console.log("未发现可显示的局域网 IPv4；请在系统网络设置中查看本机地址。");
  } else {
    console.log("安卓/其他设备可尝试打开：");
    for (const url of urls) console.log(`  ${url}`);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseLaunchArguments(argv);
  if (parsed.help) {
    console.log(HELP.trim());
    return;
  }
  const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  if (major < MINIMUM_NODE_MAJOR) {
    throw new Error(`需要 Node.js 24 或更高版本；当前是 ${process.version}。`);
  }
  const policy = resolveLaunchPolicy(parsed);
  const lanToken = resolveLanToken(policy);
  if (lanToken.generated) {
    console.log("\n本次局域网配对码（仅在主机终端显示一次，请在手机配对页手动输入）：");
    console.log(`  ${lanToken.token}`);
    console.log("请勿把配对码放进 URL、截图或聊天记录。服务重启后会自动生成新码。\n");
  }
  await ensureDependencies(policy.install);
  ensureNpmAvailable();

  const webIndex = join(PROJECT_ROOT, "apps/web/dist/index.html");
  if (!policy.skipBuild) {
    console.log("正在从源码构建 Web/PWA…");
    await run(npmCommand(), ["run", "build"]);
  } else if (!existsSync(webIndex)) {
    throw new Error("--skip-build 需要已有 apps/web/dist。请移除此参数先构建一次。");
  }

  printAddresses(policy);
  console.log("Pikafish 是可选组件；当前平台找不到引擎时会安全降级到内置棋手。可用 PIKAFISH_PATH/PIKAFISH_CWD 指定本机版本。");
  console.log("按 Ctrl+C 停止服务。启动器不会显示模型密钥。\n");

  const environment = {
    ...process.env,
    HOST: policy.host,
    PORT: String(policy.port),
    DS_COMPANION_ALLOW_LAN: policy.allowLan ? "true" : "false",
    ...(lanToken.token ? { DS_LAN_TOKEN: lanToken.token } : {}),
  };
  await run(process.execPath, [join(PROJECT_ROOT, "apps/server/src/index.ts")], environment);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    console.error(`\n启动失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
