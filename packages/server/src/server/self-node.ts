import { existsSync, statSync } from "node:fs";
import path from "node:path";

export interface SelfNodeRuntime {
  execPath: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  versions: Readonly<Record<string, string | undefined>>;
}

/**
 * The binary to start this process's own Node helpers with: `process.execPath` while that file
 * exists, otherwise `node` on the PATH.
 *
 * A daemon runs for days, and a package manager can replace node under it. Homebrew installs
 * each build in its own directory and removes the old one, so `process.execPath` then names a
 * file that is gone and every helper fails to start with ENOENT until the daemon restarts.
 *
 * The desktop app is its own runtime, and a `node` on the PATH is not a substitute for it, so
 * there the answer is always `process.execPath`.
 */
export function resolveSelfNodeExecPath(runtime: SelfNodeRuntime = process): string {
  const { execPath } = runtime;
  if (runtime.versions.electron || existsSync(execPath)) return execPath;
  return findNodeOnPath(runtime) ?? execPath;
}

// Returns a full path, because some helpers start with a different PATH than this process.
function findNodeOnPath(runtime: SelfNodeRuntime): string | null {
  const name = runtime.platform === "win32" ? "node.exe" : "node";
  for (const dir of (runtime.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate, runtime.platform)) return candidate;
  }
  return null;
}

function isExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(candidate);
    // Windows reports no execute bits.
    return stat.isFile() && (platform === "win32" || (stat.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}
