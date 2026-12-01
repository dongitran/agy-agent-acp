import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
// @ts-expect-error -- a plain ES module run by CI (`npm run verify:package`); it ships no type declarations
import { ALLOWED_PATHS, LIMITS, REQUIRED_PATHS, findPackProblems } from "../scripts/verify-package.mjs";

interface PackFile {
  path: string;
}

interface Pack {
  name: string;
  version: string;
  files: PackFile[];
  size: number;
  unpackedSize: number;
}

/** The file list `npm pack --json` printed for 0.2.5, the version on master when this check was written. */
const PACKED_0_2_5 = [
  "LICENSE",
  "README.md",
  "dist/agy-agent.d.ts",
  "dist/agy-agent.js",
  "dist/agy-process.d.ts",
  "dist/agy-process.js",
  "dist/index.d.ts",
  "dist/index.js",
  "dist/metrics.d.ts",
  "dist/metrics.js",
  "dist/telemetry.d.ts",
  "dist/telemetry.js",
  "dist/utils.d.ts",
  "dist/utils.js",
  "package.json",
];

function pack(paths: string[] = PACKED_0_2_5, sizes: Partial<Pick<Pack, "size" | "unpackedSize">> = {}): Pack {
  return {
    name: "agy-agent-acp",
    version: "0.2.5",
    files: paths.map((path) => ({ path })),
    size: sizes.size ?? 24_906,
    unpackedSize: sizes.unpackedSize ?? 89_467,
  };
}

describe("findPackProblems", () => {
  it("accepts the package as 0.2.5 was published", () => {
    expect(findPackProblems(pack())).toEqual([]);
  });

  it.each([
    "src/index.ts",
    "tests/utils.test.ts",
    "dist/index.js.map",
    ".github/workflows/ci.yml",
    ".env",
    "coverage/index.html",
  ])("reports %s as a file that must not ship", (stray) => {
    const problems = findPackProblems(pack([...PACKED_0_2_5, stray]));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(stray);
  });

  it("reports a package without its binary", () => {
    const problems = findPackProblems(pack(PACKED_0_2_5.filter((path) => path !== "dist/index.js")));
    expect(problems).toEqual(["missing from the package: dist/index.js"]);
  });

  it("reports a tarball over the packed budget", () => {
    const problems = findPackProblems(pack(PACKED_0_2_5, { size: LIMITS.packedBytes + 1 }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(String(LIMITS.packedBytes));
  });

  it("reports a package over the unpacked budget", () => {
    const problems = findPackProblems(pack(PACKED_0_2_5, { unpackedSize: LIMITS.unpackedBytes + 1 }));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(String(LIMITS.unpackedBytes));
  });

  it("accepts compiled files in nested dist folders", () => {
    expect(findPackProblems(pack([...PACKED_0_2_5, "dist/lib/x.js", "dist/lib/x.d.ts"]))).toEqual([]);
  });

  it("keeps the budgets at about three times the size of 0.2.5", () => {
    expect(LIMITS).toEqual({ packedBytes: 75_000, unpackedBytes: 270_000 });
  });

  it("requires the metadata files and the binary", () => {
    expect(REQUIRED_PATHS).toEqual(["LICENSE", "README.md", "package.json", "dist/index.js"]);
    expect(ALLOWED_PATHS.length).toBeGreaterThan(0);
  });
});

describe("package.json", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

  it("runs the package check as CI does", () => {
    expect(manifest.scripts["verify:package"]).toBe("node scripts/verify-package.mjs");
  });

  it("lints the scripts folder", () => {
    expect(manifest.scripts.lint).toBe("eslint src tests scripts");
  });
});
