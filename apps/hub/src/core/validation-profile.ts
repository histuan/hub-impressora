import type { PrinterValidationProfile } from "@lapin/gcode";

/**
 * Copies only the printer fields that the G-code validators read. A full
 * `PrinterProfile` also carries connection, bed and queue data, which stays out.
 */
export function toValidationProfile(
  printer: PrinterValidationProfile,
): PrinterValidationProfile {
  return {
    model: printer.model,
    bedX: printer.bedX,
    bedY: printer.bedY,
    bedZ: printer.bedZ,
    maxNozzleTemp: printer.maxNozzleTemp,
    maxBedTemp: printer.maxBedTemp,
  };
}
