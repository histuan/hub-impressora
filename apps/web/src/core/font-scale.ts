export const FONT_SCALE_OPTIONS = [94, 100, 110] as const;

export type FontScalePercent = (typeof FONT_SCALE_OPTIONS)[number];

export const DEFAULT_FONT_SCALE: FontScalePercent = 100;

export const FONT_SCALE_STORAGE_KEY = "lapin_font_scale";

export interface FontScaleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const VALID_SCALES = new Set<number>(FONT_SCALE_OPTIONS);

export function parseFontScale(raw: unknown): FontScalePercent {
  if (typeof raw === "number") {
    return VALID_SCALES.has(raw) ? (raw as FontScalePercent) : DEFAULT_FONT_SCALE;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d{2,3}$/.test(trimmed)) {
      return DEFAULT_FONT_SCALE;
    }
    const parsed = Number(trimmed);
    return VALID_SCALES.has(parsed)
      ? (parsed as FontScalePercent)
      : DEFAULT_FONT_SCALE;
  }
  return DEFAULT_FONT_SCALE;
}

export function formatRootFontSizeCss(scale: FontScalePercent): string {
  return scale === DEFAULT_FONT_SCALE ? "" : `${scale}%`;
}

export function readStoredFontScale(
  storage: Pick<FontScaleStorage, "getItem"> | null | undefined,
): FontScalePercent {
  if (!storage) return DEFAULT_FONT_SCALE;
  try {
    return parseFontScale(storage.getItem(FONT_SCALE_STORAGE_KEY));
  } catch {
    return DEFAULT_FONT_SCALE;
  }
}

export function writeStoredFontScale(
  storage: Pick<FontScaleStorage, "setItem"> | null | undefined,
  scale: FontScalePercent,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(FONT_SCALE_STORAGE_KEY, String(parseFontScale(scale)));
    return true;
  } catch {
    return false;
  }
}
