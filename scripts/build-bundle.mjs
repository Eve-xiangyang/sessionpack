import { chmodSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
rmSync(join(root, "dist"), { recursive: true, force: true });
mkdirSync(join(root, "dist", "manifests"), { recursive: true });
await build({
  entryPoints: [join(root, "packages/cli/src/index.ts")],
  outfile: join(root, "dist/spk.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  sourcemap: true,
  legalComments: "none",
  banner: {
    js: "#!/usr/bin/env node\nimport { createRequire as __spkCreateRequire } from 'node:module';\nconst require = __spkCreateRequire(import.meta.url);",
  },
  alias: {
    "@spk/core": join(root, "packages/core/src/index.ts"),
    "@spk/adapters": join(root, "packages/adapters/src/index.ts"),
    "@spk/hook": join(root, "packages/hook/src/index.ts"),
    "@spk/cli": join(root, "packages/cli/src/index.ts"),
  },
});
cpSync(join(root, "packages/adapters/manifests"), join(root, "dist/manifests"), { recursive: true });
chmodSync(join(root, "dist/spk.js"), 0o755);
console.log(`built ${join(root, "dist/spk.js")}`);
