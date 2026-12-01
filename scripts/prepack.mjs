// Runs before `npm pack` and `npm publish`: removes dist, rebuilds it, and
// fails if a stray file such as "handles 2.js" (a sync-conflict copy made by
// iCloud or Dropbox) ends up in it, so an old build can never be packaged.
import { execFileSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const dist = join(root, "dist");

rmSync(dist, { recursive: true, force: true });
execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], {
  cwd: root,
  stdio: "inherit",
});

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? [path, ...walk(path)] : [path];
  });
}

const strays = walk(dist).filter((path) => / \d+(\.|$)/.test(path.slice(dist.length)));
if (strays.length > 0) {
  console.error("prepack: stray copies in dist, refusing to pack:\n" + strays.join("\n"));
  process.exit(1);
}
