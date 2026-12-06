import {
  AppError,
  type PrinterAdapter,
  type PrinterProfile,
} from "@lapin/shared";
import { MockPrinterAdapter, type MockAdapterCallbacks } from "./mock.adapter.js";
import { MoonrakerAdapter } from "./moonraker.adapter.js";

export class AdapterRegistry {
  private readonly adapters = new Map<string, PrinterAdapter>();

  constructor(private readonly callbacks: MockAdapterCallbacks) {}

  getOrCreate(profile: PrinterProfile): PrinterAdapter {
    const existing = this.adapters.get(profile.id);
    if (existing) {
      return existing;
    }

    const adapter = this.instantiate(profile);
    this.adapters.set(profile.id, adapter);
    return adapter;
  }

  getMockAdapter(printerId: string): MockPrinterAdapter | null {
    const adapter = this.adapters.get(printerId);
    return adapter instanceof MockPrinterAdapter ? adapter : null;
  }

  async replace(profile: PrinterProfile): Promise<PrinterAdapter> {
    await this.remove(profile.id);
    const adapter = this.instantiate(profile);
    this.adapters.set(profile.id, adapter);
    return adapter;
  }

  async remove(printerId: string): Promise<void> {
    const existing = this.adapters.get(printerId);
    if (existing) {
      this.adapters.delete(printerId);
      await existing.dispose();
    }
  }

  async disposeAll(): Promise<void> {
    const all = Array.from(this.adapters.values());
    this.adapters.clear();
    await Promise.all(all.map((adapter) => adapter.dispose()));
  }

  private instantiate(profile: PrinterProfile): PrinterAdapter {
    switch (profile.connectionConfig.type) {
      case "mock":
        return new MockPrinterAdapter(
          profile.id,
          profile.name,
          profile.connectionConfig,
          this.callbacks,
        );
      case "moonraker":
        return new MoonrakerAdapter(
          profile.id,
          profile.connectionConfig,
          this.callbacks,
          { fallbackCameraUrl: profile.cameraUrl },
        );
      case "marlin-serial":
        throw new AppError("ADAPTER_ERROR", 501, {
          reason: "MarlinIpcAdapter will be implemented in Phase 4",
        });
    }
  }
}
