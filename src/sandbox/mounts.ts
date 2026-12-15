import type { SandboxMount } from "./index.js";

/** The innermost mount holding `path` (both normalized absolute POSIX paths). */
export function mountOf(mounts: readonly SandboxMount[], path: string): SandboxMount | undefined {
  return mounts
    .filter(
      (mount) => mount.path === "/" || path === mount.path || path.startsWith(`${mount.path}/`),
    )
    .sort((a, b) => b.path.length - a.path.length)[0];
}
