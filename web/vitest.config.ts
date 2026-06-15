import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";

/// Vitest config for component smoke tests (HYBRID Sprint 7).
/// happy-dom gives us a lightweight DOM; the "@" alias mirrors tsconfig paths so
/// tests import app/lib modules the same way the app does.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": resolve(__dirname, ".") },
  },
  test: {
    environment: "happy-dom",
    globals: true,
    setupFiles: ["./vitest.setup.ts"],
    include: ["tests/**/*.test.{ts,tsx}"],
  },
});
