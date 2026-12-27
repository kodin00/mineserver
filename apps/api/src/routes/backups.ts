import { createReadStream } from "node:fs";
import path from "node:path";
import { stat } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  backupPath,
  listBackups,
  removeBackup,
  restoreBackup,
} from "../backups.js";
import { backupLocations, checkBackupDirectory } from "../backup-location.js";
import {
  BackupDirectorySchema,
  type BackupFolderSettings,
} from "@mineserver/shared";
import { instancePaths } from "../compose.js";
import { config } from "../config.js";
import type { AppContext } from "../app.js";
import type { ServerRow } from "../db.js";
import { requireServer, rowConfig } from "../helpers.js";

export async function backupsRoutes(
  app: FastifyInstance,
  context: AppContext,
): Promise<void> {
  const { store, docker, jobs } = context;
  const locations = (row: ServerRow) =>
    backupLocations(
      store,
      row,
      instancePaths(config.instancesRoot, row.id),
      rowConfig(row).backups,
    );
  const directories = async (row: ServerRow) =>
    (await locations(row)).map((location) => location.path);

  const settings = (freeBytes: number | null = null): BackupFolderSettings => ({
    directory: store.getBackupSettings().directory,
    // Used when the panel setting is empty.
    fallback: config.BACKUP_ROOT || null,
    available: Boolean(config.HOST_ROOT || config.BACKUP_ROOT),
    freeBytes,
  });

  app.get("/api/settings/backups", async () => settings());

  app.put("/api/settings/backups", async (request) => {
    const { directory } = z
      .object({ directory: BackupDirectorySchema })
      .parse(request.body);
    const effective = directory || config.BACKUP_ROOT;
    const checked = effective ? await checkBackupDirectory(effective) : null;
    store.setBackupDirectory(directory);
    return settings(checked?.freeBytes);
  });

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/backups",
    async (request) => {
      const row = requireServer(store, request.params.id);
      return listBackups(await directories(row));
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/backups/location",
    async (request) => {
      const row = requireServer(store, request.params.id);
      return { directory: (await locations(row))[0]!.hostPath };
    },
  );

  app.get<{ Params: { id: string; filename: string } }>(
    "/api/servers/:id/backups/:filename/download",
    async (request, reply) => {
      const row = requireServer(store, request.params.id);
      const target = await backupPath(
        await directories(row),
        request.params.filename,
      );
      const filename = path.basename(target);
      const info = await stat(target);
      reply.header(
        "content-disposition",
        `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
      );
      reply.header("content-length", String(info.size));
      reply.type(
        filename.toLowerCase().endsWith(".zip")
          ? "application/zip"
          : "application/gzip",
      );
      return reply.send(createReadStream(target));
    },
  );

  app.post<{ Params: { id: string; filename: string } }>(
    "/api/servers/:id/backups/:filename/restore",
    async (request, reply) => {
      const row = requireServer(store, request.params.id);
      const filename = request.params.filename;
      const paths = instancePaths(config.instancesRoot, row.id);
      const operation = jobs.runExclusive(row.id, "restore", async (report) =>
        restoreBackup(
          row.id,
          filename,
          paths,
          await directories(row),
          docker,
          report,
        ),
      );
      return reply.code(202).send(operation);
    },
  );

  app.delete<{ Params: { id: string; filename: string } }>(
    "/api/servers/:id/backups/:filename",
    async (request) => {
      const row = requireServer(store, request.params.id);
      return jobs.mutations.runExclusive(row.id, "backup-delete", async () => {
        await removeBackup(await directories(row), request.params.filename);
        return { ok: true };
      });
    },
  );
}
