import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { describeSandboxBackend } from "../testing/index.js";
import { createUnisolatedLocalBackend } from "./index.js";

const rootDir = mkdtempSync(join(tmpdir(), "local-sandbox-"));

afterAll(() => {
  rmSync(rootDir, { recursive: true, force: true });
});

describeSandboxBackend("unisolated local", () => createUnisolatedLocalBackend({ rootDir }), {
  unsupported: {
    "network-none": "commands run unisolated, with the host's network",
    "status-error": "in-process backend has no remote status query to fail",
    gone: "in-process backend has no external provider that can remove a sandbox",
    ...(process.getuid?.() === 0 && {
      "read-only-command": "root ignores the read-only mount's permissions",
    }),
  },
});

it("leaves no sandbox directory behind", () => {
  expect(readdirSync(rootDir)).toEqual([]);
});
