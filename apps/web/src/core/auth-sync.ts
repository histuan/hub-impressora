import type { SessionUser } from "@lapin/shared";

export const AUTH_SYNC_CHANNEL_NAME = "lapin-auth-sync";
export const AUTH_SYNC_STORAGE_KEY = "lapin.auth.sync.v1";

/** Do not apply a snapshot to a previous account when logout was inconclusive. */
export function resolveSnapshotIdentity(
  currentId: string | null,
  me: Pick<SessionUser, "id"> | null | undefined,
  verificationRequired: boolean,
): "apply" | "discard" | "expired" | "switch" {
  if (me === null) return "expired";
  if (me === undefined) return verificationRequired ? "discard" : "apply";
  if (currentId !== null && currentId !== me.id) return "switch";
  return "apply";
}

export type AuthSyncEventType = "login" | "logout" | "password_changed";

export interface AuthSyncMessage {
  type: AuthSyncEventType;
  senderId: string;
  userId: string | null;
  nonce: string;
}

export type CurrentUserPatch =
  | (Partial<Omit<SessionUser, "id">> & { id: string })
  | ((prev: SessionUser) => SessionUser);

/**
 * Merges a partial or functional update into the current authenticated user
 * while enforcing that updates from a different account ID can never apply.
 */
export function mergeCurrentUser(
  prev: SessionUser | null,
  update: CurrentUserPatch,
): SessionUser | null {
  if (!prev) {
    return prev;
  }
  if (typeof update === "function") {
    const next = update(prev);
    return next.id === prev.id ? next : prev;
  }
  if (update.id !== prev.id) {
    return prev;
  }
  return { ...prev, ...update };
}

export function parseAuthSyncMessage(raw: unknown): AuthSyncMessage | null {
  let candidate: unknown = raw;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== "object") {
    return null;
  }
  const obj = candidate as Record<string, unknown>;
  const type = obj["type"];
  if (type !== "login" && type !== "logout" && type !== "password_changed") {
    return null;
  }
  const senderId = obj["senderId"];
  const nonce = obj["nonce"];
  const userId = obj["userId"];
  if (
    typeof senderId !== "string" ||
    senderId.length === 0 ||
    typeof nonce !== "string" ||
    nonce.length === 0
  ) {
    return null;
  }
  if (userId !== null && typeof userId !== "string") {
    return null;
  }
  return { type, senderId, userId, nonce };
}

export interface BroadcastChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  addEventListener(type: "message", listener: (ev: Event) => void): void;
  removeEventListener(type: "message", listener: (ev: Event) => void): void;
}

interface BrowserWindowLike {
  localStorage?: StorageLike;
  addEventListener?: (
    type: "storage",
    listener: (ev: StorageEventLike) => void,
  ) => void;
  removeEventListener?: (
    type: "storage",
    listener: (ev: StorageEventLike) => void,
  ) => void;
}

function getBrowserWindow(): BrowserWindowLike | null {
  const g = globalThis as { window?: BrowserWindowLike };
  return typeof g.window !== "undefined" ? g.window : null;
}

export interface StorageLike {
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StorageEventLike {
  key: string | null;
  newValue: string | null;
}

export interface AuthSyncBusOptions {
  onMessage: (message: AuthSyncMessage) => void;
  senderId?: string;
  createChannel?: () => BroadcastChannelLike | null;
  storage?: StorageLike | null;
  addStorageListener?: (listener: (ev: StorageEventLike) => void) => void;
  removeStorageListener?: (listener: (ev: StorageEventLike) => void) => void;
}

export interface AuthSyncBus {
  publish: (type: AuthSyncEventType, userId: string | null) => void;
  dispose: () => void;
}

function createDefaultId(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Cross-tab auth synchronization bus using BroadcastChannel when available
 * with a clean localStorage `storage`-event fallback.
 */
export function createAuthSyncBus(options: AuthSyncBusOptions): AuthSyncBus {
  const senderId = options.senderId ?? createDefaultId();
  let nonceSeq = 0;
  let disposed = false;

  let channel: BroadcastChannelLike | null = null;
  if (options.createChannel) {
    try {
      channel = options.createChannel();
    } catch {
      channel = null;
    }
  } else if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(AUTH_SYNC_CHANNEL_NAME);
    } catch {
      channel = null;
    }
  }

  const handleIncoming = (raw: unknown) => {
    if (disposed) return;
    const msg = parseAuthSyncMessage(raw);
    if (!msg || msg.senderId === senderId) {
      return;
    }
    options.onMessage(msg);
  };

  const onChannelMessage = (ev: Event) => {
    handleIncoming((ev as { data?: unknown }).data);
  };

  const onStorageEvent = (ev: StorageEventLike) => {
    if (ev.key !== AUTH_SYNC_STORAGE_KEY || ev.newValue === null) {
      return;
    }
    handleIncoming(ev.newValue);
  };

  const browserWin = getBrowserWindow();
  const addListener =
    options.addStorageListener ??
    (browserWin?.addEventListener
      ? (fn: (ev: StorageEventLike) => void) =>
          browserWin.addEventListener?.("storage", fn)
      : undefined);
  if (channel) {
    channel.addEventListener("message", onChannelMessage);
  }
  addListener?.(onStorageEvent);

  const resolveStorage = (): StorageLike | null => {
    if (options.storage !== undefined) {
      return options.storage;
    }
    try {
      return browserWin?.localStorage ?? null;
    } catch {
      return null;
    }
  };

  const publish = (type: AuthSyncEventType, userId: string | null) => {
    if (disposed) return;
    nonceSeq += 1;
    const payload: AuthSyncMessage = {
      type,
      senderId,
      userId,
      nonce: `${Date.now()}-${nonceSeq}`,
    };
    if (channel) {
      try {
        channel.postMessage(payload);
        return;
      } catch {
        // Fall through to storage fallback if BroadcastChannel fails at runtime
      }
    }
    const storage = resolveStorage();
    if (!storage) return;
    try {
      storage.setItem(AUTH_SYNC_STORAGE_KEY, JSON.stringify(payload));
      storage.removeItem(AUTH_SYNC_STORAGE_KEY);
    } catch {
      // Ignore storage errors (private mode / quota / blocked storage)
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (channel) {
      channel.removeEventListener("message", onChannelMessage);
      try {
        channel.close();
      } catch {
        // Ignore close errors
      }
      channel = null;
    }
    const removeListener =
      options.removeStorageListener ??
      (browserWin?.removeEventListener
        ? (fn: (ev: StorageEventLike) => void) =>
            browserWin.removeEventListener?.("storage", fn)
        : undefined);
    removeListener?.(onStorageEvent);
  };

  return { publish, dispose };
}
