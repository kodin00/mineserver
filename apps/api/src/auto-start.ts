import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensureAddonsReadable } from "./addons.js";
import type { AppContext } from "./app.js";
import { instancePaths } from "./compose.js";
import { config } from "./config.js";
import type { Store } from "./db.js";
import type { ComposeManager } from "./docker.js";
import { rowConfig } from "./helpers.js";

/** Starts a server with the settings its container already has. */
export async function startServer(
  store: Store,
  docker: ComposeManager,
  id: string,
) {
  const paths = instancePaths(config.instancesRoot, id);
  await ensureAddonsReadable(paths.addons);
  const runtime = await docker.status(id, paths);
  await docker.startExisting(id, paths);
  // With no existing container, Compose creates one from the current
  // file. Otherwise --no-recreate deliberately leaves changes pending.
  if (!runtime.exists) {
    store.markApplied(id);
    await rm(paths.backupMigrationMarker, { force: true });
  }
}

/** Changes on every host boot; containers see the host's value. */
async function hostBootId(): Promise<string | null> {
  const id = await readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(
    () => "",
  );
  return id.trim() || null;
}

/**
 * Starts the servers that opted in, once per host boot. Restarting or updating
 * only the panel keeps the boot ID, so it never starts a stopped server.
 */
export async function autoStartServers(
  { store, docker, jobs }: Pick<AppContext, "store" | "docker" | "jobs">,
  bootId?: string | null,
): Promise<void> {
  const current = bootId === undefined ? await hostBootId() : bootId;
  if (!current) return;
  const file = path.join(config.DATA_ROOT, "last-boot-id");
  const previous = await readFile(file, "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    },
  );
  if (previous?.trim() === current) return;
  // Without a recorded boot there is no way to tell that the host restarted.
  if (previous !== null) {
    for (const row of store.listServers()) {
      try {
        if (!rowConfig(row).autoStart) continue;
        jobs.runExclusive(row.id, "auto-start", () =>
          startServer(store, docker, row.id),
        );
      } catch (error) {
        console.error(`[mineserver] Could not auto-start ${row.id}:`, error);
      }
    }
  }
  await writeFile(file, `${current}\n`);
}
