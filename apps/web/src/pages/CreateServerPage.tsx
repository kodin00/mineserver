import { useRef, useState } from "react";
import { Archive, ArrowLeft } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import type { ServerConfig, ServerSummary } from "@mineserver/shared";
import { readBackupInfo, type BackupInfo } from "../backupArchive";
import { api, formatBytes, jsonBody, upload } from "../api";
import { Layout } from "../components/Layout";
import { ServerForm, defaultServerConfig } from "../components/ServerForm";

export function CreateServerPage() {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [backup, setBackup] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [fileError, setFileError] = useState("");
  const [suggested, setSuggested] = useState<Partial<ServerConfig> | null>(
    null,
  );
  const [backupNote, setBackupNote] = useState("");
  const [kind, setKind] = useState<BackupInfo["kind"]>("backup");
  const latestBackup = useRef<File | null>(null);

  async function usedPorts() {
    const servers = await api<ServerSummary[]>("/api/servers");
    return new Set(servers.map((server) => server.config.port));
  }

  async function fillFromBackup(file: File) {
    setBackupNote("Reading the file…");
    const [info, ports] = await Promise.all([
      readBackupInfo(file).catch(() => null),
      usedPorts().catch(() => new Set<number>()),
    ]);
    // Another file may have been chosen while this one was being read.
    if (latestBackup.current !== file) return;
    const world = info?.kind === "world";
    setKind(info?.kind ?? "backup");
    const next: Partial<ServerConfig> = {
      ...info?.settings,
      ...(info?.type ? { type: info.type } : {}),
      // Never fall back to "latest": it would upgrade the world for good.
      version: info?.version ?? "",
    };
    const notes: string[] = [];
    const missing = [
      ...(info?.type ? [] : ["server type"]),
      ...(info?.version ? [] : ["Minecraft version"]),
    ];
    if (info?.type || info?.version) {
      notes.push(
        `Detected ${[world && "world", info.type, info.version].filter(Boolean).join(" · ")}.`,
      );
    }
    if (missing.length) {
      notes.push(
        `Couldn't detect the ${missing.join(" or ")}. Choose what the ${world ? "world" : "old server"} used.`,
      );
    }
    if (world) {
      if (Object.keys(info.settings ?? {}).length) {
        notes.push("Its name, game mode, and difficulty are filled in below.");
      }
      if (info.type && info.type !== "VANILLA" && info.type !== "PAPER") {
        notes.push(
          "Add the same mods before the first start, or modded blocks and items are lost.",
        );
      }
      notes.push(
        "Keep Online authentication on so players keep their inventory.",
      );
    } else if (info?.settings) {
      notes.push("The old server's settings are filled in below.");
    }
    if (next.port !== undefined && ports.has(next.port)) {
      const taken = next.port;
      let free = taken;
      while (ports.has(free) && free < 65535) free += 1;
      next.port = free;
      next.publicAddress = "";
      notes.push(`Port ${taken} is in use, so ${free} is suggested.`);
    }
    if (info?.omittedEnvironment.length) {
      notes.push(
        `Image environment values are not saved in backups. Set these again under Advanced: ${info.omittedEnvironment.join(", ")}.`,
      );
    }
    setSuggested(next);
    setBackupNote(notes.join(" "));
  }

  function chooseBackup(files: FileList | null) {
    if (!files?.length) return;
    const file = files.item(0);
    if (
      files.length !== 1 ||
      !file ||
      !/\.(zip|tgz|tar\.gz)$/i.test(file.name)
    ) {
      setFileError(
        "Choose one world ZIP or server backup (ZIP, TGZ, or TAR.GZ).",
      );
      return;
    }
    setBackup(file);
    setKind("backup");
    setFileError("");
    latestBackup.current = file;
    void fillFromBackup(file);
  }

  async function create(value: ServerConfig, acceptEula: boolean) {
    const settings = { ...value, acceptEula };
    let server: ServerSummary;
    if (backup) {
      const form = new FormData();
      form.set("config", JSON.stringify(settings));
      form.set("backup", backup);
      setUploadPercent(0);
      // Checked here so a port conflict does not surface after a long upload.
      if ((await usedPorts()).has(value.port)) {
        throw new Error(`Port ${value.port} is already assigned`);
      }
      server = await upload<ServerSummary>(
        "/api/servers",
        form,
        setUploadPercent,
      );
    } else {
      server = await api<ServerSummary>("/api/servers", {
        method: "POST",
        ...jsonBody(settings),
      });
    }
    navigate(`/servers/${server.id}`);
  }
  return (
    <Layout
      title="Create a server"
      subtitle="A dedicated Compose project, world directory, and backup schedule."
      actions={
        <Link className="button ghost" to="/">
          <ArrowLeft size={17} /> Back
        </Link>
      }
    >
      <ServerForm
        initial={defaultServerConfig}
        suggested={suggested}
        submitLabel={backup ? `Create from ${kind}` : "Create server"}
        savingLabel={
          !backup
            ? "Creating server…"
            : uploadPercent < 100
              ? `Uploading ${kind}… ${uploadPercent}%`
              : `Unpacking ${kind}…`
        }
        beforeFields={(saving) => (
          <section className="form-section">
            <div className="section-heading">
              <h2>Start from a world or backup</h2>
              <p>
                Optional. For a single-player world, select it in Minecraft,
                choose Edit, then Make Backup, and use that ZIP. Archives from
                the Backups tab work too.
              </p>
            </div>
            <div className="backup-picker">
              <input
                ref={inputRef}
                type="file"
                accept=".zip,.tgz,.tar.gz"
                aria-label="World or server backup file"
                hidden
                disabled={saving}
                onChange={(event) => {
                  chooseBackup(event.currentTarget.files);
                  event.currentTarget.value = "";
                }}
              />
              <button
                type="button"
                className={`world-drop-zone${dragging ? " dragging" : ""}`}
                disabled={saving}
                onClick={() => inputRef.current?.click()}
                onDragOver={(event) => {
                  event.preventDefault();
                  if (!saving) setDragging(true);
                }}
                onDragLeave={(event) => {
                  if (
                    !event.currentTarget.contains(
                      event.relatedTarget as Node | null,
                    )
                  ) {
                    setDragging(false);
                  }
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragging(false);
                  if (!saving) chooseBackup(event.dataTransfer.files);
                }}
              >
                <Archive size={25} aria-hidden="true" />
                <strong>
                  {backup
                    ? backup.name
                    : "Drop a world or backup here, or browse files"}
                </strong>
                <span>
                  {backup
                    ? `${formatBytes(backup.size)} · Click to replace`
                    : "World ZIP, or backup ZIP, TGZ, or TAR.GZ"}
                </span>
              </button>
              {fileError && (
                <small className="field-error" role="alert">
                  {fileError}
                </small>
              )}
              {backup && saving && (
                <div className="upload-progress">
                  <progress
                    max={100}
                    value={uploadPercent}
                    aria-label="Upload progress"
                  />
                  <small>
                    Keep this page open until the server is created.
                  </small>
                </div>
              )}
              {backup && (
                <div className="backup-picker-details">
                  <small role="status">
                    {backupNote} The new server is created stopped.
                  </small>
                  <button
                    type="button"
                    className="button ghost"
                    disabled={saving}
                    onClick={() => {
                      setBackup(null);
                      setBackupNote("");
                      latestBackup.current = null;
                      setFileError("");
                    }}
                  >
                    Remove file
                  </button>
                </div>
              )}
            </div>
          </section>
        )}
        requireEula
        onSubmit={create}
      />
    </Layout>
  );
}
