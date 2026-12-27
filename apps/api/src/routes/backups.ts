import { createReadStream } from "node:fs";
import path from "node:path";
import { stat } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import {
  backupPath,
  listBackups,
  removeBackup,
  restoreBackup,
} from "../backups.js";
import { backupDirectories } from "../backup-location.js";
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
  const directories = (row: ServerRow) =>
    backupDirectories(
      row,
      instancePaths(config.instancesRoot, row.id),
      rowConfig(row).backups,
    );

  app.get("/api/settings/backups", async () => ({
    root: config.BACKUP_ROOT || null,
  }));

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/backups",
    async (request) => {
      const row = requireServer(store, request.params.id);
      return listBackups(directories(row));
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/backups/location",
    async (request) => {
      const row = requireServer(store, request.params.id);
      return { directory: directories(row)[0] };
    },
  );

  app.get<{ Params: { id: string; filename: string } }>(
    "/api/servers/:id/backups/:filename/download",
    async (request, reply) => {
      const row = requireServer(store, request.params.id);
      const target = await backupPath(
        directories(row),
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
      const operation = jobs.runExclusive(row.id, "restore", (report) =>
        restoreBackup(
          row.id,
          filename,
          paths,
          directories(row),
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
        await removeBackup(directories(row), request.params.filename);
        return { ok: true };
      });
    },
  );
}
