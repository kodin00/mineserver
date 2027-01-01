import {
  BackupDetailsSchema,
  ServerConfigSchema,
  backupDetailsFolder,
  difficulties,
  gameModes,
  serverTypes,
  type BackupDetails,
  type ServerConfig,
  type ServerType,
} from "@mineserver/shared";

/**
 * Reads what a backup ZIP says about its server without uploading it. Only the
 * file list and a few small files are read, so size does not matter.
 */
export interface BackupInfo {
  kind: "backup" | "world";
  type: ServerType | null;
  version: string | null;
  /** Panel settings saved in a backup, or the few a world itself has. */
  settings: Partial<ServerConfig> | null;
  omittedEnvironment: string[];
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

const maxListBytes = 256 * 1024 * 1024;
const maxFileBytes = 16 * 1024 * 1024;

async function view(file: Blob, start: number, end: number) {
  return new DataView(await file.slice(start, end).arrayBuffer());
}

async function zipEntries(file: Blob): Promise<Map<string, ZipEntry>> {
  const tailStart = Math.max(0, file.size - 65_557);
  const tail = await view(file, tailStart, file.size);
  let end = tail.byteLength - 22;
  while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error("Not a ZIP archive");
  let size = tail.getUint32(end + 12, true);
  let offset = tail.getUint32(end + 16, true);
  // Archives over 4 GB or 65,535 files keep the real values in ZIP64 records.
  if (end >= 20 && tail.getUint32(end - 20, true) === 0x07064b50) {
    const at = Number(tail.getBigUint64(end - 12, true));
    const record = await view(file, at, at + 56);
    if (record.getUint32(0, true) !== 0x06064b50)
      throw new Error("Invalid ZIP64 archive");
    size = Number(record.getBigUint64(40, true));
    offset = Number(record.getBigUint64(48, true));
  }
  if (size > maxListBytes) throw new Error("ZIP file list is too large");

  const list = await view(file, offset, offset + size);
  const decoder = new TextDecoder();
  const entries = new Map<string, ZipEntry>();
  let at = 0;
  while (
    at + 46 <= list.byteLength &&
    list.getUint32(at, true) === 0x02014b50
  ) {
    const nameLength = list.getUint16(at + 28, true);
    const extraLength = list.getUint16(at + 30, true);
    const commentLength = list.getUint16(at + 32, true);
    const entry: ZipEntry = {
      name: decoder.decode(new Uint8Array(list.buffer, at + 46, nameLength)),
      method: list.getUint16(at + 10, true),
      compressedSize: list.getUint32(at + 20, true),
      size: list.getUint32(at + 24, true),
      offset: list.getUint32(at + 42, true),
    };
    let extra = at + 46 + nameLength;
    const extraEnd = extra + extraLength;
    while (extra + 4 <= extraEnd) {
      const length = list.getUint16(extra + 2, true);
      if (list.getUint16(extra, true) === 1) {
        // Only the fields that overflowed are present, in this order.
        let field = extra + 4;
        for (const key of ["size", "compressedSize", "offset"] as const) {
          if (entry[key] !== 0xffffffff) continue;
          entry[key] = Number(list.getBigUint64(field, true));
          field += 8;
        }
      }
      extra += 4 + length;
    }
    entries.set(entry.name, entry);
    at = extraEnd + commentLength;
  }
  return entries;
}

async function decompress(data: Blob, format: "deflate-raw" | "gzip") {
  const reader = data
    .stream()
    .pipeThrough(new DecompressionStream(format))
    .getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxFileBytes) {
      await reader.cancel();
      throw new Error("File is too large");
    }
    chunks.push(value as Uint8Array<ArrayBuffer>);
  }
  return new Blob(chunks);
}

async function readEntry(
  file: Blob,
  entry: ZipEntry | undefined,
): Promise<Blob | null> {
  if (!entry || entry.compressedSize > maxFileBytes) return null;
  const header = await view(file, entry.offset, entry.offset + 30);
  const start =
    entry.offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
  const data = file.slice(start, start + entry.compressedSize);
  if (entry.method === 0) return data;
  return entry.method === 8 ? decompress(data, "deflate-raw") : null;
}

export interface LevelInfo {
  version: string | null;
  name: string | null;
  gameMode: ServerConfig["gameMode"] | null;
  difficulty: ServerConfig["difficulty"] | null;
  /** Software that has opened the world, such as "vanilla" or "fabric". */
  brands: string[];
}

/** Reads the useful parts of Minecraft's binary level.dat format. */
export function readLevel(buffer: ArrayBuffer): LevelInfo {
  const data = new DataView(buffer);
  const decoder = new TextDecoder();
  const info: LevelInfo = {
    version: null,
    name: null,
    gameMode: null,
    difficulty: null,
    brands: [],
  };
  let at = 0;
  const text = () => {
    const length = data.getUint16(at);
    const value = decoder.decode(new Uint8Array(buffer, at + 2, length));
    at += 2 + length;
    return value;
  };
  const sizes: Record<number, number> = { 1: 1, 2: 2, 3: 4, 4: 8, 5: 4, 6: 8 };
  const arrays: Record<number, number> = { 7: 1, 11: 4, 12: 8 };
  function read(type: number, path: string) {
    if (sizes[type]) {
      if (type === 3 && path === "/Data/GameType")
        info.gameMode = gameModes[data.getInt32(at)] ?? null;
      if (type === 1 && path === "/Data/Difficulty")
        info.difficulty = difficulties[data.getInt8(at)] ?? null;
      at += sizes[type];
    } else if (arrays[type]) at += 4 + data.getInt32(at) * arrays[type];
    else if (type === 8) {
      const value = text();
      if (path === "/Data/Version/Name") info.version = value;
      if (path === "/Data/LevelName") info.name = value;
      if (path === "/Data/ServerBrands[]") info.brands.push(value);
    } else if (type === 9) {
      const itemType = data.getUint8(at);
      const count = data.getInt32(at + 1);
      at += 5;
      for (let index = 0; index < count; index += 1)
        read(itemType, `${path}[]`);
    } else if (type === 10) {
      for (;;) {
        const childType = data.getUint8(at);
        at += 1;
        if (childType === 0) return;
        const name = text();
        read(childType, `${path}/${name}`);
      }
    } else throw new Error("Invalid level.dat");
  }
  try {
    if (data.getUint8(at) !== 10) return info;
    at += 1;
    text();
    read(10, "");
  } catch {
    // Keep what was read before the unusual part.
  }
  return info;
}

/** Null when unknown or when several mod loaders have opened the world. */
export function typeFromBrands(brands: string[]): ServerType | null {
  const known = new Set(
    brands
      .map((brand) => brand.toUpperCase())
      .filter((brand) => serverTypes.includes(brand as ServerType)),
  ) as Set<ServerType>;
  // Worlds that gained mods later also keep their earlier vanilla brand.
  if (known.size > 1) known.delete("VANILLA");
  return known.size === 1 ? [...known][0]! : null;
}

/**
 * Path prefix of the world when the archive is one world folder, such as a
 * single-player save, instead of a server. Mirrors what the API accepts.
 */
export function loneWorldRoot(names: Iterable<string>): string | null {
  const files = [...names].filter(
    (name) =>
      !name.endsWith("/") &&
      !name.startsWith("__MACOSX/") &&
      !/(?:^|\/)(?:\.DS_Store|Thumbs\.db)$/.test(name),
  );
  const root = files
    .filter((name) => /(?:^|\/)level\.dat$/.test(name))
    .map((name) => name.slice(0, -"level.dat".length))
    .sort((a, b) => a.length - b.length)[0];
  if (root === undefined || files.includes(`${root}server.properties`))
    return null;
  return files.every((name) => name.startsWith(root)) ? root : null;
}

const typeMarkers: Array<[ServerType, RegExp]> = [
  [
    "NEOFORGE",
    /^(?:libraries\/net\/neoforged\/neoforge\/|\.neoforge-manifest\.json$)/,
  ],
  [
    "FORGE",
    /^(?:libraries\/net\/minecraftforge\/forge\/|\.forge-manifest\.json$)/,
  ],
  [
    "FABRIC",
    /^(?:\.fabric\/|\.fabric-manifest\.json$|fabric-server[^/]*\.(?:jar|properties)$)/,
  ],
  [
    "PAPER",
    /^(?:config\/paper-global\.yml$|paper(?:-global)?\.yml$|paper-[^/]*\.jar$|\.paper-manifest\.json$)/,
  ],
];

/** Null when nothing matches or leftovers of several types are present. */
export function detectServerType(names: Iterable<string>): ServerType | null {
  const found = new Set<ServerType>();
  let vanilla = false;
  for (const name of names) {
    for (const [type, marker] of typeMarkers)
      if (marker.test(name)) found.add(type);
    if (/^minecraft_server[^/]*\.jar$/.test(name)) vanilla = true;
  }
  if (found.size === 0) return vanilla ? "VANILLA" : null;
  return found.size === 1 ? [...found][0]! : null;
}

function savedSettings(details: BackupDetails): Partial<ServerConfig> | null {
  const parsed = ServerConfigSchema.safeParse(details.config);
  if (!parsed.success) return null;
  const { advancedEnv: _advancedEnv, ...settings } = parsed.data;
  return settings;
}

export async function readBackupInfo(file: Blob): Promise<BackupInfo> {
  const entries = await zipEntries(file);
  const textOf = async (name: string) =>
    (await readEntry(file, entries.get(name)).catch(() => null))?.text();

  let details: BackupDetails | null = null;
  try {
    const manifest = await textOf(`${backupDetailsFolder}/server.json`);
    if (manifest) details = BackupDetailsSchema.parse(JSON.parse(manifest));
  } catch {
    // Unreadable records: fall back to the server's own files.
  }
  const settings = details && savedSettings(details);

  const levelName =
    /^level-name=(.+)$/m
      .exec((await textOf("server.properties")) ?? "")?.[1]
      ?.trim() || "world";
  // Backups with panel records are never a lone world, whatever else they hold.
  const worldRoot = details ? null : loneWorldRoot(entries.keys());
  let level: LevelInfo | null = null;
  try {
    const packed = await readEntry(
      file,
      entries.get(`${worldRoot ?? `${levelName}/`}level.dat`),
    );
    if (packed)
      level = readLevel(await (await decompress(packed, "gzip")).arrayBuffer());
  } catch {
    // An unusual level.dat only means the version has to be chosen by hand.
  }
  if (worldRoot !== null) {
    const name = level?.name?.trim().slice(0, 64).trim();
    return {
      kind: "world",
      type: typeFromBrands(level?.brands ?? []),
      version: level?.version ?? null,
      settings: {
        ...(name ? { name } : {}),
        ...(level?.gameMode ? { gameMode: level.gameMode } : {}),
        ...(level?.difficulty ? { difficulty: level.difficulty } : {}),
      },
      omittedEnvironment: [],
    };
  }
  // "LATEST" may be newer today than when the backup was made; the version the
  // world was last saved with is exact.
  const savedVersion =
    settings?.version && !/^(?:latest|snapshot)$/i.test(settings.version)
      ? settings.version
      : null;
  return {
    kind: "backup",
    type: settings?.type ?? detectServerType(entries.keys()),
    version: savedVersion ?? level?.version ?? null,
    settings,
    omittedEnvironment: details?.omittedEnvironment ?? [],
  };
}
