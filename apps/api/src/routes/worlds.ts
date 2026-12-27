import { createReadStream } from "node:fs";
import { open, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyReply } from "fastify";
import { WorldImportSchema, type WorldExportStatus } from "@mineserver/shared";
import { createTempUpload } from "../addons.js";
import { instancePaths } from "../compose.js";
import { config, worldExportsDirectory } from "../config.js";
import { httpError } from "../utils.js";
import type { AppContext } from "../app.js";
import { enforceTotalLimit, requireServer, rowConfig } from "../helpers.js";
import { resolveLevelName } from "../datapacks.js";
import { createWorldExport, importWorld, worldInfo } from "../worlds.js";

const exportLifetimeMs = 60 * 60_000;

function worldDownloadHeaders(
  reply: FastifyReply,
  filename: string,
  size: number,
) {
  return reply
    .header(
      "content-disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
    )
    .header("content-length", size)
    .header("cache-control", "no-store, private, max-age=0")
    .header("x-content-type-options", "nosniff")
    .type("application/zip");
}

export async function worldsRoutes(
  app: FastifyInstance,
  context: AppContext,
): Promise<void> {
  const { store, docker, jobs } = context;
  const worldExports = new Map<string, WorldExportStatus>();
  const directory = worldExportsDirectory();
  const archivePath = (id: string) => path.join(directory, `${id}.zip`);

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/world",
    async (request) => {
      const row = requireServer(store, request.params.id);
      return worldInfo(
        row.id,
        instancePaths(config.instancesRoot, row.id),
        rowConfig(row),
        docker,
      );
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/world/export",
    async (request, reply) => {
      const row = requireServer(store, request.params.id);
      const paths = instancePaths(config.instancesRoot, row.id);
      const lease = jobs.mutations.acquire(row.id, "world-export");
      const destination = path.join(config.tempRoot, crypto.randomUUID());
      try {
        const exported = await createWorldExport(
          row.id,
          paths,
          rowConfig(row),
          docker,
          destination,
        );
        const info = await stat(destination);
        worldDownloadHeaders(
          reply,
          `${row.slug}-${exported.filename}`,
          info.size,
        );
        const stream = createReadStream(destination);
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          lease.release();
          void rm(destination, { force: true }).catch((error) => {
            request.log.error({ err: error }, "Could not remove world export");
          });
        };
        stream.once("close", cleanup);
        stream.once("error", cleanup);
        reply.raw.once("close", cleanup);
        return reply.send(stream);
      } catch (error) {
        lease.release();
        await rm(destination, { force: true });
        throw error;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/servers/:id/world/export",
    async (request, reply) => {
      const row = requireServer(store, request.params.id);
      const paths = instancePaths(config.instancesRoot, row.id);
      const id = crypto.randomUUID();
      const destination = archivePath(id);
      const previous = worldExports.get(row.id);
      const initial: WorldExportStatus = { state: "preparing" };
      const removeArchive = async (filename: string) => {
        try {
          await rm(filename, { force: true });
        } catch (error) {
          app.log.error({ err: error }, "Could not remove world export");
        }
      };

      jobs.runExclusive(row.id, "world-export", async (report) => {
        worldExports.set(row.id, initial);
        try {
          if (previous?.state === "ready") {
            await removeArchive(archivePath(previous.id));
          }
          const exported = await createWorldExport(
            row.id,
            paths,
            rowConfig(row),
            docker,
            destination,
            report,
          );
          const { size } = await stat(destination);
          const ready: WorldExportStatus = {
            state: "ready",
            id,
            filename: `${row.slug}-${exported.filename}`,
            size,
            expiresAt: new Date(Date.now() + exportLifetimeMs).toISOString(),
          };
          worldExports.set(row.id, ready);
          setTimeout(() => {
            if (worldExports.get(row.id) === ready) worldExports.delete(row.id);
            void removeArchive(destination);
          }, exportLifetimeMs).unref();
          return "World export ready to download";
        } catch (error) {
          const status = (error as { statusCode?: number }).statusCode;
          const message =
            error instanceof Error && status && status >= 400 && status < 500
              ? error.message
              : "Unable to prepare the world ZIP";
          if (message === "Unable to prepare the world ZIP") {
            request.log.error({ err: error }, "World export failed");
          }
          worldExports.set(row.id, { state: "failed", message });
          await removeArchive(destination);
          throw new Error(message);
        }
      });
      return reply.code(202).header("cache-control", "no-store").send(initial);
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/world/export/status",
    async (request, reply) => {
      const row = requireServer(store, request.params.id);
      return reply
        .header("cache-control", "no-store")
        .send(worldExports.get(row.id) ?? { state: "idle" });
    },
  );

  app.get<{ Params: { id: string; exportId: string } }>(
    "/api/servers/:id/world/export/:exportId",
    async (request, reply) => {
      const row = requireServer(store, request.params.id);
      const prepared = worldExports.get(row.id);
      const unavailable = () =>
        httpError(
          "This world export is no longer available. Prepare a new ZIP.",
          404,
        );
      if (
        prepared?.state !== "ready" ||
        prepared.id !== request.params.exportId
      ) {
        throw unavailable();
      }
      const file = await open(archivePath(prepared.id), "r").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") throw unavailable();
          throw error;
        },
      );
      return worldDownloadHeaders(reply, prepared.filename, prepared.size).send(
        file.createReadStream(),
      );
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/servers/:id/world/import",
    async (request, reply) => {
      const row = requireServer(store, request.params.id);
      const paths = instancePaths(config.instancesRoot, row.id);
      const currentLevelName = await resolveLevelName(
        paths.data,
        rowConfig(row),
      );
      const runtime = await docker.status(row.id, paths);
      if (runtime.state !== "stopped") {
        throw Object.assign(
          new Error("Stop the server before importing a world"),
          {
            statusCode: 409,
          },
        );
      }

      let upload: { path: string } | null = null;
      let fields: Record<string, string> = {};
      const limit = enforceTotalLimit(config.MAX_WORLD_UPLOAD_BYTES);
      try {
        for await (const part of request.parts({
          limits: { fileSize: config.MAX_WORLD_UPLOAD_BYTES },
        })) {
          if (part.type === "file") {
            if (upload) throw httpError("Choose exactly one world ZIP", 400);
            if (!part.filename.toLowerCase().endsWith(".zip")) {
              throw httpError("Only ZIP world archives are accepted", 400);
            }
            const temp = await createTempUpload(config.tempRoot);
            upload = { path: temp.path };
            await pipeline(part.file, limit(), temp.stream);
            if (part.file.truncated) {
              throw Object.assign(
                new Error("Upload exceeds the configured size limit"),
                { statusCode: 413 },
              );
            }
          } else {
            fields[part.fieldname] = String(part.value);
          }
        }
        if (!upload) throw httpError("Choose a world ZIP to import", 400);
        const body = WorldImportSchema.parse({
          acknowledgeLevelName: fields.acknowledgeLevelName,
          overwrite: fields.overwrite === "true",
        });
        if (body.acknowledgeLevelName !== currentLevelName) {
          throw Object.assign(
            new Error(
              `The active world changed to ${currentLevelName}. Review the import again.`,
            ),
            { statusCode: 409 },
          );
        }
        const uploadPath = upload.path;
        const operation = jobs.runExclusive(
          row.id,
          "world-import",
          async (report) => {
            try {
              return await importWorld(
                row.id,
                uploadPath,
                paths,
                rowConfig(row),
                docker,
                body.acknowledgeLevelName,
                { report },
              );
            } finally {
              await rm(uploadPath, { force: true });
            }
          },
        );
        upload = null;
        return reply.code(202).send(operation);
      } finally {
        if (upload) await rm(upload.path, { force: true });
      }
    },
  );
}
