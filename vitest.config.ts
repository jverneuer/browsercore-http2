import { definePackageConfig } from "@browsercore/dev/vitest";

export default definePackageConfig({
    name: "@browsercore/http2",
    coverage: {
        thresholds: { statements: 93, branches: 93, functions: 93, lines: 93 },
    },
});
