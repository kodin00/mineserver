import { useEffect, useState } from "react";
import { Blocks, LoaderCircle, RotateCw } from "lucide-react";
import type { Operation, ServerSummary } from "@mineserver/shared";
import { useServerActivity } from "../activity";
import { api } from "../api";
import { ConfirmationDialog, ErrorBanner } from "./Layout";

/** Says that saved changes are not live yet, and applies them. */
export function PendingChangesBanner({
  server,
  refresh,
}: {
  server: ServerSummary;
  refresh(): Promise<void>;
}) {
  const { activity, refreshActivity } = useServerActivity(server.id);
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [operationId, setOperationId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const stopped = server.state === "stopped";
  const applying = sending || operationId !== null;
  const label = stopped ? "Start and apply" : "Restart and apply";

  useEffect(() => {
    if (!operationId) return;
    let cancelled = false;
    const check = async () => {
      const operations = await api<Operation[]>(
        `/api/servers/${server.id}/operations`,
      ).catch(() => []);
      const operation = operations.find((item) => item.id === operationId);
      if (cancelled || !operation) return;
      if (operation.status === "failed") {
        setError(operation.message || "Unable to apply the changes");
        setOperationId(null);
      } else if (operation.status === "succeeded") {
        await refresh();
        if (!cancelled) setOperationId(null);
      }
    };
    const timer = setInterval(() => void check(), 1500);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [operationId, refresh, server.id]);

  async function apply() {
    setSending(true);
    setError("");
    try {
      const operation = await api<Partial<Operation>>(
        `/api/servers/${server.id}/actions/apply`,
        { method: "POST" },
      );
      setOperationId(operation.id ?? null);
      await Promise.all([refreshActivity(), refresh()]);
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Unable to apply the changes",
      );
    } finally {
      setSending(false);
    }
  }

  return (
    <>
      <ConfirmationDialog
        open={confirming}
        title="Restart and apply changes?"
        body="Players will be disconnected while the server restarts. Your world and files are kept."
        confirmLabel={label}
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false);
          void apply();
        }}
      />
      {error && <ErrorBanner message={error} />}
      <div className="notice-banner pending-changes">
        <Blocks size={19} />
        <span>
          <strong>Changes are saved but not active yet.</strong>{" "}
          {stopped
            ? "Start the server with this button to use them."
            : "Restart the server with this button to use them."}
        </span>
        <button
          className="button primary"
          disabled={applying || activity !== null}
          onClick={() => (stopped ? void apply() : setConfirming(true))}
        >
          {applying ? (
            <LoaderCircle className="spin" size={17} />
          ) : (
            <RotateCw size={17} />
          )}
          {applying ? "Applying…" : label}
        </button>
      </div>
    </>
  );
}
