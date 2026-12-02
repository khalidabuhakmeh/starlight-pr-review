import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "virtual:starlight-pr-review/client-adapter": fileURLToPath(new URL("./src/client/client-adapter-fallback.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "examples/**", "fixtures/**", "spikes/**"],
  },
});
