import path from "node:path";
import { mkdir, readlink, rm, statfs, writeFile } from "node:fs/promises";
import type { BackupSettings } from "@mineserver/shared";
import type { InstancePaths } from "./compose.js";
import { config } from "./config.js";
import type { Store } from "./db.js";
import { httpError } from "./utils.js";

export interface BackupLocation {
  /** Path this process uses; differs from the host path in a container. */
  path: string;
  /** Path as the operator knows it. */
  hostPath: string;
}

// Backups never belong here, and the panel can write to the whole host.
const systemFolders = [
  "/bin",
  "/boot",
  "/dev",
  "/etc",
  "/lib",
  "/lib32",
  "/lib64",
  "/proc",
  "/run",
  "/sbin",
  "/sys",
  "/usr",
  "/var/lib/docker",
  "/var/run",
];
// Desktop systems mount removable drives here.
const allowedInSystemFolders = "/run/media";

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/**
 * Follows symbolic links the way the host does. Inside the container an
 * absolute link such as /backups -> /mnt/disk would otherwise point into the
 * container itself, and its files would vanish on the next update.
 */
async function resolveHostLinks(directory: string): Promise<string> {
  let pending = directory.split("/").filter(Boolean);
  let resolved = "/";
  let links = 0;
  while (pending.length) {
    const next = path.posix.resolve(resolved, pending.shift()!);
    const target = await readlink(path.join(config.HOST_ROOT, next)).catch(
      (error: NodeJS.ErrnoException) => {
        if (["EINVAL", "ENOENT", "ENOTDIR"].includes(error.code ?? ""))
          return null;
        throw error;
      },
    );
    if (target === null) {
      resolved = next;
      continue;
    }
    links += 1;
    if (links > 40)
      throw httpError("Backup folder: too many symbolic links", 400);
    if (target.startsWith("/")) resolved = "/";
    pending = [...target.split("/").filter(Boolean), ...pending];
  }
  return resolved;
}

function assertAllowed(directory: string) {
  if (
    directory === "/" ||
    (systemFolders.some((folder) => isWithin(folder, directory)) &&
      !isWithin(allowedInSystemFolders, directory))
  ) {
    throw httpError(
      `Backup folder: ${directory} is a system folder. Choose another one, such as /mnt/backups`,
      400,
    );
  }
  if (isWithin(config.instancesRoot, directory)) {
    throw httpError(
      "Backup folder: choose a folder outside the panel's server files",
      400,
    );
  }
}

/** Maps a host folder to a path this process can use, or explains why not. */
async function locate(directory: string): Promise<BackupLocation> {
  const hostPath = path.posix.resolve("/", directory);
  assertAllowed(hostPath);
  if (config.HOST_ROOT) {
    const resolved = await resolveHostLinks(hostPath);
    assertAllowed(resolved);
    return { path: path.join(config.HOST_ROOT, resolved), hostPath };
  }
  // Without host access only a separately mounted BACKUP_ROOT is real; any
  // other path would live in the container and be lost with it.
  if (config.BACKUP_ROOT && isWithin(config.BACKUP_ROOT, hostPath))
    return { path: hostPath, hostPath };
  throw httpError(
    "Backup folder: the panel cannot reach this folder. Update compose.yaml to the latest version and recreate the panel",
    400,
  );
}

/** The panel-wide folder; empty keeps backups with each server's files. */
export function defaultBackupDirectory(store: Store): string {
  return store.getBackupSettings().directory || config.BACKUP_ROOT;
}

/** Creates the folder and proves it is writable before it is saved. */
export async function checkBackupDirectory(
  directory: string,
): Promise<{ freeBytes: number }> {
  const location = await locate(directory);
  const probe = path.join(location.path, `.mineserver-${crypto.randomUUID()}`);
  try {
    await mkdir(location.path, { recursive: true });
    await writeFile(probe, "", { flag: "wx" });
    const info = await statfs(location.path);
    return { freeBytes: info.bavail * info.bsize };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    throw httpError(
      `Backup folder: cannot write to ${location.hostPath} (${code})`,
      400,
    );
  } finally {
    await rm(probe, { force: true }).catch(() => undefined);
  }
}

type ServerKey = { id: string; slug: string };

// Every server gets its own subfolder, so retention and deletion can never
// touch another server's files.
function serverFolder(base: string, server: ServerKey): string {
  return path.posix.join(base, `${server.slug}-${server.id.slice(0, 8)}`);
}

/** Where new backups of a server are written. */
export async function backupLocation(
  store: Store,
  server: ServerKey,
  paths: InstancePaths,
  settings: BackupSettings,
): Promise<BackupLocation> {
  const base = settings.directory || defaultBackupDirectory(store);
  return base
    ? locate(serverFolder(base, server))
    : { path: paths.backups, hostPath: paths.backups };
}

/**
 * Every folder that can hold this server's backups, the current one first.
 * Backups made before the folder was changed stay visible and restorable.
 */
export async function backupLocations(
  store: Store,
  server: ServerKey,
  paths: InstancePaths,
  settings: BackupSettings,
): Promise<BackupLocation[]> {
  const bases = [
    settings.directory,
    defaultBackupDirectory(store),
    config.BACKUP_ROOT,
    ...store.getBackupSettings().previous,
  ].filter(Boolean);
  const own = { path: paths.backups, hostPath: paths.backups };
  const found = new Map<string, BackupLocation>();
  if (!settings.directory && !defaultBackupDirectory(store))
    found.set(own.path, own);
  for (const base of new Set(bases)) {
    try {
      const location = await locate(serverFolder(base, server));
      if (!found.has(location.path)) found.set(location.path, location);
    } catch {
      // This folder is no longer available; the others still are.
    }
  }
  if (!found.has(own.path)) found.set(own.path, own);
  return [...found.values()];
}
