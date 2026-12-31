import { execFile } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createTempDirSync } from "../test-utils/temp-dir.js";
import { sourceLoaderExecArgv } from "./source-loader.js";

const FIXTURE = fileURLToPath(
  new URL("./test-utils/deleted-node-binary-fixture.ts", import.meta.url),
);

// The fixture deletes the node it runs from only when this file is beside that binary.
const DISPOSABLE_NODE_MARKER = "disposable-node-binary";

// A copy of the running node binary that a test may delete. Some builds of node load libnode
// from ../lib beside the binary, so the copy gets a link to that directory.
function copyNodeBinary(): string {
  const root = createTempDirSync("paseo-self-node-");
  const binDir = path.join(root, "bin");
  mkdirSync(binDir);
  const copy = path.join(binDir, "node");
  copyFileSync(process.execPath, copy);
  chmodSync(copy, 0o755);
  writeFileSync(path.join(binDir, DISPOSABLE_NODE_MARKER), "");
  const libDir = path.resolve(path.dirname(process.execPath), "../lib");
  if (existsSync(libDir)) symlinkSync(libDir, path.join(root, "lib"));
  return copy;
}

it("starts its helpers with node on the PATH after the binary it runs from is deleted", async () => {
  const copiedNode = copyNodeBinary();
  const paseoHome = createTempDirSync("paseo-self-node-home-");

  const { stdout } = await promisify(execFile)(
    copiedNode,
    [...sourceLoaderExecArgv(FIXTURE), FIXTURE, paseoHome],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      },
    },
  );

  expect(JSON.parse(stdout)).toEqual({
    ownBinaryExists: false,
    selfNodeRanFrom: process.execPath,
    terminalWorkerAnswered: true,
    pluginChildStarted: true,
  });
  expect(existsSync(copiedNode)).toBe(false);
}, 120_000);
