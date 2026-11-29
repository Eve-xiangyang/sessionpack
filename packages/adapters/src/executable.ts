import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import type { AdapterManifest } from "./registry.js";

export function resolveSpkExecutable(): string {
  if (process.env.SPK_EXECUTABLE) return realpathSync(process.env.SPK_EXECUTABLE);
  const executable = basename(process.execPath).toLowerCase();
  if (!/^node(\.exe)?$/.test(executable)) return realpathSync(process.execPath);
  const located = spawnSync("which", ["spk"], { encoding: "utf8" });
  const path = located.status === 0 ? located.stdout.trim() : "";
  if (path) return realpathSync(path);
  throw new Error("无法解析 spk 绝对路径；请先安装 spk，或设置 SPK_EXECUTABLE");
}

export interface McpConnectorConfig {
  name: string;
  transport: "stdio";
  command: string;
  args: string[];
  env: { SPK_ROOT: string };
}

export function mcpConnectorConfig(manifest: AdapterManifest, cwd: string, executable = resolveSpkExecutable()): McpConnectorConfig {
  if (!manifest.mcp) throw new Error(`${manifest.id} 没有 MCP 接入面`);
  const configured = manifest.mcp.server;
  const args = Array.isArray(configured.args) ? configured.args.map(String) : ["mcp", "--stdio"];
  return {
    name: manifest.id === "doubao" ? "sessionpack" : manifest.id,
    transport: "stdio",
    command: executable,
    args,
    env: { SPK_ROOT: cwd },
  };
}

export function renderConnectorInstructions(manifest: AdapterManifest, config: McpConnectorConfig): string {
  return `SessionPack ${manifest.name} 连接器配置（绝对路径，STDIO）：

${JSON.stringify(config, null, 2)}

使用方式：
1. 打开豆包电脑版，不要使用网页版或手机版。
2. 新建自定义连接器，选择 STDIO / 本地命令。
3. 命令填 ${config.command}
4. 参数填 ${config.args.join(" ")}
5. 环境变量 SPK_ROOT=${config.env.SPK_ROOT}
6. 保存后新开对话，第一轮要求模型调用 spk_get_packet。

网页版不支持本机 MCP 连接器；网页版请使用扩展或手工交接。
提示模型的第一轮指令：
“先调用 spk_get_packet 读取当前 SessionPack，再继续任务；不要重复‘试过但不要重复’中的失败方案。”
`;
}
