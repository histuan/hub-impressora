import type { PrinterStatus } from "./types/printer.js";

export interface AdapterStartPrintRequest {
  jobId: string;
  filename: string;
  filePath: string;
  sha256: string;
  sizeBytes?: number;
}

export interface CameraSource {
  streamUrl: string;
  snapshotUrl: string | null;
}

export interface StorageSpaceInfo {
  freeBytes: number;
  totalBytes: number;
}

export interface PrinterAdapter {
  readonly printerId: string;
  getStatus(): Promise<PrinterStatus>;
  startPrint(request: AdapterStartPrintRequest): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  cancel(): Promise<void>;
  resetError?(): Promise<void>;
  getCameraSource(): Promise<CameraSource | null>;
  checkStorage?(): Promise<StorageSpaceInfo | null>;
  dispose(): Promise<void>;
}
