import { instancePaths } from "./compose.js";
import { config } from "./config.js";
import { createBackup } from "./backups.js";
import { backupDetails } from "./backup-details.js";
import { backupLocation, backupLocations } from "./backup-location.js";
import type { ServerRow, Store } from "./db.js";
import type { ComposeManager } from "./docker.js";
import { rowConfig } from "./helpers.js";
import type { ReportProgress } from "./jobs.js";

/** Manual and scheduled backups both run through here. */
export async function runServerBackup(
  store: Store,
  docker: ComposeManager,
  row: ServerRow,
  report?: ReportProgress,
): Promise<string> {
  const paths = instancePaths(config.instancesRoot, row.id);
  const serverConfig = rowConfig(row);
  const location = await backupLocation(
    store,
    row,
    paths,
    serverConfig.backups,
  );
  const locations = await backupLocations(
    store,
    row,
    paths,
    serverConfig.backups,
  );
  const filename = await createBackup({
    id: row.id,
    paths,
    docker,
    directory: location.path,
    allDirectories: locations.map((item) => item.path),
    settings: serverConfig.backups,
    details: backupDetails(store, row.id, serverConfig),
    report,
  });
  return `Saved ${filename} in ${location.hostPath}`;
}
