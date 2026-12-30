import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PrinterProfile } from "@lapin/shared";
import { toValidationProfile } from "../../dist/core/validation-profile.js";

// Every limit has its own value, so a swapped axis or temperature cannot pass.
const FULL_PROFILE: PrinterProfile = {
  id: "p-1",
  name: "Test Printer",
  model: "Creality K1 Max",
  adapterType: "moonraker",
  connectionConfig: {
    type: "moonraker",
    baseUrl: "http://192.0.2.10:7125",
    apiKey: "test-api-key",
    minFreeStorageMb: 500,
  },
  bedX: 301,
  bedY: 302,
  bedZ: 303,
  maxNozzleTemp: 290,
  maxBedTemp: 110,
  cameraUrl: "http://192.0.2.10:8080/stream",
  bedState: "clear_confirmed",
  bedConfirmedBy: "John Doe",
  bedConfirmedAt: "2026-12-03T18:00:00.000Z",
  bedConfirmExpiresAt: "2026-12-04T18:00:00.000Z",
  maintenanceMode: false,
  queuePaused: false,
  createdAt: "2026-12-03T17:00:00.000Z",
};

describe("toValidationProfile", () => {
  it("copies the model and each limit to its own field and nothing else", () => {
    assert.deepEqual(toValidationProfile(FULL_PROFILE), {
      model: "Creality K1 Max",
      bedX: 301,
      bedY: 302,
      bedZ: 303,
      maxNozzleTemp: 290,
      maxBedTemp: 110,
    });
  });
});
