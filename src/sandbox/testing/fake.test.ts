import { createFakeSandboxBackend } from "./fake.js";
import { describeSandboxBackend } from "./index.js";

describeSandboxBackend("in-memory fake", () => createFakeSandboxBackend());
