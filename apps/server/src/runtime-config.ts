import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, resolve } from "node:path";

export const DEFAULT_SERVER_HOST = "127.0.0.1";
export const DEFAULT_SERVER_PORT = 8787;

export interface ServerBinding {
  host: string;
  port: number;
  exposedToNetwork: boolean;
}

export interface PikafishRuntime {
  executablePath: string;
  workingDirectory: string;
  source: "configured" | "bundled" | "path";
}

export interface LanAuthRuntime {
  required: boolean;
  token?: string;
}

export class RuntimeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeConfigError";
  }
}

function isValidHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253 || host.endsWith(".")) {
    return false;
  }
  return host.split(".").every(
    (label) =>
      label.length > 0 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(label),
  );
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.toLowerCase();
  if (normalized === "localhost" || normalized === "::1") {
    return true;
  }
  const octets = normalized.split(".");
  return (
    isIP(normalized) === 4 &&
    octets.length === 4 &&
    Number.parseInt(octets[0] ?? "", 10) === 127
  );
}

export function resolveServerBinding(
  environment: NodeJS.ProcessEnv = process.env,
): ServerBinding {
  const rawHost = environment.HOST;
  const host = rawHost === undefined || rawHost === "" ? DEFAULT_SERVER_HOST : rawHost;
  if (
    host !== host.trim() ||
    (!isIP(host) && !isValidHostname(host)) ||
    /[/:\\\s\0]/u.test(isIP(host) === 6 ? host.replaceAll(":", "") : host)
  ) {
    throw new RuntimeConfigError(
      "HOST 必须是纯主机名或 IP 地址，不能包含协议、端口、路径或空白字符。",
    );
  }

  const rawPort = environment.PORT ?? String(DEFAULT_SERVER_PORT);
  if (!/^\d{1,5}$/u.test(rawPort)) {
    throw new RuntimeConfigError("PORT 必须是 1 到 65535 之间的整数。");
  }
  const port = Number.parseInt(rawPort, 10);
  if (port < 1 || port > 65_535) {
    throw new RuntimeConfigError("PORT 必须是 1 到 65535 之间的整数。");
  }

  const exposedToNetwork = !isLoopbackHost(host);
  const allowLan = environment.DS_COMPANION_ALLOW_LAN?.trim().toLowerCase() === "true";
  if (exposedToNetwork && !allowLan) {
    throw new RuntimeConfigError(
      "拒绝监听非回环地址。若确实要供同一局域网访问，请显式设置 DS_COMPANION_ALLOW_LAN=true；不要在公共网络使用。",
    );
  }

  return { host, port, exposedToNetwork };
}

export function resolveLanAuthRuntime(
  binding: ServerBinding,
  environment: NodeJS.ProcessEnv = process.env,
): LanAuthRuntime {
  if (!binding.exposedToNetwork) return { required: false };
  const token = environment.DS_LAN_TOKEN;
  if (
    typeof token !== "string" ||
    token.length < 24 ||
    token.length > 256 ||
    /[\r\n\0]/u.test(token)
  ) {
    throw new RuntimeConfigError(
      "局域网模式要求 DS_LAN_TOKEN 为 24 到 256 个字符。请让启动脚本生成配对码；配对码不得放入 URL。",
    );
  }
  return { required: true, token };
}

function bundledExecutableNames(
  platform: NodeJS.Platform,
  architecture: string,
): string[] {
  if (platform === "win32") {
    return architecture === "arm64"
      ? ["Windows/pikafish-armv8.exe", "Windows/pikafish.exe"]
      : ["Windows/pikafish-avx2.exe", "Windows/pikafish.exe"];
  }
  if (platform === "darwin") {
    return architecture === "arm64"
      ? ["macOS/pikafish-armv8", "macOS/pikafish"]
      : ["macOS/pikafish-avx2", "macOS/pikafish"];
  }
  if (platform === "linux") {
    return architecture === "arm64"
      ? ["Linux/pikafish-armv8", "Linux/pikafish"]
      : ["Linux/pikafish-avx2", "Linux/pikafish"];
  }
  if (platform === "android") {
    return ["Android/pikafish-armv8", "Android/pikafish"];
  }
  return [];
}

export function resolvePikafishRuntime(options: {
  projectRoot: string;
  configuredPath?: string;
  configuredWorkingDirectory?: string;
  platform?: NodeJS.Platform;
  architecture?: string;
  pathExists?: (path: string) => boolean;
}): PikafishRuntime {
  const platform = options.platform ?? process.platform;
  const architecture = options.architecture ?? process.arch;
  const pathExists = options.pathExists ?? existsSync;
  const engineRoot = resolve(options.projectRoot, "engines/pikafish");
  const configuredPath = options.configuredPath?.trim();

  if (configuredPath) {
    const executablePath = resolve(options.projectRoot, configuredPath);
    const configuredCwd = options.configuredWorkingDirectory?.trim();
    return {
      executablePath,
      workingDirectory: configuredCwd
        ? resolve(options.projectRoot, configuredCwd)
        : dirname(executablePath),
      source: "configured",
    };
  }

  for (const relativePath of bundledExecutableNames(platform, architecture)) {
    const executablePath = resolve(engineRoot, relativePath);
    if (pathExists(executablePath)) {
      return {
        executablePath,
        workingDirectory: options.configuredWorkingDirectory?.trim()
          ? resolve(options.projectRoot, options.configuredWorkingDirectory)
          : engineRoot,
        source: "bundled",
      };
    }
  }

  return {
    executablePath: platform === "win32" ? "pikafish.exe" : "pikafish",
    workingDirectory: options.configuredWorkingDirectory?.trim()
      ? resolve(options.projectRoot, options.configuredWorkingDirectory)
      : pathExists(engineRoot)
        ? engineRoot
        : options.projectRoot,
    source: "path",
  };
}
