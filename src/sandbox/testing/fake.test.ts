import { createFakeSandboxBackend } from "./fake.js";
import { describeSandboxBackend } from "./index.js";

const backend = createFakeSandboxBackend();

describeSandboxBackend("in-memory fake", () => backend, {
  async removeExternally(box) {
    backend.evict(box.id);
  },
  async failStatus(_box, fn) {
    backend.setStatusError(new Error("transient 502"));
    try {
      await fn();
    } finally {
      backend.setStatusError(null);
    }
  },
});
