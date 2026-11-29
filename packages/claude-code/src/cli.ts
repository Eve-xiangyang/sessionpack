import { runCli } from "@spk/cli";

runCli().catch((error) => {
  process.stderr.write(`spk 错误: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
