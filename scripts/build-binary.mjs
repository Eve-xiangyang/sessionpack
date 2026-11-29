import { spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const os = process.env.SPK_OS ?? (process.platform === "darwin" ? "macos" : process.platform === "win32" ? "win" : "linux");
const arch = process.env.SPK_ARCH ?? (process.arch === "x64" ? "x64" : process.arch === "arm64" ? "arm64" : process.arch);
const target = process.env.SPK_TARGET ?? `bun-${process.platform}-${process.arch}`;
const suffix = os === "win" ? ".exe" : "";
const output = join(root, "dist", `spk-${os}-${arch}${suffix}`);
const args = [
  "build",
  join(root, "packages/cli/src/index.ts"),
  "--compile",
  `--target=${target}`,
  `--outfile=${output}`,
];
let result = spawnSync(process.env.SPK_BUN || "bun", args, { stdio: "inherit", cwd: root });
if (result.error && result.error.code === "ENOENT") {
  result = spawnSync("npx", ["--yes", "bun@1.4.5", ...args], { stdio: "inherit", cwd: root });
}
if (result.status !== 0) process.exit(result.status ?? 1);
if (os !== "win") chmodSync(output, 0o755);
const selfTest = spawnSync(output, ["--self-test"], { stdio: "inherit" });
if (selfTest.status !== 0) process.exit(selfTest.status ?? 1);
console.log(output);
