import { useRef, useState } from "react";
import { Archive, ArrowLeft } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import type { ServerConfig, ServerSummary } from "@mineserver/shared";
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

  function chooseBackup(files: FileList | null) {
    if (!files?.length) return;
    const file = files.item(0);
    if (
      files.length !== 1 ||
      !file ||
      !/\.(zip|tgz|tar\.gz)$/i.test(file.name)
    ) {
      setFileError("Choose one server backup ZIP, .tgz, or .tar.gz file.");
      return;
    }
    setBackup(file);
    setFileError("");
  }

  async function create(value: ServerConfig, acceptEula: boolean) {
    const settings = { ...value, acceptEula };
    let server: ServerSummary;
    if (backup) {
      const form = new FormData();
      form.set("config", JSON.stringify(settings));
      form.set("backup", backup);
      setUploadPercent(0);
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
        submitLabel={backup ? "Create from backup" : "Create server"}
        savingLabel={
          !backup
            ? "Creating server…"
            : uploadPercent < 100
              ? `Uploading backup… ${uploadPercent}%`
              : "Unpacking backup…"
        }
        beforeFields={(saving) => (
          <section className="form-section">
            <div className="section-heading">
              <h2>Start from a backup</h2>
              <p>Optional. Use an archive downloaded from the Backups tab.</p>
            </div>
            <div className="backup-picker">
              <input
                ref={inputRef}
                type="file"
                accept=".zip,.tgz,.tar.gz"
                aria-label="Server backup file"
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
                  {backup ? backup.name : "Drop a backup here or browse files"}
                </strong>
                <span>
                  {backup
                    ? `${formatBytes(backup.size)} · Click to replace`
                    : "ZIP, TGZ, or TAR.GZ"}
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
                  <small>
                    Choose the original server type and Minecraft version below.
                    The new server is created stopped.
                  </small>
                  <button
                    type="button"
                    className="button ghost"
                    disabled={saving}
                    onClick={() => {
                      setBackup(null);
                      setFileError("");
                    }}
                  >
                    Remove backup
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
