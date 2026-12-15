import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { describeSandboxBackend } from "../testing/index.js";
import { createDockerSandboxBackend } from "./index.js";

const TEST_IMAGE = "debian:bookworm-slim";

function isDockerReady(): boolean {
  try {
    execFileSync("docker", ["image", "inspect", TEST_IMAGE], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dockerReady = isDockerReady();

describe.skipIf(!dockerReady)("docker sandbox backend", () => {
  const labelNamespace = `meridian.test.${randomUUID().slice(0, 8)}`;

  describeSandboxBackend("docker", () => createDockerSandboxBackend({ labelNamespace }), {
    spec: { image: TEST_IMAGE },
  });

  it("reuses a named container across stop and start when reuseByName is enabled", async () => {
    const name = `reuse-${randomUUID().slice(0, 8)}`;
    const backend = createDockerSandboxBackend({
      labelNamespace,
      reuseByName: true,
      removeOnDestroy: false,
    });
    const spec = {
      name,
      labels: { kind: "persistent" },
      image: TEST_IMAGE,
      cpu: 1,
      memoryMiB: 256,
      network: { kind: "none" as const },
      mounts: [],
      workdir: "/work",
      lifetimeSeconds: 600,
    };

    const first = await backend.create(spec);
    try {
      await first.writeFile("/work/persist.txt", new TextEncoder().encode("still here"));
      await first.destroy();
      expect(await first.exitCode()).toEqual(expect.any(Number));

      const second = await backend.create(spec);
      expect(second.id).toBe(first.id);
      const read = await second.readFile("/work/persist.txt", { maxBytes: 100 });
      expect(read.ok && new TextDecoder().decode(read.bytes)).toBe("still here");
      await second.destroy();
    } finally {
      execFileSync("docker", ["rm", "-f", name], { stdio: "ignore" });
    }
  }, 30_000);

  it("leaves no test containers behind", () => {
    const remaining = execFileSync(
      "docker",
      ["ps", "-aq", "--filter", `label=${labelNamespace}.managed=1`],
      { encoding: "utf8" },
    ).trim();
    expect(remaining).toBe("");
  });
});
