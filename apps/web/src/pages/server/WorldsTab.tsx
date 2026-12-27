import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
} from "react";
import {
  ArchiveRestore,
  Download,
  Globe2,
  LoaderCircle,
  Upload,
} from "lucide-react";
import type {
  Operation,
  ServerSummary,
  WorldExportStatus,
  WorldInfo,
} from "@mineserver/shared";
import { useServerActivity } from "../../activity";
import { api, formatBytes, isDemo, upload } from "../../api";
import { ConfirmationDialog, ErrorBanner } from "../../components/Layout";

export function WorldsTab({
  server,
  refreshServer,
}: {
  server: ServerSummary;
  refreshServer(): Promise<void>;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [world, setWorld] = useState<WorldInfo | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [exportSubmitting, setExportSubmitting] = useState(false);
  const [prepared, setPrepared] = useState<WorldExportStatus | null>(null);
  const [exportError, setExportError] = useState("");
  const exportPath = `/api/servers/${server.id}/world/export`;
  const { activity } = useServerActivity(server.id);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      setWorld(await api<WorldInfo>(`/api/servers/${server.id}/world`));
      setError("");
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Unable to load world",
      );
    }
  }, [server.id]);

  useEffect(() => {
    void load();
  }, [load, server.state]);

  useEffect(() => {
    if (isDemo() || exportSubmitting) return;
    const controller = new AbortController();
    let timer: number | undefined;

    async function loadExport() {
      try {
        const status = await api<WorldExportStatus>(`${exportPath}/status`, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setPrepared(status);
        if (status?.state === "preparing") {
          timer = window.setTimeout(loadExport, 1500);
        } else if (status?.state === "ready") {
          const untilExpiry = new Date(status.expiresAt).getTime() - Date.now();
          timer = window.setTimeout(loadExport, Math.max(1500, untilExpiry));
        }
      } catch {
        if (!controller.signal.aborted) {
          timer = window.setTimeout(loadExport, 3000);
        }
      }
    }

    void loadExport();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [exportPath, exportSubmitting]);

  useEffect(() => {
    if (
      !operation ||
      operation.status === "succeeded" ||
      operation.status === "failed"
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void api<Operation[]>(`/api/servers/${server.id}/operations`)
        .then((items) => {
          const next = items.find((item) => item.id === operation.id);
          if (next) setOperation(next);
        })
        .catch(() => undefined);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [operation, server.id]);

  useEffect(() => {
    if (operation?.status === "succeeded") {
      setMessage(operation.message ?? "World imported.");
      clearFile();
      setOperation(null);
      void load();
      void refreshServer();
    } else if (operation?.status === "failed") {
      setError(operation.message ?? "World import failed");
      setOperation(null);
    }
  }, [operation, load, refreshServer]);

  function clearFile() {
    setFile(null);
    // Otherwise re-choosing the same ZIP would not fire onChange.
    if (inputRef.current) inputRef.current.value = "";
  }

  function choose(candidate: File | null) {
    setError("");
    setMessage("");
    if (!candidate) return;
    if (!candidate.name.toLowerCase().endsWith(".zip")) {
      clearFile();
      setError("Choose a ZIP world archive.");
      return;
    }
    setFile(candidate);
  }

  function drop(event: DragEvent<HTMLButtonElement>) {
    event.preventDefault();
    setDragging(false);
    choose(event.dataTransfer.files.item(0));
  }

  async function prepareExport() {
    setExportError("");
    if (isDemo()) {
      setExportError("Exporting a world is not available in the demo.");
      return;
    }
    setExportSubmitting(true);
    try {
      setPrepared(await api<WorldExportStatus>(exportPath, { method: "POST" }));
    } catch (caught) {
      setExportError(
        caught instanceof Error
          ? caught.message
          : "Unable to prepare the world ZIP",
      );
    } finally {
      setExportSubmitting(false);
    }
  }

  async function importSelected() {
    if (!file || !world) return;
    setConfirming(false);
    setError("");
    setMessage("");
    const body = new FormData();
    body.append("world", file);
    body.append("acknowledgeLevelName", world.levelName);
    body.append("overwrite", "true");
    setUploadPercent(0);
    try {
      setOperation(
        await upload<Operation>(
          `/api/servers/${server.id}/world/import`,
          body,
          setUploadPercent,
        ),
      );
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : "Unable to import world",
      );
    } finally {
      setUploadPercent(null);
    }
  }

  const exporting = exportSubmitting || prepared?.state === "preparing";
  const uploading = uploadPercent !== null;
  const busy =
    exporting || uploading || operation !== null || activity !== null;
  const stopped = server.state === "stopped" && world?.canImport === true;

  return (
    <div className="tab-stack">
      {error && <ErrorBanner message={error} />}
      {message && (
        <p className="notice-banner" role="status">
          {message}
        </p>
      )}

      <section className="panel world-summary">
        <span className="world-icon">
          <Globe2 size={24} />
        </span>
        <div>
          <h2>Active world</h2>
          <strong>
            <code>{world?.levelName ?? "Loading…"}</code>
          </strong>
          <p>
            {world?.exists
              ? `${world.size === null ? "Unknown size" : formatBytes(world.size)}${world.modifiedAt ? ` · last changed ${new Date(world.modifiedAt).toLocaleString()}` : ""}`
              : "This world has not been created on disk yet."}
          </p>
        </div>
        <button
          className="button ghost"
          disabled={
            busy ||
            !world?.exists ||
            !["running", "stopped"].includes(server.state)
          }
          onClick={() => void prepareExport()}
        >
          {exporting ? (
            <LoaderCircle className="spin" size={17} />
          ) : (
            <Download size={17} />
          )}
          {prepared?.state === "ready" ? "Prepare new ZIP" : "Prepare export"}
        </button>
      </section>

      {exportError && <ErrorBanner message={exportError} />}
      {!exporting && !exportError && prepared?.state === "failed" && (
        <ErrorBanner message={prepared.message} />
      )}
      {exporting && (
        <div className="panel world-export-status" role="status">
          <div>
            <strong>Preparing world export…</strong>
            <small>The download will appear here when the ZIP is ready.</small>
          </div>
        </div>
      )}
      {!exporting && prepared?.state === "ready" && (
        <div className="panel world-export-status">
          <div role="status">
            <strong>World ZIP is ready</strong>
            <small>
              {prepared.filename} · {formatBytes(prepared.size)}
            </small>
            <small>
              Available until{" "}
              {new Date(prepared.expiresAt).toLocaleTimeString([], {
                hour: "numeric",
                minute: "2-digit",
              })}
            </small>
          </div>
          <a
            className="button primary"
            href={`${exportPath}/${prepared.id}`}
            download={prepared.filename}
          >
            <Download size={17} /> Download ZIP
          </a>
        </div>
      )}

      <section className="panel world-import-panel">
        <div>
          <h2>Replace active world</h2>
          <p>
            Import a world ZIP, or a server backup ZIP from the Backups tab to
            use just its world. This replaces only{" "}
            <code>{world?.levelName ?? "the active world"}</code>, not other
            server data.
          </p>
        </div>
        {!stopped && (
          <p className="notice-banner">
            Stop the server before importing. It will remain stopped after the
            world is replaced.
          </p>
        )}
        <input
          ref={inputRef}
          className="sr-only"
          type="file"
          accept=".zip,application/zip"
          onChange={(event) => choose(event.target.files?.item(0) ?? null)}
        />
        <button
          type="button"
          className={`world-drop-zone${dragging ? " dragging" : ""}`}
          disabled={busy || !stopped}
          onClick={() => inputRef.current?.click()}
          onDragEnter={(event) => {
            event.preventDefault();
            if (!busy && stopped) setDragging(true);
          }}
          onDragOver={(event) => event.preventDefault()}
          onDragLeave={() => setDragging(false)}
          onDrop={drop}
        >
          <Upload size={25} />
          <strong>
            {file ? file.name : "Choose or drop a world or backup ZIP"}
          </strong>
          <span>
            {file
              ? formatBytes(file.size)
              : "The archive is checked before any world is replaced."}
          </span>
        </button>
        {uploading && (
          <div className="upload-progress">
            <progress
              max={100}
              value={uploadPercent}
              aria-label="Upload progress"
            />
            <small>Keep this page open until the upload finishes.</small>
          </div>
        )}
        <div className="world-import-actions">
          {file && (
            <button
              className="button ghost"
              disabled={busy}
              onClick={clearFile}
            >
              Clear
            </button>
          )}
          <button
            className="button danger"
            disabled={!file || !stopped || busy}
            onClick={() => setConfirming(true)}
          >
            {uploading || operation ? (
              <LoaderCircle className="spin" size={17} />
            ) : (
              <ArchiveRestore size={17} />
            )}
            {uploading
              ? `Uploading… ${uploadPercent}%`
              : operation
                ? "Importing…"
                : "Replace active world"}
          </button>
        </div>
      </section>

      <ConfirmationDialog
        open={confirming}
        title={`Replace ${world?.levelName ?? "active world"}?`}
        body={`This permanently replaces the current ${world?.levelName ?? "active"} world with ${file?.name ?? "the selected ZIP"}. Full-server backups are separate and are not created by this import. The server will remain stopped.`}
        confirmLabel="Replace world"
        onCancel={() => setConfirming(false)}
        onConfirm={() => void importSelected()}
      />
    </div>
  );
}
