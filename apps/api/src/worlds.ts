import path from "node:path";
import { createWriteStream } from "node:fs";
import {
  chmod,
  chown,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import type { ServerConfig, WorldInfo } from "@mineserver/shared";
import { createZipFromDirectory } from "./backups.js";
import type { InstancePaths } from "./compose.js";
import { config } from "./config.js";
import { resolveLevelName } from "./datapacks.js";
import type { ReportProgress } from "./jobs.js";
import type { ComposeManager } from "./docker.js";
import { httpError, pathExists, resolveWithin } from "./utils.js";

const minecraftUid = 1000;
const minecraftGid = 1000;
const directoryMode = 0o755;
const fileMode = 0o644;
const benignMetadata = new Set([".DS_Store", "Thumbs.db"]);

interface WorldZipEntry {
  entry: Entry;
  normalized: string;
  directory: boolean;
  immutable: {
    fileName: string;
    crc32: number;
    compressedSize: number;
    uncompressedSize: number;
    externalFileAttributes: number;
    generalPurposeBitFlag: number;
    compressionMethod: number;
  };
}

interface InspectedWorldZip {
  root: string;
  entries: WorldZipEntry[];
  /** True when the ZIP is a whole server backup rather than one world. */
  serverBackup: boolean;
  /** Separate Nether/End world folders (Paper) left out of the import. */
  skippedDimensions: string[];
}

export interface WorldImportFileOperations {
  rename(source: string, destination: string): Promise<void>;
  remove(
    target: string,
    options: { recursive: true; force: true },
  ): Promise<void>;
}

const defaultWorldImportFileOperations: WorldImportFileOperations = {
  rename,
  remove: rm,
};

function openZip(filename: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      filename,
      {
        lazyEntries: true,
        autoClose: true,
        decodeStrings: true,
        validateEntrySizes: true,
        strictFileNames: true,
      },
      (error, zip) => {
        if (error || !zip)
          reject(httpError(error?.message ?? "Unable to open ZIP", 400));
        else resolve(zip);
      },
    );
  });
}

function entryStream(
  zip: ZipFile,
  entry: Entry,
): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (error, stream) => {
      if (error || !stream) {
        reject(httpError(error?.message ?? "Unable to read ZIP entry", 400));
      } else {
        resolve(stream);
      }
    });
  });
}

function normalizedZipPath(name: string): string {
  const replaced = name.replace(/\\/g, "/");
  if (
    !replaced ||
    replaced.includes("\0") ||
    replaced.startsWith("/") ||
    /^[A-Za-z]:/.test(replaced)
  ) {
    throw httpError(`Unsafe ZIP path: ${name}`, 400);
  }
  const segments = replaced.split("/").filter(Boolean);
  if (!segments.length || segments.some((segment) => segment === "..")) {
    throw httpError(`Unsafe ZIP path: ${name}`, 400);
  }
  return segments.join("/");
}

function entryKind(entry: Entry): "file" | "directory" {
  const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
  const unixType = mode & 0o170000;
  if (unixType === 0o120000) {
    throw httpError(
      `World ZIP contains a symbolic link: ${entry.fileName}`,
      400,
    );
  }
  if (unixType && unixType !== 0o100000 && unixType !== 0o040000) {
    throw httpError(
      `World ZIP contains a special entry: ${entry.fileName}`,
      400,
    );
  }
  const directory = entry.fileName.endsWith("/") || unixType === 0o040000;
  if (directory && entry.uncompressedSize !== 0) {
    throw httpError(
      `World ZIP contains an invalid directory: ${entry.fileName}`,
      400,
    );
  }
  return directory ? "directory" : "file";
}

function benignPath(normalized: string): boolean {
  const segments = normalized.split("/");
  return (
    segments[0] === "__MACOSX" ||
    segments.some((segment) => benignMetadata.has(segment))
  );
}

function encryptedEntry(entry: Entry): boolean {
  return (entry.generalPurposeBitFlag & 0x1) !== 0;
}

function immutableEntryMetadata(entry: Entry): WorldZipEntry["immutable"] {
  return {
    fileName: entry.fileName,
    crc32: entry.crc32,
    compressedSize: entry.compressedSize,
    uncompressedSize: entry.uncompressedSize,
    externalFileAttributes: entry.externalFileAttributes,
    generalPurposeBitFlag: entry.generalPurposeBitFlag,
    compressionMethod: entry.compressionMethod,
  };
}

function sameEntryMetadata(
  entry: Entry,
  expected: WorldZipEntry["immutable"],
): boolean {
  const actual = immutableEntryMetadata(entry);
  return (Object.keys(expected) as Array<keyof typeof expected>).every(
    (key) => actual[key] === expected[key],
  );
}

function pathWithin(root: string, normalized: string): string {
  if (!root) return normalized;
  return normalized.startsWith(`${root}/`)
    ? normalized.slice(root.length + 1)
    : "";
}

/** Finds the main world folder inside a full server backup. */
function serverBackupWorld(
  entries: WorldZipEntry[],
  activeLevelName: string | undefined,
): { root: string; skippedDimensions: string[] } {
  const folders = entries
    .filter(
      ({ normalized, directory }) =>
        !directory && /^[^/]+\/level\.dat$/.test(normalized),
    )
    .map(({ normalized }) => normalized.split("/")[0]!);
  const dimensionOf = (folder: string) =>
    folder.replace(/_(?:nether|the_end)$/, "");
  const worlds = folders.filter(
    (folder) =>
      dimensionOf(folder) === folder || !folders.includes(dimensionOf(folder)),
  );
  const root =
    worlds.length === 1
      ? worlds[0]
      : worlds.find((folder) => folder === activeLevelName);
  if (!worlds.length) {
    throw httpError("The server backup does not contain a world", 400);
  }
  if (!root) {
    throw httpError(
      `The server backup contains several worlds (${worlds.join(", ")}). Upload a ZIP of the one you want.`,
      400,
    );
  }
  return {
    root,
    skippedDimensions: folders.filter(
      (folder) => folder !== root && dimensionOf(folder) === root,
    ),
  };
}

/** Paths are compared without case so extraction is safe on any filesystem. */
function assertUnambiguousPaths(entries: WorldZipEntry[]) {
  const seen = new Set<string>();
  const files = new Set<string>();
  const parents = new Set<string>();
  for (const { normalized, directory } of entries) {
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      throw httpError(
        `World ZIP contains a duplicate path: ${normalized}`,
        400,
      );
    }
    seen.add(key);
    if (!directory) files.add(key);
    const segments = key.split("/");
    for (let index = 1; index < segments.length; index += 1) {
      parents.add(segments.slice(0, index).join("/"));
    }
  }
  for (const file of files) {
    if (parents.has(file)) {
      throw httpError(
        `World ZIP contains a file/directory conflict: ${file}`,
        400,
      );
    }
  }
}

export async function inspectWorldZip(
  filename: string,
  activeLevelName?: string,
): Promise<InspectedWorldZip> {
  const zip = await openZip(filename);
  const entries: WorldZipEntry[] = [];
  let fileCount = 0;
  let expandedBytes = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
        zip.close();
      };
      zip.on("error", fail);
      zip.on("end", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      zip.on("entry", (entry: Entry) => {
        try {
          if (encryptedEntry(entry)) {
            throw httpError("Encrypted world ZIPs are not supported", 400);
          }
          const normalized = normalizedZipPath(entry.fileName);
          const directory = entryKind(entry) === "directory";
          if (!directory) {
            fileCount += 1;
            expandedBytes += entry.uncompressedSize;
            if (fileCount > config.MAX_WORLD_FILES) {
              throw httpError(
                `World ZIP contains more than ${config.MAX_WORLD_FILES} files`,
                400,
              );
            }
            if (expandedBytes > config.MAX_WORLD_EXPANDED_BYTES) {
              throw httpError(
                "World ZIP expands beyond the configured limit",
                400,
              );
            }
          }
          entries.push({
            entry,
            normalized,
            directory,
            immutable: immutableEntryMetadata(entry),
          });
          zip.readEntry();
        } catch (error) {
          fail(error);
        }
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }

  const hasRootFile = (name: string) =>
    entries.some((item) => !item.directory && item.normalized === name);
  if (hasRootFile("server.properties") && !hasRootFile("level.dat")) {
    const found = serverBackupWorld(entries, activeLevelName);
    const world = entries.filter(
      (item) => pathWithin(found.root, item.normalized) !== "",
    );
    assertUnambiguousPaths(world);
    return { ...found, entries: world, serverBackup: true };
  }
  assertUnambiguousPaths(entries);

  const levelData = entries.filter(
    ({ normalized, directory }) =>
      !directory && path.posix.basename(normalized) === "level.dat",
  );
  if (levelData.length === 0) {
    throw httpError("World ZIP must contain level.dat at its root", 400);
  }
  if (levelData.length > 1) {
    throw httpError("World ZIP contains multiple possible world roots", 400);
  }
  if (levelData[0]!.entry.uncompressedSize === 0) {
    throw httpError("World ZIP contains an empty level.dat", 400);
  }

  const segments = levelData[0]!.normalized.split("/");
  if (segments.length > 2) {
    throw httpError("World ZIP may use at most one wrapper directory", 400);
  }
  const root = segments.length === 1 ? "" : segments[0]!;
  for (const item of entries) {
    if (benignPath(item.normalized)) continue;
    if (!root) continue;
    if (item.normalized === root || item.normalized.startsWith(`${root}/`)) {
      continue;
    }
    throw httpError(
      "World ZIP contains files outside its world directory",
      400,
    );
  }
  return { root, entries, serverBackup: false, skippedDimensions: [] };
}

async function setMinecraftOwnership(target: string, mode: number) {
  await chmod(target, mode);
  if (process.getuid?.() === 0) {
    await chown(target, minecraftUid, minecraftGid);
  }
}

export async function extractInspectedWorld(
  filename: string,
  inspected: InspectedWorldZip,
  destination: string,
  onProgress?: (percent: number) => void,
) {
  const totalBytes = inspected.entries.reduce(
    (total, item) =>
      pathWithin(inspected.root, item.normalized)
        ? total + item.entry.uncompressedSize
        : total,
    0,
  );
  const byPath = new Map(
    inspected.entries.map((item) => [item.normalized.toLowerCase(), item]),
  );
  const zip = await openZip(filename);
  let expandedBytes = 0;
  let fileCount = 0;
  try {
    await setMinecraftOwnership(destination, directoryMode);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
        zip.close();
      };
      zip.on("error", fail);
      zip.on("end", () => {
        if (settled) return;
        settled = true;
        resolve();
      });
      zip.on("entry", (entry: Entry) => {
        void (async () => {
          const normalized = normalizedZipPath(entry.fileName);
          const withinRoot = pathWithin(inspected.root, normalized);
          if (!withinRoot || benignPath(normalized)) {
            zip.readEntry();
            return;
          }
          const expected = byPath.get(normalized.toLowerCase());
          if (
            !expected ||
            encryptedEntry(entry) ||
            !sameEntryMetadata(entry, expected.immutable) ||
            (entryKind(entry) === "directory") !== expected.directory
          ) {
            throw httpError(
              "World ZIP changed while it was being inspected",
              400,
            );
          }
          const target = path.resolve(
            destination,
            ...withinRoot.split("/").filter(Boolean),
          );
          const relative = path.relative(destination, target);
          if (
            relative === ".." ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative)
          ) {
            throw httpError(`Unsafe ZIP path: ${entry.fileName}`, 400);
          }
          if (expected.directory) {
            await mkdir(target, { recursive: true });
            await setMinecraftOwnership(target, directoryMode);
          } else {
            fileCount += 1;
            expandedBytes += entry.uncompressedSize;
            if (
              fileCount > config.MAX_WORLD_FILES ||
              expandedBytes > config.MAX_WORLD_EXPANDED_BYTES
            ) {
              throw httpError(
                "World ZIP exceeds the configured extraction limit",
                400,
              );
            }
            await mkdir(path.dirname(target), { recursive: true });
            const stream = await entryStream(zip, entry);
            await pipeline(
              stream,
              createWriteStream(target, { flags: "wx", mode: fileMode }),
            );
            await setMinecraftOwnership(target, fileMode);
            if (totalBytes > 0) {
              onProgress?.(Math.floor((expandedBytes / totalBytes) * 100));
            }
          }
          zip.readEntry();
        })().catch(fail);
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}

/**
 * Finds the world when extracted files are one world folder, such as a
 * single-player save, instead of a server. Wrapper folders are looked through.
 */
async function loneWorldFolder(data: string): Promise<string | null> {
  let folder = data;
  for (;;) {
    const entries = (await readdir(folder, { withFileTypes: true })).filter(
      (entry) => !benignPath(entry.name),
    );
    const has = (name: string) =>
      entries.some((entry) => entry.isFile() && entry.name === name);
    if (has("server.properties")) return null;
    if (has("level.dat")) return folder;
    if (entries.length !== 1 || !entries[0]!.isDirectory()) return null;
    folder = path.join(folder, entries[0]!.name);
  }
}

/** Moves a lone extracted world to where the server will load it from. */
export async function adoptLoneWorld(paths: InstancePaths, levelName: string) {
  const world = await loneWorldFolder(paths.data);
  const target = resolveWithin(paths.data, levelName);
  if (!world || world === target) return;
  // The world can be the data folder itself, so it has to leave it first.
  const staging = path.join(paths.root, `.world-${crypto.randomUUID()}`);
  await rename(world, staging);
  await rm(paths.data, { recursive: true, force: true });
  await mkdir(paths.data);
  await rename(staging, target);
}

async function directorySummary(directory: string): Promise<{
  size: number;
  modifiedAt: string;
}> {
  let size = 0;
  let modified = 0;
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop()!;
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      const info = await lstat(target);
      if (info.isSymbolicLink()) continue;
      modified = Math.max(modified, info.mtimeMs);
      if (info.isDirectory()) pending.push(target);
      else if (info.isFile()) size += info.size;
    }
  }
  const rootInfo = await stat(directory);
  return {
    size,
    modifiedAt: new Date(Math.max(modified, rootInfo.mtimeMs)).toISOString(),
  };
}

export async function worldInfo(
  id: string,
  paths: InstancePaths,
  serverConfig: ServerConfig,
  docker: ComposeManager,
): Promise<WorldInfo> {
  const [levelName, runtime] = await Promise.all([
    resolveLevelName(paths.data, serverConfig),
    docker.status(id, paths),
  ]);
  const world = resolveWithin(paths.data, levelName);
  let exists = false;
  let size: number | null = null;
  let modifiedAt: string | null = null;
  if (await pathExists(world)) {
    const info = await lstat(world);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw httpError("The active world path is not a regular directory", 409);
    }
    exists = true;
    const summary = await directorySummary(world);
    size = summary.size;
    modifiedAt = summary.modifiedAt;
  }
  return {
    levelName,
    exists,
    size,
    modifiedAt,
    serverState: runtime.state,
    canImport: runtime.state === "stopped",
  };
}

export async function createWorldExport(
  id: string,
  paths: InstancePaths,
  serverConfig: ServerConfig,
  docker: ComposeManager,
  destination: string,
  report?: ReportProgress,
): Promise<{ levelName: string; filename: string }> {
  const levelName = await resolveLevelName(paths.data, serverConfig);
  const world = resolveWithin(paths.data, levelName);
  const info = await lstat(world).catch(() => null);
  if (!info?.isDirectory() || info.isSymbolicLink()) {
    throw Object.assign(new Error("Active world not found"), {
      statusCode: 404,
    });
  }
  const state = await docker.status(id, paths);
  let savingDisabled = false;
  try {
    if (state.state === "running") {
      await docker.console(id, paths, "save-off");
      savingDisabled = true;
      await docker.console(id, paths, "save-all flush");
    } else if (state.state !== "stopped") {
      throw Object.assign(
        new Error("Wait for the server state to settle before exporting"),
        { statusCode: 409 },
      );
    }
    await createZipFromDirectory(world, destination, (percent) =>
      report?.("Compressing the world", percent),
    );
    return { levelName, filename: `${levelName}.zip` };
  } finally {
    if (savingDisabled) {
      await docker.console(id, paths, "save-on").catch(() => undefined);
    }
  }
}

export async function importWorld(
  id: string,
  upload: string,
  paths: InstancePaths,
  serverConfig: ServerConfig,
  docker: ComposeManager,
  acknowledgeLevelName: string,
  {
    fileOperations = defaultWorldImportFileOperations,
    report,
  }: {
    fileOperations?: WorldImportFileOperations;
    report?: ReportProgress;
  } = {},
): Promise<string> {
  const levelName = await resolveLevelName(paths.data, serverConfig);
  if (acknowledgeLevelName !== levelName) {
    throw Object.assign(
      new Error(
        `The active world changed from ${acknowledgeLevelName} to ${levelName}. Review the import again.`,
      ),
      { statusCode: 409 },
    );
  }
  const runtime = await docker.status(id, paths);
  if (runtime.state !== "stopped") {
    throw Object.assign(new Error("Stop the server before importing a world"), {
      statusCode: 409,
    });
  }

  report?.("Checking the archive");
  const inspected = await inspectWorldZip(upload, levelName);
  const activeWorld = resolveWithin(paths.data, levelName);
  const staging = path.join(paths.data, `.world-import-${crypto.randomUUID()}`);
  const rollback = path.join(
    paths.data,
    `.world-rollback-${crypto.randomUUID()}`,
  );
  let movedCurrent = false;
  let installed = false;
  let rollbackPreserved = false;
  await mkdir(paths.data, { recursive: true });
  await mkdir(staging, { recursive: false, mode: directoryMode });

  try {
    await extractInspectedWorld(upload, inspected, staging, (percent) =>
      report?.("Unpacking the world", percent),
    );
    report?.("Replacing the world");
    const levelData = await stat(path.join(staging, "level.dat")).catch(
      () => null,
    );
    if (!levelData?.isFile() || levelData.size === 0) {
      throw httpError("World ZIP contains no usable level.dat", 400);
    }
    // The panel mutation lease blocks starts and file-manager writes issued by
    // this process. An administrator invoking Docker directly can still race
    // after this final observation; deployments needing stronger isolation
    // must prevent out-of-band container starts while an import is active.
    const beforeSwap = await docker.status(id, paths);
    if (beforeSwap.state !== "stopped") {
      throw Object.assign(
        new Error("The server started while the world was being prepared"),
        { statusCode: 409 },
      );
    }
    if (await pathExists(activeWorld)) {
      const current = await lstat(activeWorld);
      if (!current.isDirectory() || current.isSymbolicLink()) {
        throw httpError(
          "The active world path is not a regular directory",
          409,
        );
      }
      await fileOperations.rename(activeWorld, rollback);
      movedCurrent = true;
    }
    await fileOperations.rename(staging, activeWorld);
    installed = true;
    // The swap is complete. Failing to delete the old world from here on must
    // not trigger recovery, which would discard the freshly installed world.
    movedCurrent = false;
    try {
      await fileOperations.remove(rollback, { recursive: true, force: true });
    } catch (cleanupError) {
      rollbackPreserved = true;
      console.error(
        `World import succeeded but the rollback directory ${rollback} could not be removed`,
        cleanupError,
      );
    }
    return [
      `Imported world ${levelName}. The server remains stopped.`,
      inspected.serverBackup
        ? `Only the ${inspected.root} folder was taken from the server backup.`
        : "",
      inspected.skippedDimensions.length
        ? `Not imported: ${inspected.skippedDimensions.join(", ")}. Restore the full backup to include the Nether and End.`
        : "",
    ]
      .filter(Boolean)
      .join(" ");
  } catch (error) {
    try {
      if (installed) {
        await fileOperations.remove(activeWorld, {
          recursive: true,
          force: true,
        });
        installed = false;
      }
      if (movedCurrent && (await pathExists(rollback))) {
        await fileOperations.rename(rollback, activeWorld);
        movedCurrent = false;
      }
    } catch (recoveryError) {
      rollbackPreserved = movedCurrent && (await pathExists(rollback));
      const recoveryMessage =
        recoveryError instanceof Error
          ? recoveryError.message
          : String(recoveryError);
      throw new Error(
        rollbackPreserved
          ? `World import failed and automatic recovery failed: ${recoveryMessage}. The previous world is preserved at ${rollback}`
          : `World import failed and automatic recovery failed: ${recoveryMessage}`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    await fileOperations.remove(staging, { recursive: true, force: true });
    if (!rollbackPreserved && !movedCurrent) {
      await fileOperations.remove(rollback, { recursive: true, force: true });
    }
  }
}
