import { describe, expect, test } from "vitest";

import {
  AgentBackgroundWorkStore,
  assertPluginBackgroundWorkItems,
  isDaemonBackgroundWorkItem,
} from "./index.js";

const T0 = "2026-10-06T10:00:00.000Z";
const T1 = "2026-10-06T10:05:00.000Z";

describe("AgentBackgroundWorkStore", () => {
  test("stamps new items and keeps their start time across replacements", () => {
    const store = new AgentBackgroundWorkStore();

    expect(
      store.apply("agent-a", [{ id: "bash-1", kind: "shell", description: "sleep 20" }], T0),
    ).toEqual([{ id: "bash-1", kind: "shell", description: "sleep 20", startedAt: T0 }]);

    expect(
      store.apply(
        "agent-a",
        [
          { id: "bash-1", kind: "shell", description: "sleep 20" },
          { id: "task-1", kind: "other", description: null },
        ],
        T1,
      ),
    ).toEqual([
      { id: "bash-1", kind: "shell", description: "sleep 20", startedAt: T0 },
      { id: "task-1", kind: "other", description: null, startedAt: T1 },
    ]);
  });

  test("returns null when the replacement changes nothing", () => {
    const store = new AgentBackgroundWorkStore();
    store.apply("agent-a", [{ id: "bash-1", kind: "shell", description: "sleep 20" }], T0);

    expect(
      store.apply("agent-a", [{ id: "bash-1", kind: "shell", description: "sleep 20" }], T1),
    ).toBeNull();
    expect(store.apply("agent-b", [], T1)).toEqual([]);
    expect(store.apply("agent-b", [], T1)).toBeNull();
  });

  test("distinguishes an unknown inventory from an observed empty inventory", () => {
    const store = new AgentBackgroundWorkStore();
    expect(store.summary("agent-a")).toBeUndefined();
    store.apply("agent-a", []);
    expect(store.summary("agent-a")).toEqual({ count: 0 });
    store.clear("agent-a");
    expect(store.summary("agent-a")).toBeUndefined();
  });

  test("keeps the first occurrence of a duplicated id", () => {
    const store = new AgentBackgroundWorkStore();

    expect(
      store.apply(
        "agent-a",
        [
          { id: "bash-1", kind: "shell", description: "first" },
          { id: "bash-1", kind: "shell", description: "second" },
        ],
        T0,
      ),
    ).toEqual([{ id: "bash-1", kind: "shell", description: "first", startedAt: T0 }]);
  });

  test("scopes lists per agent and clears one agent", () => {
    const store = new AgentBackgroundWorkStore();
    store.apply("agent-a", [{ id: "bash-1", kind: "shell", description: null }], T0);
    store.apply("agent-b", [{ id: "bash-2", kind: "shell", description: null }], T0);

    expect(store.clear("agent-a")).toEqual([]);
    expect(store.clear("agent-a")).toBeNull();
    expect(store.list("agent-a")).toEqual([]);
    expect(store.list("agent-b")).toHaveLength(1);
  });

  test("keeps only the wire fields of each input", () => {
    const store = new AgentBackgroundWorkStore();
    const input = { id: "bash-1", kind: "shell", description: null, pid: 4242 };

    expect(store.apply("agent-a", [input], T0)).toEqual([
      { id: "bash-1", kind: "shell", description: null, startedAt: T0 },
    ]);
  });

  test("list returns a copy", () => {
    const store = new AgentBackgroundWorkStore();
    store.apply("agent-a", [{ id: "bash-1", kind: "shell", description: null }], T0);

    store.list("agent-a").pop();

    expect(store.list("agent-a")).toHaveLength(1);
  });
});

test("stop tokens follow a live item and change when an id is reused", () => {
  const store = new AgentBackgroundWorkStore();
  const input = { id: "1", kind: "shell", description: null, canStop: true };
  const first = store.apply("agent", [input], T0)![0];
  expect(first.stopToken).toBeTruthy();
  expect(store.apply("agent", [input], T1)).toBeNull();
  store.apply("agent", []);
  const second = store.apply("agent", [input], T0)![0];
  expect(second.stopToken).not.toBe(first.stopToken);
});

test("revokes a stop token while inventory ownership is being re-established", () => {
  const store = new AgentBackgroundWorkStore();
  const item = { id: "1", kind: "shell", description: null, canStop: true };
  const first = store.apply("agent", [item])![0];
  const stale = store.apply("agent", [{ ...item, canStop: false }])![0];
  expect(stale.stopToken).toBeUndefined();
  expect(store.apply("agent", [item])![0].stopToken).not.toBe(first.stopToken);
});

test("publishes command changes without replacing a live item's identity", () => {
  const store = new AgentBackgroundWorkStore();
  const item = {
    id: "1",
    kind: "monitor",
    description: "Watch build",
    command: "tail -f build.log",
    canStop: true,
  };
  const first = store.apply("agent", [item], T0)![0];
  expect(first.command).toBe("tail -f build.log");
  const changed = store.apply("agent", [{ ...item, command: "tail -f other.log" }], T1)![0];
  expect(changed).toMatchObject({
    command: "tail -f other.log",
    startedAt: T0,
    stopToken: first.stopToken,
  });
});

describe("plugin-reported background work", () => {
  const heartbeat = {
    agentId: "agent-a",
    namespace: "heartbeat" as const,
    id: "schedule-1",
    kind: "heartbeat",
    description: "Check build",
    startedAt: T0,
    countsAsRunning: false,
    stop: async () => undefined,
  };

  test("lists a report under the plugin's own ids and counts it as running", () => {
    const store = new AgentBackgroundWorkStore();
    store.setDaemonBackgroundWork(heartbeat);

    expect(
      store.reportPluginBackgroundWork(
        {
          agentId: "agent-a",
          pluginId: "reviews",
          items: [{ id: "pr-1", description: "Review of pr-1" }],
        },
        T1,
      ),
    ).toEqual([
      expect.objectContaining({ id: "heartbeat:schedule-1" }),
      {
        id: "daemon:plugin:reviews:pr-1",
        kind: "plugin",
        description: "Review of pr-1",
        startedAt: T1,
      },
    ]);
    expect(store.summary("agent-a")).toEqual({ count: 2, runningCount: 1 });
    expect(isDaemonBackgroundWorkItem({ id: "daemon:plugin:reviews:pr-1" })).toBe(true);
  });

  test("a new report replaces the plugin's earlier one and keeps the start of an item that stays", () => {
    const store = new AgentBackgroundWorkStore();
    const report = (ids: string[], timestamp: string) =>
      store.reportPluginBackgroundWork(
        {
          agentId: "agent-a",
          pluginId: "reviews",
          items: ids.map((id) => ({ id, description: id })),
        },
        timestamp,
      );

    report(["one", "two"], T0);

    expect(report(["two", "three"], T1)).toEqual([
      { id: "daemon:plugin:reviews:two", kind: "plugin", description: "two", startedAt: T0 },
      { id: "daemon:plugin:reviews:three", kind: "plugin", description: "three", startedAt: T1 },
    ]);
    expect(report(["two", "three"], T1)).toBeNull();
  });

  test("keeps the first occurrence of an id that a report repeats", () => {
    const store = new AgentBackgroundWorkStore();
    const report = {
      agentId: "agent-a",
      pluginId: "reviews",
      items: [
        { id: "one", description: "first" },
        { id: "one", description: "second" },
      ],
    };

    expect(store.reportPluginBackgroundWork(report, T0)).toEqual([
      { id: "daemon:plugin:reviews:one", kind: "plugin", description: "first", startedAt: T0 },
    ]);
    expect(store.reportPluginBackgroundWork(report, T1)).toBeNull();
  });

  test("takes the start time that the plugin gives, as one instant for every client", () => {
    const store = new AgentBackgroundWorkStore();

    expect(
      store.reportPluginBackgroundWork(
        {
          agentId: "agent-a",
          pluginId: "reviews",
          items: [{ id: "one", description: "one", startedAt: "2026-10-06T12:00:00+02:00" }],
        },
        T1,
      ),
    ).toEqual([
      { id: "daemon:plugin:reviews:one", kind: "plugin", description: "one", startedAt: T0 },
    ]);
  });

  test("an empty report withdraws only the reporting plugin's items", () => {
    const store = new AgentBackgroundWorkStore();
    const item = { id: "one", description: "one" };
    store.reportPluginBackgroundWork(
      { agentId: "agent-a", pluginId: "reviews", items: [item] },
      T0,
    );
    store.reportPluginBackgroundWork(
      { agentId: "agent-a", pluginId: "reviews-two", items: [item] },
      T0,
    );

    expect(
      store.reportPluginBackgroundWork({ agentId: "agent-a", pluginId: "reviews", items: [] }),
    ).toEqual([expect.objectContaining({ id: "daemon:plugin:reviews-two:one" })]);
    expect(
      store.reportPluginBackgroundWork({ agentId: "agent-a", pluginId: "reviews", items: [] }),
    ).toBeNull();
    expect(
      store.reportPluginBackgroundWork({ agentId: "agent-a", pluginId: "reviews-two", items: [] }),
    ).toEqual([]);
    expect(store.summary("agent-a")).toBeUndefined();
  });

  test("a stopped plugin loses its reports for every agent and nothing else changes", () => {
    const store = new AgentBackgroundWorkStore();
    const item = { id: "one", description: "one" };
    store.setDaemonBackgroundWork(heartbeat);
    store.apply("agent-b", [{ id: "bash-1", kind: "shell", description: null }], T0);
    store.reportPluginBackgroundWork(
      { agentId: "agent-a", pluginId: "reviews", items: [item] },
      T0,
    );
    store.reportPluginBackgroundWork(
      { agentId: "agent-b", pluginId: "reviews", items: [item] },
      T0,
    );
    store.reportPluginBackgroundWork({ agentId: "agent-c", pluginId: "other", items: [item] }, T0);

    expect(store.clearPluginBackgroundWork("reviews")).toEqual([
      { agentId: "agent-a", items: [expect.objectContaining({ id: "heartbeat:schedule-1" })] },
      { agentId: "agent-b", items: [expect.objectContaining({ id: "bash-1" })] },
    ]);
    expect(store.clearPluginBackgroundWork("reviews")).toEqual([]);
    expect(store.list("agent-c")).toHaveLength(1);
  });

  test("an agent that goes away loses every plugin's report and keeps daemon items", () => {
    const store = new AgentBackgroundWorkStore();
    const item = { id: "one", description: "one" };
    store.setDaemonBackgroundWork(heartbeat);
    store.reportPluginBackgroundWork(
      { agentId: "agent-a", pluginId: "reviews", items: [item] },
      T0,
    );
    store.reportPluginBackgroundWork({ agentId: "agent-a", pluginId: "other", items: [item] }, T0);

    expect(store.clearAgentPluginBackgroundWork("agent-a")).toEqual([
      expect.objectContaining({ id: "heartbeat:schedule-1" }),
    ]);
    expect(store.clearAgentPluginBackgroundWork("agent-a")).toBeNull();
    expect(store.clearAgentPluginBackgroundWork("agent-unknown")).toBeNull();
  });

  test("a report cannot be stopped through the daemon", async () => {
    const store = new AgentBackgroundWorkStore();
    const [item] = store.reportPluginBackgroundWork({
      agentId: "agent-a",
      pluginId: "reviews",
      items: [{ id: "one", description: "one" }],
    })!;

    expect(item).not.toHaveProperty("canStop");
    expect(item).not.toHaveProperty("stopToken");
    // `undefined` is the token the item has, so only the missing stop action can refuse it.
    await expect(store.stopDaemon("agent-a", item.id, undefined as never)).rejects.toThrow(
      "Background work is no longer available to stop",
    );
  });

  test.each([
    [
      "more items than the limit",
      Array.from({ length: 21 }, (_, n) => ({ id: `i${n}`, description: "x" })),
    ],
    ["an empty id", [{ id: "", description: "x" }]],
    ["an id longer than the limit", [{ id: "i".repeat(129), description: "x" }]],
    [
      "an id reported twice",
      [
        { id: "one", description: "x" },
        { id: "one", description: "y" },
      ],
    ],
    ["a blank description", [{ id: "one", description: "  " }]],
    ["a description longer than the limit", [{ id: "one", description: "x".repeat(201) }]],
    ["a start time that is no date", [{ id: "one", description: "x", startedAt: "yesterday" }]],
  ])("rejects a report with %s", (_name, items) => {
    expect(() => assertPluginBackgroundWorkItems(items)).toThrow();
  });

  test.each([
    ["a line feed", "x\ny"],
    ["a tab", "x\ty"],
    ["a control character", "x\u0007"],
    ["a line separator", "x\u2028y"],
    ["a paragraph separator", "x\u2029y"],
    ["a bidirectional embedding", "x\u202ay"],
    ["a bidirectional override", "x\u202ey"],
    ["a bidirectional isolate", "x\u2066y"],
    ["the end of a bidirectional isolate", "x\u2069y"],
  ])("rejects a description with %s", (_name, description) => {
    expect(() => assertPluginBackgroundWorkItems([{ id: "one", description }])).toThrow(
      "must be one line of text",
    );
  });

  test("accepts a description in any script", () => {
    const description = "\u5ba1\u67e5 PR \u{1f680} \u0645\u0631\u062d\u0628\u0627";

    expect(() => assertPluginBackgroundWorkItems([{ id: "one", description }])).not.toThrow();
  });

  test("accepts a report at the limits", () => {
    const items = Array.from({ length: 20 }, (_, n) => ({
      id: `${n}`.padStart(128, "i"),
      description: "x".repeat(200),
      startedAt: T0,
    }));

    expect(() => assertPluginBackgroundWorkItems(items)).not.toThrow();
  });
});
