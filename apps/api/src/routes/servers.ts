import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance } from "fastify";
import {
  ConsoleCommandSchema,
  CreateServerSchema,
  PlayerActionSchema,
  ServerConfigSchema,
  WhitelistActionSchema,
  addonKind,
  type BackupDetails,
  type ServerActivity,
  type ServerConfig,
} from "@mineserver/shared";
import {
  createTempUpload,
  ensureAddonsReadable,
  listAddons,
} from "../addons.js";
import { backupLocations, checkBackupDirectory } from "../backup-location.js";
import { takeBackupDetails } from "../backup-details.js";
import { extractBackupUpload, isBackupFilename } from "../backups.js";
import { instancePaths, writeCompose } from "../compose.js";
import { config } from "../config.js";
import { resolveLevelName } from "../datapacks.js";
import type { AppContext } from "../app.js";
import {
  requireServer,
  rowConfig,
  serverSummary,
  uniqueSlug,
} from "../helpers.js";
import {
  listOnlinePlayers,
  savedPlayerLists,
  runPlayerAction,
  runWhitelistAction,
} from "../players.js";
import { runServerBackup } from "../server-backup.js";
import { httpError, pathExists, randomToken, sha256 } from "../utils.js";

const serverActions = [
  "run",
  "start",
  "rebuild",
  "apply",
  "stop",
  "restart",
  "pull",
  "backup",
];

export async function serversRoutes(
  app: FastifyInstance,
  context: AppContext,
): Promise<void> {
  const { store, docker, jobs } = context;

  const summary = async (
    row: Parameters<typeof serverSummary>[0],
    player: boolean,
  ) => {
    const value = await serverSummary(row, docker);
    if (!player) return value;
    const c = value.config;
    return {
      ...value,
      config: ServerConfigSchema.parse({
        name: c.name,
        publicAddress: c.publicAddress,
        version: c.version,
        type: c.type,
        port: c.port,
        serverIconUrl: c.serverIconUrl,
        maxPlayers: c.maxPlayers,
        motd: c.motd,
      }),
      runtimeError: undefined,
    };
  };
  app.get("/api/servers", async (request) =>
    Promise.all(
      store
        .listServers()
        .map((row) => summary(row, request.session?.role === "player")),
    ),
  );

  app.get("/api/activity", async (): Promise<ServerActivity[]> =>
    jobs.mutations.list().flatMap((activity) => {
      const row = store.getServer(activity.serverId);
      return row ? [{ ...activity, serverName: rowConfig(row).name }] : [];
    }),
  );

  app.post("/api/servers", async (request, reply) => {
    let body = request.body;
    let upload: { path: string; filename: string } | undefined;
    try {
      if (request.isMultipart()) {
        for await (const part of request.parts({
          limits: {
            files: 1,
            fields: 1,
            fileSize: config.MAX_WORLD_UPLOAD_BYTES,
          },
        })) {
          if (part.type === "field") {
            if (
              part.fieldname !== "config" ||
              typeof part.value !== "string" ||
              part.valueTruncated
            ) {
              throw httpError("Invalid server settings", 400);
            }
            try {
              body = JSON.parse(part.value);
            } catch {
              throw httpError("Invalid server settings", 400);
            }
            continue;
          }
          if (part.fieldname !== "backup" || !isBackupFilename(part.filename)) {
            throw httpError(
              "Choose a server backup ZIP, .tgz, or .tar.gz file",
              400,
            );
          }
          const temp = await createTempUpload(config.tempRoot);
          upload = { path: temp.path, filename: part.filename };
          await pipeline(part.file, temp.stream);
          if (part.file.truncated) {
            throw httpError("Upload exceeds the configured size limit", 413);
          }
        }
        if (!upload) throw httpError("Choose a server backup file", 400);
      }

      const { acceptEula: _acceptEula, ...input } =
        CreateServerSchema.parse(body);
      let serverConfig: ServerConfig = input;
      let details: BackupDetails | null = null;
      if (serverConfig.backups.directory)
        await checkBackupDirectory(serverConfig.backups.directory);
      if (store.getServerByPort(serverConfig.port)) {
        throw httpError(`Port ${serverConfig.port} is already assigned`, 409);
      }

      const id = crypto.randomUUID();
      const paths = instancePaths(config.instancesRoot, id);
      try {
        if (upload) {
          await extractBackupUpload(upload.path, upload.filename, paths.data);
          details = await takeBackupDetails(
            paths.data,
            paths.addons,
            serverConfig,
          );
          const levelName = await resolveLevelName(paths.data, serverConfig);
          const levelFile = await stat(
            path.join(paths.data, levelName, "level.dat"),
          ).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT" && error.code !== "ENOTDIR")
              throw error;
            return null;
          });
          if (!levelFile?.isFile()) {
            throw httpError(
              `The archive is missing ${levelName}/level.dat. Choose a server backup from the Backups tab and check any level-name override.`,
              400,
            );
          }
          serverConfig = {
            ...serverConfig,
            customProperties: {
              ...serverConfig.customProperties,
              "level-name": levelName,
            },
          };
        }

        await writeCompose(id, serverConfig, paths);
        store.insertServer(
          id,
          uniqueSlug(store, serverConfig.name),
          serverConfig,
        );
      } catch (error) {
        await rm(paths.root, { recursive: true, force: true });
        throw error;
      }
      for (const source of details?.addonSources ?? []) {
        try {
          store.recordAddonSource({ ...source, server_id: id });
        } catch (error) {
          // The add-on itself is in place; only its update link is lost.
          request.log.warn({ err: error }, "Could not restore add-on source");
        }
      }
      return reply
        .code(201)
        .send(await serverSummary(requireServer(store, id), docker));
    } finally {
      if (upload) await rm(upload.path, { force: true });
    }
  });

  app.get<{ Params: { id: string } }>("/api/servers/:id", async (request) => {
    const row = requireServer(store, request.params.id);
    return summary(row, request.session?.role === "player");
  });

  app.put<{ Params: { id: string } }>("/api/servers/:id", async (request) => {
    const row = requireServer(store, request.params.id);
    const serverConfig = ServerConfigSchema.parse(request.body);
    const previousDirectory = rowConfig(row).backups.directory;
    if (serverConfig.backups.directory !== previousDirectory) {
      if (serverConfig.backups.directory)
        await checkBackupDirectory(serverConfig.backups.directory);
      store.rememberBackupDirectory(previousDirectory);
    }
    if (store.getServerByPort(serverConfig.port, row.id)) {
      throw Object.assign(
        new Error(`Port ${serverConfig.port} is already assigned`),
        {
          statusCode: 409,
        },
      );
    }
    return jobs.mutations.runExclusive(
      row.id,
      "server-config-update",
      async () => {
        const current = rowConfig(row);
        const { publicAddress: _oldAddress, ...oldSettings } = current;
        const { publicAddress: _newAddress, ...newSettings } = serverConfig;
        if (JSON.stringify(oldSettings) === JSON.stringify(newSettings)) {
          store.updatePublicAddress(row.id, serverConfig.publicAddress);
          return serverSummary(store.getServer(row.id)!, docker);
        }
        store.updateServer(row.id, serverConfig);
        await writeCompose(
          row.id,
          serverConfig,
          instancePaths(config.instancesRoot, row.id),
        );
        return serverSummary(store.getServer(row.id)!, docker);
      },
    );
  });

  app.post<{
    Params: { id: string; action: string };
  }>("/api/servers/:id/actions/:action", async (request, reply) => {
    const row = requireServer(store, request.params.id);
    const paths = instancePaths(config.instancesRoot, row.id);
    const action = request.params.action;
    if (!serverActions.includes(action)) {
      throw httpError(`Unknown action: ${action}`, 400);
    }
    const operation = jobs.runExclusive(row.id, action, async (report) => {
      if (
        ["run", "start", "rebuild", "apply", "restart", "pull"].includes(action)
      ) {
        await ensureAddonsReadable(paths.addons);
      }
      if (action === "run" || action === "start") {
        const runtime = await docker.status(row.id, paths);
        await docker.startExisting(row.id, paths);
        // With no existing container, Compose creates one from the current
        // file. Otherwise --no-recreate deliberately leaves changes pending.
        if (!runtime.exists) {
          store.markApplied(row.id);
          await rm(paths.backupMigrationMarker, { force: true });
        }
      } else if (action === "rebuild" || action === "apply") {
        await docker.rebuild(row.id, paths);
        store.markApplied(row.id);
        await rm(paths.backupMigrationMarker, { force: true });
      } else if (action === "stop") {
        await docker.stop(row.id, paths);
      } else if (action === "restart") {
        await docker.restart(row.id, paths);
      } else if (action === "pull") {
        await docker.pull(row.id, paths);
        store.markApplied(row.id);
        await rm(paths.backupMigrationMarker, { force: true });
      } else if (action === "backup") {
        return runServerBackup(store, docker, row, report);
      }
    });
    return reply.code(202).send(operation);
  });

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/stats",
    async (request) => {
      const row = requireServer(store, request.params.id);
      return docker.stats(row.id, instancePaths(config.instancesRoot, row.id));
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/players",
    async (request) => {
      const row = requireServer(store, request.params.id);
      return listOnlinePlayers(
        docker,
        row.id,
        instancePaths(config.instancesRoot, row.id),
      );
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/players/lists",
    async (request) => {
      const row = requireServer(store, request.params.id);
      return savedPlayerLists(instancePaths(config.instancesRoot, row.id).data);
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/servers/:id/players/actions",
    async (request) => {
      const row = requireServer(store, request.params.id);
      const body = PlayerActionSchema.parse(request.body);
      return jobs.mutations.runExclusive(row.id, "player-action", () =>
        runPlayerAction(
          docker,
          row.id,
          instancePaths(config.instancesRoot, row.id),
          body,
        ),
      );
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/servers/:id/whitelist/actions",
    async (request) => {
      const row = requireServer(store, request.params.id);
      const body = WhitelistActionSchema.parse(request.body);
      return jobs.mutations.runExclusive(row.id, "whitelist-action", () =>
        runWhitelistAction(
          docker,
          row.id,
          instancePaths(config.instancesRoot, row.id),
          body,
        ),
      );
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/servers/:id/addons/share",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      const row = requireServer(store, request.params.id);
      const kind = addonKind(rowConfig(row).type);
      if (!kind)
        throw httpError(
          "This server type does not support managed add-ons",
          400,
        );
      const files = await listAddons(
        instancePaths(config.instancesRoot, row.id).addons,
      );
      if (files.length === 0) throw httpError("No add-ons to share", 400);
      const token = randomToken();
      const expiresAt = new Date(
        Date.now() + config.ADDON_SHARE_TTL_MINUTES * 60_000,
      ).toISOString();
      store.createAddonShare(sha256(token), row.id, expiresAt);
      return reply.code(201).send({
        path: `/api/public/addons/${token}`,
        expiresAt,
      });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { tail?: string } }>(
    "/api/servers/:id/logs",
    async (request) => {
      const row = requireServer(store, request.params.id);
      const requestedTail = Number.parseInt(request.query.tail ?? "1000", 10);
      const tail = Number.isFinite(requestedTail)
        ? Math.min(Math.max(requestedTail, 50), 5000)
        : 1000;
      return {
        logs: (
          await docker.logs(
            row.id,
            instancePaths(config.instancesRoot, row.id),
            tail,
          )
        ).stdout,
      };
    },
  );

  app.post<{ Params: { id: string } }>(
    "/api/servers/:id/console",
    async (request) => {
      const row = requireServer(store, request.params.id);
      const body = ConsoleCommandSchema.parse(request.body);
      return jobs.mutations.runExclusive(
        row.id,
        "console-command",
        async () => {
          const result = await docker.console(
            row.id,
            instancePaths(config.instancesRoot, row.id),
            body.command,
          );
          return { output: result.stdout.trim() };
        },
      );
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/servers/:id/operations",
    async (request) => {
      requireServer(store, request.params.id);
      return store.listOperations(request.params.id);
    },
  );

  app.delete<{
    Params: { id: string };
    Querystring: { permanent?: string };
  }>("/api/servers/:id", async (request) => {
    const row = requireServer(store, request.params.id);
    return jobs.mutations.runExclusive(row.id, "server-delete", async () => {
      const paths = instancePaths(config.instancesRoot, row.id);
      await docker.down(row.id, paths).catch(() => undefined);
      if (request.query.permanent === "true") {
        for (const location of await backupLocations(
          store,
          row,
          paths,
          rowConfig(row).backups,
        )) {
          await rm(location.path, { recursive: true, force: true });
        }
        await rm(paths.root, { recursive: true, force: true });
      } else if (await pathExists(paths.root)) {
        const archiveRoot = path.join(config.DATA_ROOT, "archived");
        await mkdir(archiveRoot, { recursive: true });
        await rename(
          paths.root,
          path.join(archiveRoot, `${row.slug}-${Date.now()}`),
        );
      }
      store.deleteServer(row.id);
      return { ok: true };
    });
  });
}
