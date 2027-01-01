import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { ServerActivity } from "@mineserver/shared";
import { api } from "./api";
import { useAuth } from "./auth";

const labels: Record<string, string> = {
  run: "Starting server",
  start: "Starting server",
  "auto-start": "Starting server",
  stop: "Stopping server",
  restart: "Restarting server",
  rebuild: "Rebuilding container",
  apply: "Applying changes",
  pull: "Pulling images",
  backup: "Backup",
  "scheduled-backup": "Scheduled backup",
  restore: "Restoring backup",
  "world-export": "World export",
  "world-import": "World import",
  "marketplace-install": "Installing content",
  "marketplace-install-batch": "Installing content",
  "marketplace-update": "Updating content",
  "mod-request-install": "Installing requested mods",
  "server-delete": "Deleting server",
};

export function activityLabel(kind: string): string {
  if (Object.hasOwn(labels, kind)) return labels[kind]!;
  const words = kind.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function formatElapsed(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  if (minutes === 0) return `${seconds}s`;
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

interface ActivityContextValue {
  activities: ServerActivity[];
  refreshActivity(): Promise<void>;
}

const ActivityContext = createContext<ActivityContextValue>({
  activities: [],
  refreshActivity: async () => undefined,
});

export function ActivityProvider({ children }: { children: ReactNode }) {
  const { authenticated, role } = useAuth();
  const enabled = authenticated === true && role === "admin";
  const [activities, setActivities] = useState<ServerActivity[]>([]);

  const refreshActivity = useCallback(async () => {
    // Never leave a stale "running" row up when the panel cannot confirm it.
    setActivities(await api<ServerActivity[]>("/api/activity").catch(() => []));
  }, []);

  useEffect(() => {
    if (!enabled) {
      setActivities([]);
      return;
    }
    void refreshActivity();
    const timer = setInterval(() => void refreshActivity(), 2000);
    return () => clearInterval(timer);
  }, [enabled, refreshActivity]);

  const value = useMemo(
    () => ({ activities, refreshActivity }),
    [activities, refreshActivity],
  );
  return (
    <ActivityContext.Provider value={value}>
      {children}
    </ActivityContext.Provider>
  );
}

export function useActivities() {
  return useContext(ActivityContext).activities;
}

/** The change currently running on one server, if any. */
export function useServerActivity(serverId: string) {
  const { activities, refreshActivity } = useContext(ActivityContext);
  return {
    activity: activities.find((item) => item.serverId === serverId) ?? null,
    refreshActivity,
  };
}
