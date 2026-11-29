import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

const file = resolve(process.argv[2]);
const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
process.stdout.write(`${digest}  ${basename(file)}\n`);
