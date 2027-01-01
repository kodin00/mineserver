import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServerConfigSchema } from "@mineserver/shared";
import { autoStartServers } from "./auto-start.js";
import { instancePaths } from "./compose.js";
import { config } from "./config.js";
import { Store } from "./db.js";
import type { ComposeManager } from "./docker.js";
import { JobRunner } from "./jobs.js";

const original = {
  DATA_ROOT: config.DATA_ROOT,
  instancesRoot: config.instancesRoot,
};
let root: string;
let store: Store;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mineserver-auto-start-"));
  config.DATA_ROOT = root;
  config.instancesRoot = path.join(root, "instances");
  store = new Store(path.join(root, "panel.sqlite"));
});

afterEach(async () => {
  store.db.close();
  Object.assign(config, original);
  await rm(root, { recursive: true, force: true });
});

async function addServer(id: string, port: number, autoStart: boolean) {
  store.insertServer(
    id,
    id,
    ServerConfigSchema.parse({ name: id, port, autoStart }),
  );
  await mkdir(instancePaths(config.instancesRoot, id).addons, {
    recursive: true,
  });
}

function setup(failing?: string) {
  const startExisting = vi.fn(async (id: string) => {
    if (id === failing) throw new Error("port in use");
  });
  const docker = {
    status: async () => ({ state: "stopped", exists: true }),
    startExisting,
  } as unknown as ComposeManager;
  const jobs = new JobRunner(store);
  const boot = async (bootId: string | null) => {
    startExisting.mockClear();
    await autoStartServers({ store, docker, jobs }, bootId);
    await jobs.drain(5_000);
    return startExisting.mock.calls.map(([id]) => id).sort();
  };
  return { boot };
}

describe("autoStartServers", () => {
  it("starts only opted-in servers, once per host boot", async () => {
    await addServer("on", 25565, true);
    await addServer("off", 25566, false);
    const { boot } = setup();
    // First run with this feature: nothing to compare with yet.
    expect(await boot("boot-1")).toEqual([]);
    // The panel restarted, the host did not.
    expect(await boot("boot-1")).toEqual([]);
    expect(await boot("boot-2")).toEqual(["on"]);
    expect(await boot("boot-2")).toEqual([]);
    expect(store.listOperations("on")).toMatchObject([
      { kind: "auto-start", status: "succeeded" },
    ]);
  });

  it("does nothing when the host boot cannot be identified", async () => {
    await addServer("on", 25565, true);
    const { boot } = setup();
    await boot("boot-1");
    expect(await boot(null)).toEqual([]);
  });

  it("keeps starting other servers when one fails", async () => {
    await addServer("broken", 25565, true);
    await addServer("working", 25566, true);
    const { boot } = setup("broken");
    await boot("boot-1");
    expect(await boot("boot-2")).toEqual(["broken", "working"]);
    expect(store.listOperations("broken")[0]).toMatchObject({
      status: "failed",
      message: "port in use",
    });
    expect(store.listOperations("working")[0]?.status).toBe("succeeded");
  });
});
