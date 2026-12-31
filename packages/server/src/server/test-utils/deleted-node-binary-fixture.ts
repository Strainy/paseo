// Run by self-node.posix.test.ts with a copy of the node binary. Deletes the binary it runs
// from, which is what a package manager does to a running daemon when it replaces node, then
// starts the daemon's helpers and reports on stdout what happened.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { connectTerminalWorker } from "../../terminal/terminal-worker-client.js";
import { launchTerminalWorker } from "../../terminal/terminal-worker-launch.js";
import { buildSelfNodeCommand } from "../paseo-env.js";
import { spawnPluginChild } from "../plugins/runtime.js";

// The test writes this file beside its copy. Without it, this script would delete whichever
// node it was started with.
const DISPOSABLE_NODE_MARKER = "disposable-node-binary";

async function main(): Promise<void> {
  const [paseoHome] = process.argv.slice(2);
  if (!paseoHome) throw new Error("usage: deleted-node-binary-fixture <paseo-home>");
  if (!existsSync(path.join(path.dirname(process.execPath), DISPOSABLE_NODE_MARKER))) {
    throw new Error(`${process.execPath} is not a disposable copy of node`);
  }
  unlinkSync(process.execPath);

  const selfNode = buildSelfNodeCommand(["-p", "process.execPath"]);
  const { stdout } = await promisify(execFile)(selfNode.command, selfNode.args, {
    env: selfNode.env,
    encoding: "utf8",
  });

  const { record } = await launchTerminalWorker({ paseoHome, paseoVersion: "0.0.0-test" });
  const connection = await connectTerminalWorker({
    socketPath: record.socketPath,
    secret: record.secret,
  });
  const terminalWorkerAnswered = connection.workerPid === record.pid;
  // With no terminals, a worker whose controller leaves exits.
  connection.disconnect();

  const pluginChild = spawnPluginChild();
  await once(pluginChild, "spawn");
  const pluginChildStarted = pluginChild.pid !== undefined;
  pluginChild.kill();

  process.stdout.write(
    `${JSON.stringify({
      ownBinaryExists: existsSync(process.execPath),
      selfNodeRanFrom: stdout.trim(),
      terminalWorkerAnswered,
      pluginChildStarted,
    })}\n`,
  );
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : error}\n`);
    process.exit(1);
  },
);
