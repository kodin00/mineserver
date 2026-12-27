import { useCallback, useEffect, useState } from "react";
import {
  Archive,
  Download,
  LoaderCircle,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { Link } from "react-router-dom";
import type { BackupFile, ServerSummary } from "@mineserver/shared";
import { useServerActivity } from "../../activity";
import { api, formatBytes, isDemo } from "../../api";
import { ConfirmationDialog, ErrorBanner } from "../../components/Layout";

export function BackupsTab({
  server,
  refreshServer,
}: {
  server: ServerSummary;
  refreshServer(): Promise<void>;
}) {
  const { activity, refreshActivity } = useServerActivity(server.id);
  const backingUp =
    activity?.kind === "backup" || activity?.kind === "scheduled-backup";
  const [files, setFiles] = useState<BackupFile[]>([]);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  // Only a load failure is cleared by a later successful poll; errors from
  // user actions stay until the next action.
  const [loadError, setLoadError] = useState("");
  const [pending, setPending] = useState<{
    kind: "restore" | "delete";
    file: BackupFile;
  } | null>(null);
  const [location, setLocation] = useState("");
  const configuredDirectory = server.config.backups.directory;
  useEffect(() => {
    let cancelled = false;
    void api<{ directory: string }>(
      `/api/servers/${server.id}/backups/location`,
    )
      .then((result) => {
        if (!cancelled) setLocation(result.directory);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [server.id, configuredDirectory]);
  const load = useCallback(async () => {
    try {
      setFiles(await api<BackupFile[]>(`/api/servers/${server.id}/backups`));
      setLoadError("");
    } catch (error) {
      setLoadError(
        error instanceof Error ? error.message : "Unable to load backups",
      );
    }
  }, [server.id]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load]);
  // Pick up the new file or server state as soon as a change finishes.
  const active = activity !== null;
  useEffect(() => {
    if (!active) void load();
  }, [active, load]);

  async function backup() {
    setBusy("backup");
    setError("");
    try {
      await api(`/api/servers/${server.id}/actions/backup`, { method: "POST" });
      await refreshActivity();
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Unable to start backup",
      );
    } finally {
      setBusy("");
    }
  }

  function requestRestore(file: BackupFile) {
    if (server.state !== "stopped") {
      setError("Stop the server before restoring a backup.");
      return;
    }
    setPending({ kind: "restore", file });
  }

  async function restore(file: BackupFile) {
    setBusy(file.name);
    setError("");
    try {
      await api(
        `/api/servers/${server.id}/backups/${encodeURIComponent(file.name)}/restore`,
        {
          method: "POST",
        },
      );
      await refreshActivity();
      window.setTimeout(() => void refreshServer(), 2500);
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Unable to start restore",
      );
    } finally {
      setBusy("");
    }
  }

  async function remove(file: BackupFile) {
    try {
      await api(
        `/api/servers/${server.id}/backups/${encodeURIComponent(file.name)}`,
        {
          method: "DELETE",
        },
      );
      await load();
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Unable to delete backup",
      );
    }
  }

  return (
    <div className="tab-stack">
      <ConfirmationDialog
        open={pending !== null}
        title={
          pending?.kind === "restore" ? "Restore backup?" : "Delete backup?"
        }
        body={
          !pending
            ? ""
            : pending.kind === "restore"
              ? `Restore ${pending.file.name}? A safety snapshot is created first, then the server is started and checked.`
              : `Permanently delete ${pending.file.name}?`
        }
        confirmLabel={pending?.kind === "restore" ? "Restore" : "Delete"}
        onCancel={() => setPending(null)}
        onConfirm={() => {
          const current = pending;
          setPending(null);
          if (!current) return;
          void (current.kind === "restore"
            ? restore(current.file)
            : remove(current.file));
        }}
      />
      {error && <ErrorBanner message={error} />}
      {loadError && !error && <ErrorBanner message={loadError} />}
      <div className="panel action-bar">
        <div>
          <h2>World protection</h2>
          <p>
            Scheduled at <code>{server.config.backups.cron}</code> · keeping{" "}
            {server.config.backups.retainCount} files for up to{" "}
            {server.config.backups.retainDays} days.
            {location && (
              <>
                {" "}
                Saved in <code>{location}</code>.{" "}
                <Link to="/account">Change folder</Link>
              </>
            )}
          </p>
        </div>
        <button
          className="button primary"
          disabled={!!busy || active || server.state !== "running"}
          onClick={() => void backup()}
        >
          {busy === "backup" || backingUp ? (
            <LoaderCircle className="spin" size={17} />
          ) : (
            <ShieldCheck size={17} />
          )}
          {backingUp ? "Backing up…" : "Back up now"}
        </button>
      </div>
      <div className="panel file-panel">
        {files.length === 0 ? (
          <div className="compact-empty">
            <Archive size={26} />
            <strong>No backups yet</strong>
            <span>Start the server, then make your first safe snapshot.</span>
          </div>
        ) : (
          <div className="file-list">
            {files.map((file) => (
              <div className="file-row backup-row" key={file.name}>
                <span className="file-icon">
                  <Archive size={18} />
                </span>
                <div>
                  <strong>{file.name}</strong>
                  <small>
                    {formatBytes(file.size)} ·{" "}
                    {new Date(file.createdAt).toLocaleString()}
                  </small>
                </div>
                <a
                  className="icon-button"
                  title="Download"
                  href={`/api/servers/${server.id}/backups/${encodeURIComponent(file.name)}/download`}
                  onClick={(event) => {
                    if (!isDemo()) return;
                    event.preventDefault();
                    setError(
                      "Downloading backups is not available in the demo.",
                    );
                  }}
                >
                  <Download size={17} />
                </a>
                <button
                  className="icon-button"
                  title="Restore"
                  disabled={!!busy || active || server.state !== "stopped"}
                  onClick={() => requestRestore(file)}
                >
                  {busy === file.name ? (
                    <LoaderCircle className="spin" size={17} />
                  ) : (
                    <RotateCcw size={17} />
                  )}
                </button>
                <button
                  className="icon-button danger-icon"
                  title="Delete"
                  disabled={active}
                  onClick={() => setPending({ kind: "delete", file })}
                >
                  <Trash2 size={17} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
