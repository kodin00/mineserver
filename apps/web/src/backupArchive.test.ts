import { describe, expect, it } from "vitest";
import { ServerConfigSchema } from "@mineserver/shared";
import {
  detectServerType,
  loneWorldRoot,
  readBackupInfo,
  readLevel,
  typeFromBrands,
} from "./backupArchive";

const encoder = new TextEncoder();

function named(type: number, name: string): number[] {
  const bytes = [...encoder.encode(name)];
  return [type, bytes.length >> 8, bytes.length & 255, ...bytes];
}

/** level.dat with fields of several types placed before the version. */
function levelDat(
  version: string,
  brands: string[] = [],
): Uint8Array<ArrayBuffer> {
  const text = (value: string) => {
    const bytes = [...encoder.encode(value)];
    return [0, bytes.length, ...bytes];
  };
  return new Uint8Array([
    ...named(10, ""),
    ...named(10, "Data"),
    ...named(4, "Time"),
    ...[0, 0, 0, 0, 0, 0, 0, 1],
    ...named(11, "Position"),
    ...[0, 0, 0, 1, 0, 0, 0, 9],
    ...named(9, "Brands"),
    ...[8, 0, 0, 0, 1, 0, 2, 104, 105],
    ...named(10, "Version"),
    ...named(1, "Snapshot"),
    0,
    ...named(8, "Name"),
    ...text(version),
    0,
    ...named(8, "LevelName"),
    ...text("My World"),
    ...named(3, "GameType"),
    ...[0, 0, 0, 1],
    ...named(1, "Difficulty"),
    3,
    ...named(9, "ServerBrands"),
    ...[8, 0, 0, 0, brands.length, ...brands.flatMap(text)],
    ...[0, 0],
  ]);
}

async function pack(data: BlobPart, format: CompressionFormat) {
  return new Uint8Array(
    await new Response(
      new Blob([data]).stream().pipeThrough(new CompressionStream(format)),
    ).arrayBuffer(),
  );
}

async function zip(files: Record<string, BlobPart>): Promise<Blob> {
  const body: Uint8Array<ArrayBuffer>[] = [];
  const list: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;
  let listSize = 0;
  for (const [path, content] of Object.entries(files)) {
    const name = encoder.encode(path);
    const data = await pack(content, "deflate-raw");
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(26, name.length, true);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(10, 8, true);
    entry.setUint32(20, data.length, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    body.push(new Uint8Array(local.buffer), name, data);
    list.push(new Uint8Array(entry.buffer), name);
    offset += 30 + name.length + data.length;
    listSize += 46 + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint32(12, listSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...body, ...list, end.buffer]);
}

describe("backup details", () => {
  it("reads level.dat and keeps what it can from a damaged one", () => {
    const level = levelDat("1.21.4", ["vanilla", "fabric"]);
    expect(readLevel(level.buffer)).toEqual({
      version: "1.21.4",
      name: "My World",
      gameMode: "creative",
      difficulty: "hard",
      brands: ["vanilla", "fabric"],
    });
    expect(readLevel(level.slice(0, -45).buffer).version).toBe("1.21.4");
  });

  it("picks the server type a world was played with", () => {
    expect(typeFromBrands(["vanilla"])).toBe("VANILLA");
    expect(typeFromBrands(["vanilla", "fabric"])).toBe("FABRIC");
    expect(typeFromBrands(["Paper"])).toBe("PAPER");
    expect(typeFromBrands(["forge", "fabric"])).toBeNull();
    expect(typeFromBrands(["quilt"])).toBeNull();
    expect(typeFromBrands([])).toBeNull();
  });

  it("tells one world apart from a server", () => {
    expect(loneWorldRoot(["level.dat", "region/r.0.0.mca"])).toBe("");
    expect(
      loneWorldRoot(["My World/level.dat", "__MACOSX/x", ".DS_Store"]),
    ).toBe("My World/");
    expect(loneWorldRoot(["saves/A/level.dat", "saves/A/icon.png"])).toBe(
      "saves/A/",
    );
    expect(loneWorldRoot(["server.properties", "world/level.dat"])).toBeNull();
    expect(loneWorldRoot(["saves/A/level.dat", "saves/B/level.dat"])).toBe(
      null,
    );
    expect(
      loneWorldRoot(["world/level.dat", "world_nether/level.dat"]),
    ).toBeNull();
  });

  it("fills in a server from a single-player world", async () => {
    const world = await zip({
      "My World/level.dat": await pack(levelDat("1.21.4", ["fabric"]), "gzip"),
      "My World/region/r.0.0.mca": "chunks",
    });
    await expect(readBackupInfo(world)).resolves.toEqual({
      kind: "world",
      type: "FABRIC",
      version: "1.21.4",
      settings: { name: "My World", gameMode: "creative", difficulty: "hard" },
      omittedEnvironment: [],
    });
  });

  it("detects the server type and refuses to guess", () => {
    expect(detectServerType(["config/paper-global.yml"])).toBe("PAPER");
    expect(detectServerType([".fabric/server/x.jar"])).toBe("FABRIC");
    expect(
      detectServerType(["libraries/net/neoforged/neoforge/21.1/x.jar"]),
    ).toBe("NEOFORGE");
    expect(
      detectServerType(["libraries/net/minecraftforge/forge/1.20/x.jar"]),
    ).toBe("FORGE");
    expect(detectServerType(["minecraft_server.1.21.4.jar"])).toBe("VANILLA");
    expect(detectServerType(["paper.yml", ".fabric/x"])).toBeNull();
    expect(detectServerType(["world/level.dat"])).toBeNull();
  });

  it("reads an older backup from its server files", async () => {
    const backup = await zip({
      "server.properties": "motd=hi\r\nlevel-name=my world\r\n",
      "my world/level.dat": await pack(levelDat("1.20.1"), "gzip"),
      "paper-1.20.1-196.jar": "jar",
    });
    await expect(readBackupInfo(backup)).resolves.toEqual({
      kind: "backup",
      type: "PAPER",
      version: "1.20.1",
      settings: null,
      omittedEnvironment: [],
    });
  });

  it("uses saved settings, with the world's version instead of LATEST", async () => {
    const { advancedEnv: _env, ...config } = ServerConfigSchema.parse({
      name: "Survival",
      type: "FABRIC",
      maxMemory: "8G",
    });
    const backup = await zip({
      ".mineserver-backup/server.json": JSON.stringify({
        format: 1,
        config,
        omittedEnvironment: ["CF_API_KEY"],
      }),
      "world/level.dat": await pack(levelDat("1.21.4"), "gzip"),
    });
    const info = await readBackupInfo(backup);
    expect(info).toMatchObject({
      type: "FABRIC",
      version: "1.21.4",
      settings: { name: "Survival", maxMemory: "8G" },
      omittedEnvironment: ["CF_API_KEY"],
    });
    expect(info.settings).not.toHaveProperty("advancedEnv");
  });

  it("rejects files that are not ZIP archives", async () => {
    await expect(readBackupInfo(new Blob(["nope"]))).rejects.toThrow();
  });
});
