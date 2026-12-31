import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTempDirSync } from "../test-utils/temp-dir.js";
import { resolveSelfNodeExecPath, type SelfNodeRuntime } from "./self-node.js";

const NODE_NAME = process.platform === "win32" ? "node.exe" : "node";

function writeNode(dir: string, mode = 0o755): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, NODE_NAME);
  writeFileSync(file, "");
  chmodSync(file, mode);
  return file;
}

function runtime(overrides: Partial<SelfNodeRuntime>): SelfNodeRuntime {
  return {
    execPath: process.execPath,
    env: {},
    platform: process.platform,
    versions: {},
    ...overrides,
  };
}

describe("resolveSelfNodeExecPath", () => {
  it("keeps the binary this process runs from while it exists", () => {
    const root = createTempDirSync("self-node-");
    const onPath = path.join(root, "on-path");
    writeNode(onPath);

    expect(resolveSelfNodeExecPath(runtime({ env: { PATH: onPath } }))).toBe(process.execPath);
  });

  it("falls back to node on the PATH when that binary is gone", () => {
    const root = createTempDirSync("self-node-");
    const empty = path.join(root, "empty");
    mkdirSync(empty);
    const node = writeNode(path.join(root, "on-path"));
    const later = path.join(root, "later");
    writeNode(later);

    expect(
      resolveSelfNodeExecPath(
        runtime({
          execPath: path.join(root, "removed", NODE_NAME),
          env: {
            PATH: ["relative-dir", empty, path.dirname(node), later].join(path.delimiter),
          },
        }),
      ),
    ).toBe(node);
  });

  it.skipIf(process.platform === "win32")("passes over a node it may not execute", () => {
    const root = createTempDirSync("self-node-");
    const notExecutable = path.join(root, "not-executable");
    writeNode(notExecutable, 0o644);
    mkdirSync(path.join(root, "directory", NODE_NAME), { recursive: true });
    const node = writeNode(path.join(root, "on-path"));

    expect(
      resolveSelfNodeExecPath(
        runtime({
          execPath: path.join(root, "removed", NODE_NAME),
          env: {
            PATH: [notExecutable, path.join(root, "directory"), path.dirname(node)].join(
              path.delimiter,
            ),
          },
        }),
      ),
    ).toBe(node);
  });

  it("keeps the missing path when the PATH has no node, so the failure names it", () => {
    const root = createTempDirSync("self-node-");
    const removed = path.join(root, "removed", NODE_NAME);

    expect(resolveSelfNodeExecPath(runtime({ execPath: removed, env: { PATH: root } }))).toBe(
      removed,
    );
  });

  it("never swaps the desktop app's runtime for node on the PATH", () => {
    const root = createTempDirSync("self-node-");
    const node = writeNode(path.join(root, "on-path"));
    const removed = path.join(root, "removed", "Paseo");

    expect(
      resolveSelfNodeExecPath(
        runtime({
          execPath: removed,
          env: { PATH: path.dirname(node) },
          versions: { electron: "41.0.0" },
        }),
      ),
    ).toBe(removed);
  });
});
