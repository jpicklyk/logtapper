import { defineConfig } from "vitest/config";

// The MCP server's tests run under the root install's vitest (the server's own
// package carries no test runner), in a plain Node environment.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
