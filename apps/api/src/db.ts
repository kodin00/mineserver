import { DatabaseSync } from "node:sqlite";
import type {
  MarketplaceProjectType,
  Operation,
  ServerConfig,
} from "@mineserver/shared";

export interface ServerRow {
  id: string;
  slug: string;
  config_json: string;
  applied_config_json: string;
  revision: number;
  applied_revision: number;
  created_at: string;
  updated_at: string;
}

export interface PanelSettingsRow {
  modrinth_enabled: number;
  modrinth_contact: string;
  modrinth_token: string | null;
  modrinth_token_updated_at: string | null;
}

export interface AddonSourceRow {
  server_id: string;
  filename: string;
  provider: string;
  target: "addons" | "datapacks";
  project_type: MarketplaceProjectType;
  level_name: string | null;
  project_id: string;
  project_title: string;
  version_id: string;
  version_number: string;
  sha512: string;
  installed_at: string;
}

function isUniquePortViolation(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return error.code === "SQLITE_CONSTRAINT_UNIQUE";
}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
    );
    this.migrate();
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS administrator (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        csrf_token TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS servers (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        config_json TEXT NOT NULL,
        applied_config_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 1,
        applied_revision INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY,
        server_id TEXT REFERENCES servers(id) ON DELETE SET NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS addon_share_tokens (
        token_hash TEXT PRIMARY KEY,
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_operations_server_created
        ON operations(server_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS addon_sources (
        server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
        filename TEXT NOT NULL,
        provider TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT 'addons'
          CHECK(target IN ('addons','datapacks')),
        project_type TEXT NOT NULL DEFAULT 'mod',
        level_name TEXT,
        project_id TEXT NOT NULL,
        project_title TEXT NOT NULL,
        version_id TEXT NOT NULL,
        version_number TEXT NOT NULL,
        sha512 TEXT NOT NULL,
        installed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS panel_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        modrinth_enabled INTEGER NOT NULL,
        modrinth_contact TEXT NOT NULL DEFAULT '',
        modrinth_token TEXT,
        modrinth_token_updated_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS backup_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        directory TEXT NOT NULL DEFAULT '',
        previous_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE INDEX IF NOT EXISTS idx_addon_share_tokens_expires
        ON addon_share_tokens(expires_at);
    `);

    const version = (
      this.db.prepare("PRAGMA user_version").get() as { user_version: number }
    ).user_version;
    if (version < 5) {
      const columns = new Set(
        (
          this.db.prepare("PRAGMA table_info(addon_sources)").all() as Array<{
            name: string;
          }>
        ).map((column) => column.name),
      );
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (!columns.has("target")) {
          this.db.exec(
            "ALTER TABLE addon_sources ADD COLUMN target TEXT NOT NULL DEFAULT 'addons' CHECK(target IN ('addons','datapacks'))",
          );
        }
        if (!columns.has("project_type")) {
          this.db.exec(
            "ALTER TABLE addon_sources ADD COLUMN project_type TEXT NOT NULL DEFAULT 'mod'",
          );
        }
        if (!columns.has("level_name")) {
          this.db.exec("ALTER TABLE addon_sources ADD COLUMN level_name TEXT");
        }
        this.db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_addon_sources_project
            ON addon_sources(server_id,provider,target,project_id,COALESCE(level_name,''));
          PRAGMA user_version=5;
          COMMIT;
        `);
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    if (version < 6) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        // Port uniqueness is enforced by the database so concurrent
        // create/update requests can never both win the check-then-insert.
        // Existing duplicates must be resolved by hand first; the index
        // creation fails loudly instead of silently picking a winner.
        this.db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_servers_port
            ON servers(CAST(json_extract(config_json, '$.port') AS INTEGER));
          PRAGMA user_version=6;
          COMMIT;
        `);
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    if (version < 7) {
      const columns = new Set(
        (
          this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{
            name: string;
          }>
        ).map((c) => c.name),
      );
      if (!columns.has("role"))
        this.db.exec(
          "ALTER TABLE sessions ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'",
        );
      this.db
        .exec(`CREATE TABLE IF NOT EXISTS player_access (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0, password_hash TEXT);
        CREATE TABLE IF NOT EXISTS mod_requests (id TEXT PRIMARY KEY, server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE, items_json TEXT NOT NULL, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        PRAGMA user_version=7;`);
    }
    if (version < 8) {
      // addon_sources used PRIMARY KEY(server_id, filename), so the same
      // datapack filename could not be installed into two worlds. SQLite cannot
      // alter a primary key, so rebuild the table without it and enforce
      // uniqueness through an expression index that normalises a NULL
      // level_name to '' (NULLs are otherwise distinct in unique keys).
      const hasPrimaryKey = (
        this.db.prepare("PRAGMA table_info(addon_sources)").all() as Array<{
          pk: number;
        }>
      ).some((column) => column.pk > 0);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        if (hasPrimaryKey) {
          this.db.exec(`
            DROP TABLE IF EXISTS addon_sources_v8;
            CREATE TABLE addon_sources_v8 (
              server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
              filename TEXT NOT NULL,
              provider TEXT NOT NULL,
              target TEXT NOT NULL DEFAULT 'addons'
                CHECK(target IN ('addons','datapacks')),
              project_type TEXT NOT NULL DEFAULT 'mod',
              level_name TEXT,
              project_id TEXT NOT NULL,
              project_title TEXT NOT NULL,
              version_id TEXT NOT NULL,
              version_number TEXT NOT NULL,
              sha512 TEXT NOT NULL,
              installed_at TEXT NOT NULL
            );
            INSERT INTO addon_sources_v8(
              server_id,filename,provider,target,project_type,level_name,
              project_id,project_title,version_id,version_number,sha512,installed_at
            ) SELECT
              server_id,filename,provider,target,project_type,level_name,
              project_id,project_title,version_id,version_number,sha512,installed_at
            FROM addon_sources;
            DROP TABLE addon_sources;
            ALTER TABLE addon_sources_v8 RENAME TO addon_sources;
            CREATE UNIQUE INDEX IF NOT EXISTS idx_addon_sources_project
              ON addon_sources(server_id,provider,target,project_id,COALESCE(level_name,''));
          `);
        }
        this.db.exec(`
          CREATE UNIQUE INDEX IF NOT EXISTS idx_addon_sources_file
            ON addon_sources(server_id,filename,COALESCE(level_name,''));
          PRAGMA user_version=8;
          COMMIT;
        `);
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    this.db
      .prepare(
        "UPDATE mod_requests SET status='failed', error='Installation interrupted; some projects may already have been installed', updated_at=? WHERE status='installing'",
      )
      .run(new Date().toISOString());
  }

  getPlayerAccess(): { enabled: number; password_hash: string | null } {
    return (
      (this.db
        .prepare("SELECT enabled,password_hash FROM player_access WHERE id=1")
        .get() as
        { enabled: number; password_hash: string | null } | undefined) ?? {
        enabled: 0,
        password_hash: null,
      }
    );
  }

  setPlayerAccess(enabled: boolean, passwordHash: string | null) {
    this.db
      .prepare(
        "INSERT INTO player_access(id,enabled,password_hash) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,password_hash=excluded.password_hash",
      )
      .run(enabled ? 1 : 0, passwordHash);
    this.db.prepare("DELETE FROM sessions WHERE role='player'").run();
  }

  listModRequests(serverId: string) {
    return (
      this.db
        .prepare(
          "SELECT * FROM mod_requests WHERE server_id=? ORDER BY created_at DESC",
        )
        .all(serverId) as any[]
    ).map((row) => this.modRequest(row));
  }
  countModRequests(serverId: string, status: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM mod_requests WHERE server_id=? AND status=?",
      )
      .get(serverId, status) as { n: number };
    return Number(row.n);
  }
  getModRequest(serverId: string, id: string) {
    const row = this.db
      .prepare("SELECT * FROM mod_requests WHERE server_id=? AND id=?")
      .get(serverId, id);
    return row ? this.modRequest(row as any) : undefined;
  }
  private modRequest(row: any) {
    return {
      id: row.id,
      serverId: row.server_id,
      items: JSON.parse(row.items_json),
      status: row.status,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  createModRequest(serverId: string, items: unknown) {
    const id = crypto.randomUUID(),
      now = new Date().toISOString();
    this.db
      .prepare("INSERT INTO mod_requests VALUES(?,?,?,'pending',NULL,?,?)")
      .run(id, serverId, JSON.stringify(items), now, now);
    return this.getModRequest(serverId, id)!;
  }
  transitionModRequest(
    serverId: string,
    id: string,
    from: string,
    to: string,
    error: string | null = null,
  ) {
    return (
      this.db
        .prepare(
          "UPDATE mod_requests SET status=?, error=?, updated_at=? WHERE server_id=? AND id=? AND status=?",
        )
        .run(to, error, new Date().toISOString(), serverId, id, from)
        .changes === 1
    );
  }

  getAdmin(): { password_hash: string } | undefined {
    return this.db
      .prepare("SELECT password_hash FROM administrator WHERE id=1")
      .get() as { password_hash: string } | undefined;
  }

  createAdmin(passwordHash: string) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT OR IGNORE INTO administrator(id,password_hash,created_at,updated_at) VALUES(1,?,?,?)",
      )
      .run(passwordHash, now, now);
  }

  updatePassword(passwordHash: string) {
    this.db
      .prepare(
        "UPDATE administrator SET password_hash=?, updated_at=? WHERE id=1",
      )
      .run(passwordHash, new Date().toISOString());
    this.db.exec("DELETE FROM sessions");
  }

  createSession(
    tokenHash: string,
    csrfToken: string,
    expiresAt: string,
    role: "admin" | "player" = "admin",
  ) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO sessions(token_hash,csrf_token,expires_at,created_at,role) VALUES(?,?,?,?,?)",
      )
      .run(tokenHash, csrfToken, expiresAt, now, role);
  }

  getSession(
    tokenHash: string,
  ):
    | { csrf_token: string; expires_at: string; role: "admin" | "player" }
    | undefined {
    return this.db
      .prepare(
        "SELECT csrf_token,expires_at,role FROM sessions WHERE token_hash=?",
      )
      .get(tokenHash) as
      | { csrf_token: string; expires_at: string; role: "admin" | "player" }
      | undefined;
  }

  deleteSession(tokenHash: string) {
    this.db.prepare("DELETE FROM sessions WHERE token_hash=?").run(tokenHash);
  }

  pruneSessions() {
    this.db
      .prepare("DELETE FROM sessions WHERE expires_at < ?")
      .run(new Date().toISOString());
  }

  createAddonShare(tokenHash: string, serverId: string, expiresAt: string) {
    this.db
      .prepare(
        `INSERT INTO addon_share_tokens(token_hash,server_id,expires_at,created_at)
         VALUES(?,?,?,?)`,
      )
      .run(tokenHash, serverId, expiresAt, new Date().toISOString());
  }

  claimAddonShare(tokenHash: string): { server_id: string } | undefined {
    const now = new Date().toISOString();
    return this.db
      .prepare(
        `DELETE FROM addon_share_tokens
         WHERE token_hash=? AND expires_at>?
         RETURNING server_id`,
      )
      .get(tokenHash, now) as { server_id: string } | undefined;
  }

  /**
   * Settings are seeded once from the environment so an existing deployment
   * keeps its behaviour, and the stored row is authoritative afterwards.
   */
  getPanelSettings(seedEnabled: boolean): PanelSettingsRow {
    const existing = this.db
      .prepare(
        `SELECT modrinth_enabled,modrinth_contact,modrinth_token,
                modrinth_token_updated_at
           FROM panel_settings WHERE id=1`,
      )
      .get() as unknown as PanelSettingsRow | undefined;
    if (existing) return existing;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO panel_settings(
           id,modrinth_enabled,modrinth_contact,modrinth_token,
           modrinth_token_updated_at,updated_at
         ) VALUES(1,?,'',NULL,NULL,?)`,
      )
      .run(seedEnabled ? 1 : 0, now);
    return {
      modrinth_enabled: seedEnabled ? 1 : 0,
      modrinth_contact: "",
      modrinth_token: null,
      modrinth_token_updated_at: null,
    };
  }

  /** `previous` keeps folders used before, so their backups stay listed. */
  getBackupSettings(): { directory: string; previous: string[] } {
    const row = this.db
      .prepare("SELECT directory,previous_json FROM backup_settings WHERE id=1")
      .get() as { directory: string; previous_json: string } | undefined;
    return {
      directory: row?.directory ?? "",
      previous: row ? (JSON.parse(row.previous_json) as string[]) : [],
    };
  }

  private saveBackupSettings(directory: string, previous: string[]) {
    this.db
      .prepare(
        `INSERT INTO backup_settings(id,directory,previous_json) VALUES(1,?,?)
         ON CONFLICT(id) DO UPDATE SET
           directory=excluded.directory, previous_json=excluded.previous_json`,
      )
      .run(directory, JSON.stringify(previous));
  }

  setBackupDirectory(directory: string) {
    const current = this.getBackupSettings();
    this.saveBackupSettings(directory, current.previous);
    if (current.directory !== directory)
      this.rememberBackupDirectory(current.directory);
  }

  rememberBackupDirectory(directory: string) {
    if (!directory) return;
    const { directory: current, previous } = this.getBackupSettings();
    this.saveBackupSettings(
      current,
      [directory, ...previous.filter((item) => item !== directory)].slice(
        0,
        20,
      ),
    );
  }

  updatePanelSettings(update: {
    enabled: boolean;
    contact: string;
    // undefined leaves the stored token untouched; null clears it.
    token?: string | null;
  }) {
    const now = new Date().toISOString();
    this.getPanelSettings(update.enabled);
    if (update.token === undefined) {
      this.db
        .prepare(
          `UPDATE panel_settings
              SET modrinth_enabled=?, modrinth_contact=?, updated_at=?
            WHERE id=1`,
        )
        .run(update.enabled ? 1 : 0, update.contact, now);
      return;
    }
    const token =
      update.token === null || update.token === "" ? null : update.token;
    this.db
      .prepare(
        `UPDATE panel_settings
            SET modrinth_enabled=?, modrinth_contact=?, modrinth_token=?,
                modrinth_token_updated_at=?, updated_at=?
          WHERE id=1`,
      )
      .run(
        update.enabled ? 1 : 0,
        update.contact,
        token,
        token ? now : null,
        now,
      );
  }

  recordAddonSource(entry: AddonSourceRow) {
    const transaction = this.db.prepare(
      `INSERT INTO addon_sources(
         server_id,filename,provider,target,project_type,level_name,
         project_id,project_title,version_id,version_number,sha512,installed_at
       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(server_id,provider,target,project_id,COALESCE(level_name,''))
       DO UPDATE SET
         filename=excluded.filename,
         project_type=excluded.project_type,
         project_title=excluded.project_title,
         version_id=excluded.version_id,
         version_number=excluded.version_number,
         sha512=excluded.sha512,
         installed_at=excluded.installed_at`,
    );
    transaction.run(
      entry.server_id,
      entry.filename,
      entry.provider,
      entry.target,
      entry.project_type,
      entry.level_name,
      entry.project_id,
      entry.project_title,
      entry.version_id,
      entry.version_number,
      entry.sha512,
      entry.installed_at,
    );
  }

  updateAddonSource(previous: AddonSourceRow, next: AddonSourceRow) {
    const transaction = this.db.prepare(
      `UPDATE addon_sources
          SET filename=?, project_type=?, project_title=?, version_id=?,
              version_number=?, sha512=?, installed_at=?
        WHERE server_id=? AND filename=? AND provider=? AND target=?
          AND project_id=? AND COALESCE(level_name,'')=COALESCE(?,'')`,
    );
    const result = transaction.run(
      next.filename,
      next.project_type,
      next.project_title,
      next.version_id,
      next.version_number,
      next.sha512,
      next.installed_at,
      previous.server_id,
      previous.filename,
      previous.provider,
      previous.target,
      previous.project_id,
      previous.level_name,
    );
    if (result.changes !== 1) {
      throw Object.assign(
        new Error("The installed project changed during the update"),
        { statusCode: 409 },
      );
    }
  }

  listAddonSources(serverId: string): AddonSourceRow[] {
    return this.db
      .prepare(
        `SELECT server_id,filename,provider,target,project_type,level_name,
                project_id,project_title,version_id,version_number,sha512,
                installed_at
           FROM addon_sources WHERE server_id=? ORDER BY filename`,
      )
      .all(serverId) as unknown as AddonSourceRow[];
  }

  getAddonSource(
    serverId: string,
    provider: string,
    target: "addons" | "datapacks",
    projectId: string,
    levelName: string | null,
  ): AddonSourceRow | undefined {
    return this.db
      .prepare(
        `SELECT server_id,filename,provider,target,project_type,level_name,
                project_id,project_title,version_id,version_number,sha512,
                installed_at
           FROM addon_sources
          WHERE server_id=? AND provider=? AND target=? AND project_id=?
            AND COALESCE(level_name,'')=COALESCE(?,'')`,
      )
      .get(serverId, provider, target, projectId, levelName) as
      AddonSourceRow | undefined;
  }

  deleteAddonSource(
    serverId: string,
    filename: string,
    levelName: string | null,
  ) {
    this.db
      .prepare(
        `DELETE FROM addon_sources
          WHERE server_id=? AND filename=?
            AND COALESCE(level_name,'')=COALESCE(?,'')`,
      )
      .run(serverId, filename, levelName);
  }

  deleteAddonSourceProject(
    serverId: string,
    provider: string,
    target: "addons" | "datapacks",
    projectId: string,
    levelName: string | null,
  ) {
    this.db
      .prepare(
        `DELETE FROM addon_sources
          WHERE server_id=? AND provider=? AND target=? AND project_id=?
            AND COALESCE(level_name,'')=COALESCE(?,'')`,
      )
      .run(serverId, provider, target, projectId, levelName);
  }

  pruneAddonShares() {
    this.db
      .prepare("DELETE FROM addon_share_tokens WHERE expires_at<=?")
      .run(new Date().toISOString());
  }

  /** Keeps only the newest `keep` operations per server (and global ones). */
  pruneOperations(keep = 500) {
    this.db
      .prepare(
        `DELETE FROM operations WHERE id IN (
           SELECT id FROM (
             SELECT id,
                    ROW_NUMBER() OVER (
                      PARTITION BY COALESCE(server_id, '')
                      ORDER BY created_at DESC, id DESC
                    ) AS rank
             FROM operations
           ) WHERE rank > ?
         )`,
      )
      .run(keep);
  }

  listServers(): ServerRow[] {
    return this.db
      .prepare("SELECT * FROM servers ORDER BY created_at DESC")
      .all() as unknown as ServerRow[];
  }

  getServer(id: string): ServerRow | undefined {
    return this.db
      .prepare("SELECT * FROM servers WHERE id=?")
      .get(id) as unknown as ServerRow | undefined;
  }

  getServerByPort(port: number, excludeId?: string): ServerRow | undefined {
    const rows = this.listServers();
    return rows.find((row) => {
      if (row.id === excludeId) return false;
      return (JSON.parse(row.config_json) as ServerConfig).port === port;
    });
  }

  insertServer(id: string, slug: string, config: ServerConfig) {
    const now = new Date().toISOString();
    const serialized = JSON.stringify(config);
    try {
      this.db
        .prepare(
          `INSERT INTO servers
            (id,slug,config_json,applied_config_json,revision,applied_revision,created_at,updated_at)
           VALUES(?,?,?,?,1,0,?,?)`,
        )
        .run(id, slug, serialized, serialized, now, now);
    } catch (error: unknown) {
      if (isUniquePortViolation(error)) {
        throw Object.assign(
          new Error(`Port ${config.port} is already assigned`),
          { statusCode: 409 },
        );
      }
      throw error;
    }
  }

  updateServer(id: string, config: ServerConfig) {
    try {
      this.db
        .prepare(
          "UPDATE servers SET config_json=?, revision=revision+1, updated_at=? WHERE id=?",
        )
        .run(JSON.stringify(config), new Date().toISOString(), id);
    } catch (error: unknown) {
      if (isUniquePortViolation(error)) {
        throw Object.assign(
          new Error(`Port ${config.port} is already assigned`),
          { statusCode: 409 },
        );
      }
      throw error;
    }
  }

  /** Saves settings the container does not use, so nothing awaits apply. */
  updatePanelOnlySettings(
    id: string,
    settings: Pick<ServerConfig, "publicAddress" | "autoStart">,
  ) {
    const patch = JSON.stringify({
      publicAddress: settings.publicAddress,
      autoStart: settings.autoStart,
    });
    this.db
      .prepare(
        `UPDATE servers SET
      config_json=json_patch(config_json, ?),
      applied_config_json=json_patch(applied_config_json, ?),
      updated_at=? WHERE id=?`,
      )
      .run(patch, patch, new Date().toISOString(), id);
  }

  touchServerRevision(id: string) {
    this.db
      .prepare(
        "UPDATE servers SET revision=revision+1, updated_at=? WHERE id=?",
      )
      .run(new Date().toISOString(), id);
  }

  markApplied(id: string) {
    this.db
      .prepare(
        `UPDATE servers SET applied_config_json=config_json, applied_revision=revision,
         updated_at=? WHERE id=?`,
      )
      .run(new Date().toISOString(), id);
  }

  deleteServer(id: string) {
    this.db.prepare("DELETE FROM servers WHERE id=?").run(id);
  }

  insertOperation(operation: Operation) {
    this.db
      .prepare(
        `INSERT INTO operations(id,server_id,kind,status,message,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?)`,
      )
      .run(
        operation.id,
        operation.serverId,
        operation.kind,
        operation.status,
        operation.message,
        operation.createdAt,
        operation.updatedAt,
      );
  }

  updateOperation(
    id: string,
    status: Operation["status"],
    message: string | null,
  ) {
    this.db
      .prepare(
        "UPDATE operations SET status=?,message=?,updated_at=? WHERE id=?",
      )
      .run(status, message, new Date().toISOString(), id);
  }

  listOperations(serverId?: string): Operation[] {
    const rows = (
      serverId
        ? this.db
            .prepare(
              "SELECT * FROM operations WHERE server_id=? ORDER BY created_at DESC LIMIT 100",
            )
            .all(serverId)
        : this.db
            .prepare(
              "SELECT * FROM operations ORDER BY created_at DESC LIMIT 100",
            )
            .all()
    ) as any[];
    return rows.map((row) => ({
      id: row.id,
      serverId: row.server_id,
      kind: row.kind,
      status: row.status,
      message: row.message,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }
}
