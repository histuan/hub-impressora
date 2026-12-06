const IGNORED_BRAND_TOKENS = new Set([
  "creality",
  "bambu",
  "bambulab",
  "prusa",
  "anycubic",
  "elegoo",
  "voron",
  "sovol",
]);

/**
 * Normalizes a printer model string (from slicer headers or PrinterProfile)
 * so equivalent labels like "Creality K1 Max 0.4mm nozzle" and "K1 Max" match reliably.
 */
export function normalizePrinterModel(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/\b\d+(?:\.\d+)?\s*(?:mm\s*)?nozzle\b/g, " ")
    .replace(/\b\d+(?:\.\d+)?\s*mm\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

  const tokens = cleaned
    .split(/\s+/)
    .filter((token) => token.length > 0 && !IGNORED_BRAND_TOKENS.has(token));

  return tokens.join(" ");
}

export function printerModelsMatch(
  gcodeModel: string,
  profileModel: string,
): boolean {
  const normalizedGcode = normalizePrinterModel(gcodeModel);
  const normalizedProfile = normalizePrinterModel(profileModel);
  if (normalizedGcode.length === 0 || normalizedProfile.length === 0) {
    return false;
  }
  return normalizedGcode === normalizedProfile;
}
