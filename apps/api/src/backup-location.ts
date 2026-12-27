import path from "node:path";
import type { BackupSettings } from "@mineserver/shared";
import type { InstancePaths } from "./compose.js";
import { config } from "./config.js";
import { httpError } from "./utils.js";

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
 * The API runs in a container: a folder that is not mounted would silently
 * live in the container layer and vanish on the next update. Only folders
 * inside the mounted BACKUP_ROOT are therefore accepted.
 */
export function assertBackupDirectory(directory: string) {
  if (!directory) return;
  if (!config.BACKUP_ROOT) {
    throw httpError(
      "Backup folder: set MINESERVER_BACKUP_ROOT in .env and recreate the panel first",
      400,
    );
  }
  if (!isWithin(config.BACKUP_ROOT, directory)) {
    throw httpError(
      `Backup folder: choose ${config.BACKUP_ROOT} or a folder inside it`,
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

/** Where new backups of a server are written. */
export function backupDirectory(
  server: { id: string; slug: string },
  paths: InstancePaths,
  settings: BackupSettings,
): string {
  assertBackupDirectory(settings.directory);
  const base = settings.directory || config.BACKUP_ROOT;
  // Every server gets its own subfolder, so retention and deletion can never
  // touch another server's files.
  return base
    ? path.join(base, `${server.slug}-${server.id.slice(0, 8)}`)
    : paths.backups;
}

/**
 * Every folder that can hold this server's backups, the current one first.
 * Backups made before the folder was changed stay visible and restorable.
 */
export function backupDirectories(
  server: { id: string; slug: string },
  paths: InstancePaths,
  settings: BackupSettings,
): string[] {
  const directories: string[] = [];
  try {
    directories.push(backupDirectory(server, paths, settings));
  } catch {
    // The configured folder is no longer available; the others still are.
  }
  directories.push(
    backupDirectory(server, paths, { ...settings, directory: "" }),
    paths.backups,
  );
  return [...new Set(directories)];
}
