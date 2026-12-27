import { demoFetch } from "./demo";

function csrfToken(): string | null {
  const value = document.cookie
    .split("; ")
    .find((row) => row.startsWith("ms_csrf="))
    ?.split("=")[1];
  return value ? decodeURIComponent(value) : null;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type UnauthorizedHandler = () => void;
let onUnauthorized: UnauthorizedHandler | null = null;

/** Registers the callback fired whenever an API response is 401 (session expired). */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null) {
  onUnauthorized = handler;
}

export async function api<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const method = (options.method ?? "GET").toUpperCase();
  const headers = new Headers(options.headers);
  if (options.body && !(options.body instanceof FormData))
    headers.set("content-type", "application/json");
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const token = csrfToken();
    if (token) headers.set("x-csrf-token", token);
  }
  const request = {
    ...options,
    method,
    headers,
    credentials: "same-origin" as const,
  };
  const response =
    import.meta.env.VITE_DEMO === "true"
      ? await demoFetch(path, request)
      : await fetch(path, request);
  if (!response.ok) {
    const body = await response
      .json()
      .catch(() => ({ error: response.statusText }));
    if (response.status === 401 && !path.startsWith("/api/auth/"))
      onUnauthorized?.();
    throw new ApiError(body.error ?? response.statusText, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

/**
 * Sends a form with upload progress, which fetch cannot report. `onProgress`
 * receives 0-100; the request then stays open while the server processes it.
 */
export async function upload<T>(
  path: string,
  form: FormData,
  onProgress: (percent: number) => void,
): Promise<T> {
  if (isDemo()) return api<T>(path, { method: "POST", body: form });
  return new Promise<T>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", path);
    const token = csrfToken();
    if (token) request.setRequestHeader("x-csrf-token", token);
    request.upload.onprogress = (event) => {
      if (event.lengthComputable)
        onProgress(Math.floor((event.loaded / event.total) * 100));
    };
    request.onerror = () =>
      reject(
        new ApiError(
          "The upload was interrupted. Check the connection and try again.",
          0,
        ),
      );
    request.onload = () => {
      let body: { error?: string } | undefined;
      try {
        body = JSON.parse(request.responseText);
      } catch {
        // A proxy in front of the panel can answer with an HTML error page.
      }
      if (request.status >= 200 && request.status < 300 && body) {
        resolve(body as T);
        return;
      }
      if (request.status === 401) onUnauthorized?.();
      reject(
        new ApiError(
          body?.error ??
            (request.status === 413
              ? "The file is larger than the panel or its proxy allows."
              : `Upload failed (${request.status})`),
          request.status,
        ),
      );
    };
    request.send(form);
  });
}

export const isDemo = () => import.meta.env.VITE_DEMO === "true";

export function jsonBody(value: unknown): Pick<RequestInit, "body"> {
  return { body: JSON.stringify(value) };
}

export function websocketUrl(path: string): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}${path}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[index]}`;
}
