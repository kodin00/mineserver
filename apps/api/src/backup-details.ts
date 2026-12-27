import path from "node:path";
import { copyFile, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import {
  BackupDetailsSchema,
  addonKind,
  backupDetailsFolder,
  type BackupDetails,
  type ServerConfig,
} from "@mineserver/shared";
import type { Store } from "./db.js";
import { pathExists } from "./utils.js";

const addonFile = /^[^/\\]+\.jar(?:\.disabled)?$/i;
const maxDetailsBytes = 8 * 1024 * 1024;

/**
 * Panel-only state worth keeping in a backup. Image environment values can
 * hold API keys, and backups get copied around, so only their names are saved.
 */
export function backupDetails(
  store: Store,
  serverId: string,
  config: ServerConfig,
): BackupDetails {
  const { advancedEnv, backups, ...settings } = config;
  const { directory: _directory, ...schedule } = backups;
  return {
    format: 1,
    config: { ...settings, backups: schedule },
    omittedEnvironment: Object.keys(advancedEnv),
    addonSources: store
      .listAddonSources(serverId)
      .map(({ server_id: _serverId, ...source }) => source),
  };
}

/**
 * Takes the panel's own folder out of extracted server files. The add-ons move
 * to the server's add-on folder when it runs the same kind of add-on.
 */
export async function takeBackupDetails(
  data: string,
  addons: string,
  config: ServerConfig,
): Promise<BackupDetails | null> {
  const folder = path.join(data, backupDetailsFolder);
  try {
    const manifest = path.join(folder, "server.json");
    const info = await stat(manifest).catch(() => null);
    if (!info?.isFile() || info.size > maxDetailsBytes) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(manifest, "utf8"));
    } catch {
      return null;
    }
    const parsed = BackupDetailsSchema.safeParse(raw);
    if (!parsed.success) return null;
    const details = parsed.data;
    const kind = addonKind(config.type);
    if (!kind || kind !== addonKind(details.config.type)) {
      return { ...details, addonSources: [] };
    }
    const source = path.join(folder, "addons");
    if (await pathExists(source)) {
      await mkdir(addons, { recursive: true });
      for (const entry of await readdir(source, { withFileTypes: true })) {
        if (!entry.isFile() || !addonFile.test(entry.name)) continue;
        await copyFile(
          path.join(source, entry.name),
          path.join(addons, entry.name),
        );
      }
    }
    return details;
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
