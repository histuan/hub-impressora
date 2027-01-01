import { AppError, type PrinterAdapter, type PrinterProfile } from "@lapin/shared";
import {
  MarlinIpcAdapter,
  type SerialDaemonClientConfig,
} from "./marlin-ipc.adapter.js";
import { MockPrinterAdapter, type MockAdapterCallbacks } from "./mock.adapter.js";
import { MoonrakerAdapter } from "./moonraker.adapter.js";

export interface AdapterRegistryOptions {
  serialDaemon?: SerialDaemonClientConfig;
  resolveLiveProfile?: (printerId: string) => PrinterProfile | null;
}

export class AdapterRegistry {
  private readonly adapters = new Map<string, PrinterAdapter>();
  /** K1s whose adapter was removed for an edit while the answer to a start was still lost. */
  private readonly unclearStarts = new Set<string>();

  constructor(
    private readonly callbacks: MockAdapterCallbacks,
    private readonly options: AdapterRegistryOptions = {},
  ) {}

  get(printerId: string): PrinterAdapter | undefined {
    return this.adapters.get(printerId);
  }

  getOrCreate(profile: PrinterProfile): PrinterAdapter {
    const existing = this.adapters.get(profile.id);
    if (existing) {
      return existing;
    }

    // Re-read the live DB row before instantiating so a concurrent deletePrinter or updatePrinter
    // can never be undone by an in-flight read resurrecting a deleted/stale adapter.
    let targetProfile = profile;
    if (this.options.resolveLiveProfile) {
      const live = this.options.resolveLiveProfile(profile.id);
      if (!live) {
        throw new AppError("PRINTER_NOT_FOUND", 404, { printerId: profile.id });
      }
      targetProfile = live;
    }

    const adapter = this.instantiate(
      targetProfile,
      this.unclearStarts.delete(targetProfile.id),
    );
    this.adapters.set(targetProfile.id, adapter);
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

  /** With `sameMachine`, the next adapter still knows that the answer to a start was lost. */
  async remove(printerId: string, options: { sameMachine?: boolean } = {}): Promise<void> {
    const existing = this.adapters.get(printerId);
    if (!options.sameMachine) {
      this.unclearStarts.delete(printerId);
    } else if (existing instanceof MoonrakerAdapter && existing.hasUnclearStart()) {
      this.unclearStarts.add(printerId);
    }
    if (existing) {
      this.adapters.delete(printerId);
      await existing.dispose();
    }
  }

  /** Waits for every adapter before reporting a failure, so none outlives this call. */
  async disposeAll(): Promise<void> {
    const all = Array.from(this.adapters.values());
    this.adapters.clear();
    const results = await Promise.allSettled(all.map((adapter) => adapter.dispose()));
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  /**
   * Instantiates an untracked adapter for one-off cleanup (e.g. unregistering a
   * deleted or reconfigured Marlin printer from the serial daemon) without
   * mutating the live registry map. Caller MUST call `dispose()`.
   */
  createDetachedAdapter(profile: PrinterProfile): PrinterAdapter {
    return this.instantiate(profile);
  }

  private instantiate(profile: PrinterProfile, unclearStart = false): PrinterAdapter {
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
          {
            fallbackCameraUrl: profile.cameraUrl,
            cameraCacheTtlMs: 60_000,
            unclearStart,
          },
        );
      case "marlin-serial":
        return new MarlinIpcAdapter(
          profile,
          this.callbacks,
          this.options.serialDaemon,
        );
    }
  }
}
