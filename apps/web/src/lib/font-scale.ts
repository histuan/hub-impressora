import {
  DEFAULT_FONT_SCALE,
  FONT_SCALE_STORAGE_KEY,
  formatRootFontSizeCss,
  parseFontScale,
  readStoredFontScale,
  writeStoredFontScale,
  type FontScalePercent,
} from "../core/font-scale.js";

const listeners = new Set<(scale: FontScalePercent) => void>();
let storageListenerAttached = false;

function safeLocalStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function applyRootFontSize(scale: FontScalePercent): void {
  if (typeof document === "undefined") return;
  document.documentElement.style.fontSize = formatRootFontSizeCss(scale);
}

function notifyListeners(scale: FontScalePercent): void {
  for (const listener of listeners) {
    listener(scale);
  }
}

function handleStorageEvent(event: StorageEvent): void {
  const local = safeLocalStorage();
  if (local && event.storageArea && event.storageArea !== local) return;
  if (event.key !== FONT_SCALE_STORAGE_KEY && event.key !== null) return;
  const next =
    event.key === null ? DEFAULT_FONT_SCALE : parseFontScale(event.newValue);
  applyRootFontSize(next);
  notifyListeners(next);
}

export function initFontScale(): FontScalePercent {
  const scale = readStoredFontScale(safeLocalStorage());
  applyRootFontSize(scale);
  return scale;
}

export function getCurrentFontScale(): FontScalePercent {
  if (typeof document !== "undefined") {
    const inline = document.documentElement.style.fontSize;
    if (inline.endsWith("%")) {
      return parseFontScale(inline.slice(0, -1));
    }
  }
  return readStoredFontScale(safeLocalStorage());
}

export function setFontScale(scale: FontScalePercent): FontScalePercent {
  const valid = parseFontScale(scale);
  applyRootFontSize(valid);
  writeStoredFontScale(safeLocalStorage(), valid);
  notifyListeners(valid);
  return valid;
}

export function subscribeExternalFontScale(
  onChange: (scale: FontScalePercent) => void,
): () => void {
  listeners.add(onChange);
  if (typeof window !== "undefined" && !storageListenerAttached) {
    window.addEventListener("storage", handleStorageEvent);
    storageListenerAttached = true;
  }
  return () => {
    listeners.delete(onChange);
    if (
      typeof window !== "undefined" &&
      storageListenerAttached &&
      listeners.size === 0
    ) {
      window.removeEventListener("storage", handleStorageEvent);
      storageListenerAttached = false;
    }
  };
}
