#!/usr/bin/env node
/**
 * Checks the package `npm publish` would upload, then proves it runs as a consumer gets it.
 *
 * 1. `npm pack` (after `npm run build`); the file list and sizes are judged by `findPackProblems`.
 * 2. The tarball is installed into an empty project, resolving its dependencies from the registry as `npm install -g`
 *    does on an agent image, and its binary must print the package version and answer an ACP `initialize`. `agy` is
 *    kept off PATH: answering `initialize` must not need it.
 *
 * `npm run verify:package` does both. CI splits them, because step 2 runs code resolved from the registry, which the
 * lockfile does not pin:
 * - `--out-dir <dir>` does step 1 only: the tarball stays in <dir> and, under GitHub Actions, its `filename`,
 *   `integrity`, `name` and `version` become step outputs. The publish job publishes exactly that file, after checking
 *   it against `integrity`, so the job that produces both runs nothing but npm and the build.
 * - `--smoke <tarball>` does step 2 only, in a job of its own that can fail the run but cannot change what is published.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Everything the package may contain: its metadata files and the compiled output (JavaScript and declarations only). */
export const ALLOWED_PATHS = [/^(?:LICENSE|README\.md|package\.json)$/, /^dist\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*(?:\.d\.ts|\.js)$/];

/** What a consumer needs: the metadata, and the binary that `bin` names. */
export const REQUIRED_PATHS = ["LICENSE", "README.md", "package.json", "dist/index.js"];

/** 0.2.5 is 24,906 bytes packed and 89,467 unpacked; a budget at about three times that catches an accident, not growth. */
export const LIMITS = { packedBytes: 75_000, unpackedBytes: 270_000 };

const SMOKE_TIMEOUT_MS = 20_000;

/** Host variables that could switch on tracing or metrics or change the adapter's behaviour; the smoke run sets none. */
const HOST_SETTINGS = /^(?:OTEL_|PHOENIX_|AGY_|BUZZ_|ACP_)/;

/** What is wrong with a package, judged from the JSON `npm pack --json` prints for it; an empty list means fine. */
export function findPackProblems(pack, limits = LIMITS) {
  const problems = [];
  const present = new Set(pack.files.map((file) => file.path));
  for (const file of present) {
    if (!ALLOWED_PATHS.some((pattern) => pattern.test(file))) {
      problems.push(`unexpected file in the package: ${file}`);
    }
  }
  for (const file of REQUIRED_PATHS) {
    if (!present.has(file)) {
      problems.push(`missing from the package: ${file}`);
    }
  }
  if (pack.size > limits.packedBytes) {
    problems.push(`the packed tarball is ${pack.size} bytes, over the ${limits.packedBytes} byte budget`);
  }
  if (pack.unpackedSize > limits.unpackedBytes) {
    problems.push(`the unpacked package is ${pack.unpackedSize} bytes, over the ${limits.unpackedBytes} byte budget`);
  }
  return problems;
}

/** The environment of the smoke run: the host's minus its adapter settings, with only Node's own folder on PATH. */
function smokeEnvironment() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!HOST_SETTINGS.test(name)) {
      env[name] = value;
    }
  }
  env.PATH = path.dirname(process.execPath);
  return env;
}

/** Sends `initialize` to the binary; resolves with the problems found (none when it answers as expected). */
function checkInitialize(binary, cwd, env, version) {
  return new Promise((resolve) => {
    const child = spawn(binary, [], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (problems) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        child.kill();
        resolve(problems);
      }
    };
    const timer = setTimeout(() => {
      finish([`the binary did not answer initialize within ${SMOKE_TIMEOUT_MS / 1000} s; stderr: ${stderr.slice(0, 400) || "(empty)"}`]);
    }, SMOKE_TIMEOUT_MS);
    child.on("error", (error) => finish([`the binary could not start: ${error.message}`]));
    child.on("close", (code) => {
      finish([`the binary exited (${code}) before answering initialize; stderr: ${stderr.slice(0, 400) || "(empty)"}`]);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      for (const line of stdout.split("\n").filter(Boolean)) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id !== 1) {
          continue;
        }
        const { protocolVersion, agentInfo } = message.result ?? {};
        const answered =
          typeof protocolVersion === "number" && agentInfo?.name === "agy-agent-acp" && agentInfo?.version === version;
        finish(answered ? [] : [`the binary answered initialize with an unexpected result: ${line.slice(0, 300)}`]);
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } })}\n`);
  });
}

/** Installs the tarball into an empty project and runs its binary; resolves with the problems found. */
async function smokeTest(tarball, projectDir) {
  fs.writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ name: "verify-package-scratch", private: true }));
  try {
    execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball], { cwd: projectDir, stdio: "inherit" });
  } catch (error) {
    return [`installing the tarball failed: ${error.message}`];
  }
  // The version the binary must report is the one in the tarball's own package.json.
  const { version } = JSON.parse(fs.readFileSync(path.join(projectDir, "node_modules", "agy-agent-acp", "package.json"), "utf8"));
  const binary = path.join(projectDir, "node_modules", ".bin", "agy-agent-acp");
  const env = smokeEnvironment();
  let printed;
  try {
    printed = execFileSync(binary, ["--version"], { cwd: projectDir, env, encoding: "utf8", timeout: SMOKE_TIMEOUT_MS }).trim();
  } catch (error) {
    return [`the binary failed on --version: ${error.message}`];
  }
  if (printed !== version) {
    return [`the binary printed version ${JSON.stringify(printed)}, not ${version}`];
  }
  return checkInitialize(binary, projectDir, env, version);
}

/**
 * What to do, from the command line: `{ mode: "full" }` (no arguments), `{ mode: "pack", outDir }` (`--out-dir <dir>`)
 * or `{ mode: "smoke", tarball }` (`--smoke <tarball>`). Paths are resolved against the current directory.
 */
export function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--out-dir" || argument === "--smoke") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(argument === "--out-dir" ? "--out-dir needs a directory" : "--smoke needs a tarball");
      }
      options[argument] = path.resolve(value);
      index += 1;
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }
  if (options["--out-dir"] && options["--smoke"]) {
    throw new Error("use either --out-dir or --smoke, not both");
  }
  if (options["--out-dir"]) {
    return { mode: "pack", outDir: options["--out-dir"] };
  }
  if (options["--smoke"]) {
    return { mode: "smoke", tarball: options["--smoke"] };
  }
  return { mode: "full" };
}

/** Prints the problems and sets a failing exit code; returns whether there were any. */
function report(problems) {
  for (const problem of problems) {
    console.error(`verify-package: ${problem}`);
  }
  if (problems.length > 0) {
    process.exitCode = 1;
  }
  return problems.length > 0;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "verify-package-"));
  try {
    const projectDir = path.join(scratch, "project");
    fs.mkdirSync(projectDir);
    if (options.mode === "smoke") {
      if (!report(await smokeTest(options.tarball, projectDir))) {
        console.log(`verify-package: ${path.basename(options.tarball)} installs, prints its version and answers initialize`);
      }
      return;
    }

    const packDir = options.mode === "pack" ? options.outDir : scratch;
    fs.mkdirSync(packDir, { recursive: true });
    const output = execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", packDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
    const [pack] = JSON.parse(output);
    if (report(findPackProblems(pack))) {
      return;
    }
    const summary = `verify-package: ${pack.name}@${pack.version} has ${pack.entryCount} files (${pack.size} bytes packed)`;
    if (options.mode === "pack") {
      if (process.env.GITHUB_OUTPUT) {
        const outputs = { filename: pack.filename, integrity: pack.integrity, name: pack.name, version: pack.version };
        fs.appendFileSync(
          process.env.GITHUB_OUTPUT,
          Object.entries(outputs)
            .map(([key, value]) => `${key}=${value}\n`)
            .join(""),
        );
      }
      console.log(`${summary}; kept ${path.join(packDir, pack.filename)} (not smoke-tested: run --smoke on it)`);
      return;
    }
    if (!report(await smokeTest(path.join(packDir, pack.filename), projectDir))) {
      console.log(`${summary}; its binary prints its version and answers initialize`);
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`verify-package: ${error.stack ?? error}`);
    process.exitCode = 1;
  });
}
