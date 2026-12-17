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
  const scope = { app: "meridian-test", env: "ci" };

  describeSandboxBackend("docker", () => createDockerSandboxBackend({ labelNamespace, scope }), {
    spec: { image: TEST_IMAGE },
    async removeExternally(box) {
      execFileSync("docker", ["rm", "-f", box.id], { stdio: "ignore" });
    },
    unsupported: {
      "status-error": "real docker daemon cannot inject transient status errors",
    },
  });

  it("leaves no test containers behind", () => {
    const remaining = execFileSync(
      "docker",
      ["ps", "-aq", "--filter", `label=${labelNamespace}.managed=1`],
      { encoding: "utf8" },
    ).trim();
    expect(remaining).toBe("");
  });
});
