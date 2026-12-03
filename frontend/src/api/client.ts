export const API_URL = import.meta.env.VITE_API_URL || `${import.meta.env.BASE_URL}api`; // BASE_URL = Vite `base`, e.g. "/qcr/"
export const USE_MOCK = import.meta.env.VITE_USE_MOCK === 'true'; // opt-in: in-browser mock, no backend

export const AUTH_STORAGE_KEY = 'qcr.auth';
/** Backend sends a renewed token here while the user is active (8h idle timeout). */
const RENEW_HEADER = 'X-Session-Token';

/**
 * Session lives in sessionStorage → closing the tab/window logs out; each tab signs in on its own.
 * Old persistent login (localStorage) dropped once.
 */
export const authStore = {
  get: () => sessionStorage.getItem(AUTH_STORAGE_KEY),
  set: (v: string) => sessionStorage.setItem(AUTH_STORAGE_KEY, v),
  clear: () => sessionStorage.removeItem(AUTH_STORAGE_KEY),
};
try {
  localStorage.removeItem(AUTH_STORAGE_KEY);
} catch {
  /* storage blocked */
}
export const UNAUTHORIZED_EVENT = 'qcr:unauthorized';
/** Backend says: temporary password still in use → open "set new password" screen. */
export const PASSWORD_CHANGE_EVENT = 'qcr:password-change';
const PASSWORD_CHANGE_CODE = 'PASSWORD_CHANGE_REQUIRED';

/** Sign-in limits sent with a wrong password (401) or a locked account (429). */
export interface LoginLimit {
  attemptsLeft?: number;
  maxAttempts?: number;
  lockFor?: string;
  /** Seconds until the lock ends. */
  retryAfter?: number;
  nextLock?: string;
}

export class ApiError extends Error {
  status: number;
  code?: string;
  login?: LoginLimit;
  constructor(message: string, status: number, extra: { code?: string; login?: LoginLimit } = {}) {
    super(message);
    this.status = status;
    this.code = extra.code;
    this.login = extra.login;
  }
}

export function getToken(): string | null {
  try {
    const raw = authStore.get();
    return raw ? (JSON.parse(raw).token as string) : null;
  } catch {
    return null;
  }
}

/** Multipart file upload — skips JSON Content-Type so the browser sets the multipart boundary. */
export async function uploadRequest<T>(path: string, body: FormData): Promise<T> {
  const token = getToken();
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const res = await fetch(`${API_URL}${path}`, { method: 'POST', body, headers });

  if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  const renewed = res.headers.get(RENEW_HEADER);
  if (renewed && token) {
    try {
      const raw = authStore.get();
      if (raw) authStore.set(JSON.stringify({ ...JSON.parse(raw), token: renewed }));
    } catch { /* keep old token */ }
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const b = await res.json();
      message = b.message || b.error || message;
    } catch { /* non-JSON error */ }
    throw new ApiError(message, res.status);
  }
  return res.json() as Promise<T>;
}

/** GET a file (ZIP etc.) with the Bearer token → save it in the browser. */
export async function downloadFile(path: string, fallbackName: string, signal?: AbortSignal): Promise<void> {
  const token = getToken();
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(`${API_URL}${path}`, { headers, signal });
  if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  if (!res.ok) {
    let message = `Download failed (${res.status})`;
    try {
      const b = await res.json();
      message = b.message || b.error || message;
    } catch { /* non-JSON error */ }
    throw new ApiError(message, res.status);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] || fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const res = await fetch(`${API_URL}${path}`, { ...init, headers });

  if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  const renewed = res.headers.get(RENEW_HEADER);
  if (renewed && token) {
    try {
      const raw = authStore.get();
      if (raw) authStore.set(JSON.stringify({ ...JSON.parse(raw), token: renewed }));
    } catch {
      /* keep old token until it expires */
    }
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    let extra: { code?: string; login?: LoginLimit } = {};
    try {
      const body = await res.json();
      message = body.message || body.error || message;
      extra = { code: typeof body.code === 'string' ? body.code : undefined, login: body.login };
      if (res.status === 403 && body.code === PASSWORD_CHANGE_CODE) window.dispatchEvent(new Event(PASSWORD_CHANGE_EVENT));
    } catch {
      /* non-JSON error */
    }
    throw new ApiError(message, res.status, extra);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}
