/**
 * Reports that an optional cleanup failed. It takes no error on purpose: the text of one
 * can carry file names, paths and ids.
 */
export function reportCleanupFailure(): void {
  console.error("[gcode-cleanup] Optional cleanup failed; leftover files wait for the next one");
}
