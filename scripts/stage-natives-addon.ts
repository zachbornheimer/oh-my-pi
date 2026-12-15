#!/usr/bin/env bun
/**
 * Stage a prebuilt pi_natives addon into packages/natives/native/ so this
 * checkout's own test command runs on a host with no Rust toolchain.
 *
 * Why this works: the addon loader skips its release check on a workspace load,
 * so a prebuilt addon copied into packages/natives/native/ under a filename the
 * loader looks for boots the checkout's tests. Without it every test file dies
 * before its first case with
 *   Failed to load pi_natives native addon for the host target.
 *
 * Usage:
 *   bun run natives:stage            from the checkout root
 *   bun scripts/stage-natives-addon.ts
 *
 * Sources, in order:
 *   1. OMP_NATIVES_ADDON                       explicit path to a prebuilt addon
 *   2. OMP_HOME/natives/ <<version>> /embedded-*  addons of an installed omp release
 *   3. a build from source, when cargo and rustc are on PATH
 *
 * Exits non-zero, naming the producing command and the missing prerequisite,
 * when no prebuilt addon is available and the toolchain needed to build one is
 * absent.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const BUILD_COMMAND = "bun --cwd=packages/natives run build";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nativesDir = join(repoRoot, "packages/natives/native");
const nativesManifest = (await Bun.file(join(repoRoot, "packages/natives/package.json")).json()) as {
  version?: string;
};
const checkoutVersion = nativesManifest.version ?? "unknown";
const target = `${process.platform}-${process.arch}`;
const ompHome = process.env.OMP_HOME ?? join(homedir(), ".omp");
const nativesRoot =
  process.env.OMP_NATIVES_DIR ?? process.env.PI_NATIVES_DIR ?? join(ompHome, "natives");

/** Every filename the loader tries for this host, in loader order. */
const addonNames = [
  `pi_natives.${target}-modern.node`,
  `pi_natives.${target}-baseline.node`,
  `pi_natives.${target}.node`,
];

const stagingPaths = addonNames.map((name) => join(nativesDir, name));

function isAddon(path: string): boolean {
  return existsSync(path) && statSync(path).size > 0;
}

function onPath(tool: string): boolean {
  return spawnSync("sh", ["-c", `command -v ${tool}`], { stdio: "ignore" }).status === 0;
}

function versionsNewestFirst(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.-]/).map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (y[i] ?? 0) - (x[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** A prebuilt addon from an installed omp release, preferring a version match. */
function findInstalledAddon(): string | undefined {
  if (!existsSync(nativesRoot)) return undefined;
  const versions = readdirSync(nativesRoot)
    .filter((entry) => !entry.startsWith(".") && statSync(join(nativesRoot, entry)).isDirectory())
    .sort((a, b) => (a === checkoutVersion ? -1 : b === checkoutVersion ? 1 : versionsNewestFirst(a, b)));
  for (const version of versions) {
    const versionDir = join(nativesRoot, version);
    const dirs = [versionDir, ...readdirSync(versionDir).map((entry) => join(versionDir, entry))];
    for (const dir of dirs) {
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
      for (const name of addonNames) {
        const candidate = join(dir, name);
        if (isAddon(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

function stage(source: string, note: string): void {
  mkdirSync(nativesDir, { recursive: true });
  for (const destination of stagingPaths) copyFileSync(source, destination);
  console.log(`staged ${addonNames.join(", ")} in packages/natives/native/`);
  console.log(`  from ${source} (${note}; checkout is @${checkoutVersion})`);
  console.log("  bun test <file> now runs in this checkout");
}

if (stagingPaths.some(isAddon)) {
  console.log(`native addon already staged in packages/natives/native/ (checkout is @${checkoutVersion})`);
  process.exit(0);
}

const explicit = process.env.OMP_NATIVES_ADDON;
if (explicit) {
  if (!isAddon(explicit)) {
    console.error(`OMP_NATIVES_ADDON=${explicit} is not a readable, non-empty file`);
    process.exit(1);
  }
  stage(resolve(explicit), "OMP_NATIVES_ADDON");
  process.exit(0);
}

const installed = findInstalledAddon();
if (installed) {
  stage(installed, "installed omp release");
  process.exit(0);
}

const missing = ["cargo", "rustc"].filter((tool) => !onPath(tool));
if (missing.length === 0) {
  console.log(`no prebuilt pi_natives addon for ${target} found; building one with ${BUILD_COMMAND}`);
  const build = spawnSync("bun", ["--cwd=packages/natives", "run", "build"], { cwd: repoRoot, stdio: "inherit" });
  if (build.status !== 0) {
    console.error(`${BUILD_COMMAND} exited ${build.status}`);
    process.exit(build.status ?? 1);
  }
  process.exit(stagingPaths.some(isAddon) ? 0 : 1);
}

console.error(
  [
    `no prebuilt pi_natives addon for ${target} is available and the toolchain to build one is missing.`,
    `  producing command: ${BUILD_COMMAND}`,
    `  cannot run because ${missing.join(" and ")} ${missing.length === 1 ? "is" : "are"} not on PATH`,
    `  searched: OMP_NATIVES_ADDON and ${nativesRoot}/*/ (installed omp releases)`,
    "  fix: install the Rust toolchain and rerun, or point at a prebuilt addon:",
    `    OMP_NATIVES_ADDON=/path/to/pi_natives.${target}.node bun run natives:stage`,
  ].join("\n"),
);
process.exit(1);
