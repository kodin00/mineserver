import path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { extract } from "tar-stream";
import { ZipArchive } from "archiver";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import {
  backupDetailsFolder,
  type BackupDetails,
  type BackupFile,
  type BackupSettings,
} from "@mineserver/shared";
import { config } from "./config.js";
import type { InstancePaths } from "./compose.js";
import type { ComposeManager } from "./docker.js";
import type { ReportProgress } from "./jobs.js";
import {
  httpError,
  pathExists,
  resolveWithin,
  runCommand,
  safeFilename,
} from "./utils.js";

const backupPattern = /\.(?:zip|tgz|tar\.gz)$/i;
const activeBackups = new Set<string>();

function backupStamp(date = new Date()): string {
  return date
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
    .replace(/[:]/g, "-");
}

function openZip(filename: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(
      filename,
      { lazyEntries: true, autoClose: true },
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
      if (error || !stream)
        reject(httpError(error?.message ?? "Unable to read ZIP entry", 400));
      else resolve(stream);
    });
  });
}

export function isBackupFilename(filename: string): boolean {
  return backupPattern.test(filename);
}

function backupEntryPath(destination: string, name: string): string {
  const normalized = name.replace(/\\/g, "/").replace(/^\.\/+/, "");
  const segments = normalized.split("/").filter(Boolean);
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    segments.some((segment) => segment === "..")
  ) {
    throw httpError("Backup contains an unsafe file path", 400);
  }
  return resolveWithin(
    destination,
    ...segments.filter((segment) => segment !== "."),
  );
}

function backupExtractor(destination: string) {
  let fileCount = 0;
  let expandedBytes = 0;

  return async function extractEntry(
    name: string,
    directory: boolean,
    size: number,
    openStream: () => Promise<
      NodeJS.ReadableStream | AsyncIterable<Uint8Array>
    >,
  ) {
    const target = backupEntryPath(destination, name);
    if (directory) {
      await mkdir(target, { recursive: true });
      return;
    }

    fileCount += 1;
    expandedBytes += size;
    if (fileCount > config.MAX_WORLD_FILES) {
      throw httpError("Backup contains too many files (MAX_WORLD_FILES)", 400);
    }
    if (expandedBytes > config.MAX_WORLD_EXPANDED_BYTES) {
      throw httpError("Backup expands beyond MAX_WORLD_EXPANDED_BYTES", 400);
    }

    await mkdir(path.dirname(target), { recursive: true });
    await pipeline(
      await openStream(),
      createWriteStream(target, { flags: "wx", mode: 0o644 }),
    );
  };
}

async function extractZip(filename: string, destination: string) {
  const zip = await openZip(filename);
  const extractEntry = backupExtractor(destination);
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      zip.on("error", () => fail(httpError("Backup ZIP is invalid", 400)));
      zip.on("end", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      zip.on("entry", (entry: Entry) => {
        void (async () => {
          const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
          if ((mode & 0o170000) === 0o120000) {
            throw httpError("Backup contains a symbolic link", 400);
          }
          await extractEntry(
            entry.fileName,
            entry.fileName.endsWith("/"),
            entry.uncompressedSize,
            () => entryStream(zip, entry),
          );
          zip.readEntry();
        })().catch(fail);
      });
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}

async function extractLegacyBackup(upload: string, destination: string) {
  const archive = extract();
  const extractEntry = backupExtractor(destination);
  let currentEntry = Promise.resolve();
  let entryError: Error | undefined;

  archive.on("entry", (header, stream, next) => {
    currentEntry = (async () => {
      const directory = header.type === "directory";
      if (
        (!directory && header.type !== "file") ||
        (directory && header.size)
      ) {
        throw httpError("Backup contains a link or unsupported entry", 400);
      }
      const size = header.size ?? 0;
      if (!Number.isSafeInteger(size) || size < 0) {
        throw httpError("Backup contains an invalid tar entry", 400);
      }
      // streamx supports async iteration on readable streams at runtime.
      const contents = stream as typeof stream & AsyncIterable<Uint8Array>;
      await extractEntry(header.name, directory, size, async () => contents);
      if (directory) stream.resume();
    })().then(
      () => next(),
      (error: Error) => {
        entryError = error;
        next(error);
      },
    );
  });
  try {
    await pipeline(createReadStream(upload), createGunzip(), archive);
  } catch {
    throw (
      entryError ?? httpError("Unable to read the compressed tar backup", 400)
    );
  } finally {
    await currentEntry;
  }
}

export async function extractBackupUpload(
  upload: string,
  filename: string,
  destination: string,
) {
  await mkdir(destination, { recursive: true });
  try {
    if (filename.toLowerCase().endsWith(".zip")) {
      await extractZip(upload, destination);
    } else {
      await extractLegacyBackup(upload, destination);
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOTDIR" || code === "EISDIR") {
      throw httpError("Backup contains conflicting file paths", 400);
    }
    throw error;
  }
}

async function directoryBytes(directory: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    // Files can disappear while a running server is being archived.
    if (entry.isDirectory()) {
      total += await directoryBytes(target).catch(() => 0);
    } else if (entry.isFile()) {
      total += await stat(target).then(
        (info) => info.size,
        () => 0,
      );
    }
  }
  return total;
}

export async function createZipFromDirectory(
  source: string,
  destination: string,
  onProgress?: (percent: number) => void,
  panelFiles?: { details: BackupDetails; addons: string },
) {
  await mkdir(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${crypto.randomUUID()}.partial`;
  const output = createWriteStream(temporary, { flags: "wx", mode: 0o600 });
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const completed = new Promise<void>((resolve, reject) => {
    output.on("close", resolve);
    output.on("error", reject);
    archive.on("error", reject);
    archive.on("warning", (error) => {
      if (error.code !== "ENOENT") reject(error);
    });
  });
  if (onProgress) {
    // Measured up front: archiver's own total keeps growing as it walks.
    const totalBytes =
      (await directoryBytes(source).catch(() => 0)) +
      (panelFiles ? await directoryBytes(panelFiles.addons).catch(() => 0) : 0);
    onProgress(0);
    archive.on("progress", ({ fs }) => {
      if (totalBytes > 0) {
        onProgress(
          Math.min(99, Math.floor((fs.processedBytes / totalBytes) * 100)),
        );
      }
    });
  }
  archive.pipe(output);
  archive.directory(source, false, (entry) =>
    entry.type === "symlink" ||
    (panelFiles && entry.name.split("/")[0] === backupDetailsFolder)
      ? false
      : entry,
  );
  if (panelFiles) {
    archive.append(JSON.stringify(panelFiles.details, null, 2), {
      name: `${backupDetailsFolder}/server.json`,
    });
    if (await pathExists(panelFiles.addons)) {
      archive.directory(
        panelFiles.addons,
        `${backupDetailsFolder}/addons`,
        (entry) => (entry.type === "symlink" ? false : entry),
      );
    }
  }
  try {
    await Promise.all([archive.finalize(), completed]);
    await rename(temporary, destination);
  } catch (error) {
    archive.abort();
    output.destroy();
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

/** Lists the archives in all of a server's backup folders, newest first. */
async function findBackups(
  directories: string[],
): Promise<Array<BackupFile & { path: string }>> {
  const found = new Map<string, BackupFile & { path: string }>();
  for (const directory of directories) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        // An unavailable older folder must not hide the other backups.
        if (error.code === "ENOENT" || directory !== directories[0]) return [];
        throw error;
      },
    );
    for (const entry of entries) {
      if (!entry.isFile() || !isBackupFilename(entry.name)) continue;
      if (found.has(entry.name)) continue;
      const target = path.join(directory, entry.name);
      const info = await stat(target);
      found.set(entry.name, {
        name: entry.name,
        size: info.size,
        createdAt: info.mtime.toISOString(),
        path: target,
      });
    }
  }
  return [...found.values()].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  );
}

export async function listBackups(
  directories: string[],
): Promise<BackupFile[]> {
  return (await findBackups(directories)).map(
    ({ path: _path, ...file }) => file,
  );
}

/** Resolves an existing backup by name, or fails with 404. */
export async function backupPath(
  directories: string[],
  filename: string,
): Promise<string> {
  const safe = safeFilename(filename);
  if (!isBackupFilename(safe)) throw httpError("Invalid backup file", 400);
  for (const directory of directories) {
    const target = path.join(directory, safe);
    if (await pathExists(target)) return target;
  }
  throw httpError("Backup not found", 404);
}

async function pruneBackups(directories: string[], settings: BackupSettings) {
  const files = await findBackups(directories);
  const cutoff = Date.now() - settings.retainDays * 24 * 60 * 60_000;
  await Promise.all(
    files
      .filter(
        (file, index) =>
          index >= settings.retainCount ||
          new Date(file.createdAt).getTime() < cutoff,
      )
      .map((file) => rm(file.path, { force: true })),
  );
}

export async function createBackup({
  id,
  paths,
  docker,
  directory,
  allDirectories,
  settings,
  details,
  report,
}: {
  id: string;
  paths: InstancePaths;
  docker: ComposeManager;
  directory: string;
  allDirectories: string[];
  settings: BackupSettings;
  details: BackupDetails;
  report?: ReportProgress | undefined;
}): Promise<string> {
  if (activeBackups.has(id))
    throw httpError("A backup is already running", 400);
  activeBackups.add(id);
  try {
    await mkdir(directory, { recursive: true });
    report?.("Saving the world");
    await docker.console(id, paths, "save-off");
    try {
      await docker.console(id, paths, "save-all flush");
      const filename = `${id}-${backupStamp()}.zip`;
      await createZipFromDirectory(
        paths.data,
        path.join(directory, filename),
        (percent) => report?.("Compressing files", percent),
        { details, addons: paths.addons },
      );
      await pruneBackups(allDirectories, settings);
      return filename;
    } finally {
      await docker.console(id, paths, "save-on").catch(() => undefined);
    }
  } finally {
    activeBackups.delete(id);
  }
}

export async function removeBackup(directories: string[], filename: string) {
  await rm(await backupPath(directories, filename));
}

export async function restoreBackup(
  id: string,
  filename: string,
  paths: InstancePaths,
  directories: string[],
  docker: ComposeManager,
  report?: ReportProgress,
) {
  const backup = await backupPath(directories, filename);
  const state = await docker.status(id, paths);
  if (state.state !== "stopped")
    throw httpError("Stop the server before restoring a backup", 400);

  const stamp = backupStamp();
  const safety = path.join(
    directories[0] ?? paths.backups,
    `pre-restore-${stamp}.zip`,
  );
  const staging = path.join(paths.root, `.restore-${crypto.randomUUID()}`);
  const rollback = path.join(paths.root, `.rollback-${stamp}`);
  await mkdir(staging, { recursive: false });

  try {
    await createZipFromDirectory(paths.data, safety, (percent) =>
      report?.("Creating a safety snapshot", percent),
    );
    report?.("Extracting the backup");
    if (backup.toLowerCase().endsWith(".zip")) {
      await extractZip(backup, staging);
    } else {
      await runCommand(
        "tar",
        ["-xzf", backup, "-C", staging, "--no-same-owner"],
        { timeoutMs: 60 * 60_000 },
      );
    }
    // The server keeps its current panel settings and add-ons.
    await rm(path.join(staging, backupDetailsFolder), {
      recursive: true,
      force: true,
    });
    await docker.down(id, paths).catch(() => undefined);
    // Flag-based swap with rollback (same pattern as world import): if either
    // rename fails mid-swap, put the original data directory back so a failed
    // restore can never leave the server without a data directory.
    let movedCurrent = false;
    let installed = false;
    try {
      await rename(paths.data, rollback);
      movedCurrent = true;
      await rename(staging, paths.data);
      installed = true;
    } catch (swapError) {
      if (installed) {
        await rm(paths.data, { recursive: true, force: true });
        installed = false;
      }
      if (movedCurrent && !(await pathExists(paths.data))) {
        await rename(rollback, paths.data).catch(() => undefined);
      }
      throw swapError;
    }
    try {
      report?.("Starting the server");
      await docker.up(id, paths);
      const deadline = Date.now() + 180_000;
      let healthy = false;
      while (Date.now() < deadline) {
        const current = await docker.status(id, paths);
        if (current.state === "running" && current.health !== "starting") {
          healthy = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
      if (!healthy) throw new Error("Restored server did not become healthy");
      await rm(rollback, { recursive: true, force: true });
    } catch (error) {
      await docker.down(id, paths).catch(() => undefined);
      await rm(paths.data, { recursive: true, force: true });
      await rename(rollback, paths.data);
      await docker.up(id, paths).catch(() => undefined);
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
