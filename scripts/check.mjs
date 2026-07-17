import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const resourceTypes = ["extensions", "skills", "prompts", "themes"];
const missing = [];

for (const type of resourceTypes) {
  for (const relativePath of manifest.pi?.[type] ?? []) {
    const path = resolve(root, relativePath);
    if (!existsSync(path)) {
      missing.push(`${type}: ${relativePath}`);
      continue;
    }

    const stats = statSync(path);
    console.log(`ok ${type.padEnd(10)} ${relativePath}${stats.isDirectory() ? "/" : ""}`);
  }
}

if (missing.length > 0) {
  console.error("\nMissing Pi resources:");
  for (const entry of missing) console.error(`- ${entry}`);
  process.exitCode = 1;
} else {
  console.log("\nAll declared Pi resources exist.");
}
