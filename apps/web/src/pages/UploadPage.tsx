import { useEffect, useMemo, useRef, useState } from "react";
import { hubApi } from "../api/client.js";
import {
  HubApiError,
  type PrinterWithStatus,
  type ValidateUploadResponse,
} from "../api/types.js";
import { BedConfirmModal } from "../components/BedConfirmModal.js";
import { useHub } from "../context/HubContext.js";
import { useRouter } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";
import { GcodeDropzone } from "./upload/GcodeDropzone.js";
import { TargetPrinterPicker } from "./upload/TargetPrinterPicker.js";
import {
  findAlternativePrinter,
  VALID_GCODE_EXT,
} from "./upload/upload-view-model.js";
import { ValidationReportCard } from "./upload/ValidationReportCard.js";

export function UploadPage({
  preselectPrinterId,
}: {
  preselectPrinterId?: string | undefined;
}) {
  const {
    printers,
    jobs,
    initialDataLoaded,
    dataError,
    refreshAll,
    upsertJob,
    showToast,
  } = useHub();
  const { navigate } = useRouter();

  const [selectedPrinterId, setSelectedPrinterId] = useState<string>(
    preselectPrinterId ?? "",
  );
  const [pickedFile, setPickedFile] = useState<File | null>(null);
  const [validating, setValidating] = useState(false);
  const [validationEntry, setValidationEntry] = useState<{
    printerId: string;
    file: File;
    data: ValidateUploadResponse;
  } | null>(null);
  const [validationRevision, setValidationRevision] = useState(0);
  const [validationRequestError, setValidationRequestError] = useState<
    string | null
  >(null);
  const [confirmWarnings, setConfirmWarnings] = useState(false);
  const [duplicateConflict, setDuplicateConflict] = useState(false);
  const [allowDuplicate, setAllowDuplicate] = useState(false);
  const [bedExpired, setBedExpired] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [bedModalOpen, setBedModalOpen] = useState(false);

  const appliedPreselectRef = useRef<string | undefined>(undefined);
  const startingRef = useRef(false);
  const startAbortRef = useRef<AbortController | null>(null);
  const bedExpiredAtRef = useRef<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startAbortRef.current?.abort();
      startAbortRef.current = null;
    };
  }, []);

  // Apply URL preselection once per distinct preselectPrinterId once printers are loaded
  useEffect(() => {
    if (
      preselectPrinterId &&
      appliedPreselectRef.current !== preselectPrinterId &&
      printers.some((p) => p.profile.id === preselectPrinterId)
    ) {
      appliedPreselectRef.current = preselectPrinterId;
      setSelectedPrinterId(preselectPrinterId);
    }
  }, [printers, preselectPrinterId]);

  // Fallback to first printer if current selection is empty or was deleted
  useEffect(() => {
    if (
      printers.length > 0 &&
      !printers.some((p) => p.profile.id === selectedPrinterId)
    ) {
      setSelectedPrinterId(printers[0]!.profile.id);
    }
  }, [printers, selectedPrinterId]);

  const targetIndex = printers.findIndex(
    (p) => p.profile.id === selectedPrinterId,
  );
  const targetPrinter: PrinterWithStatus | undefined =
    targetIndex >= 0 ? printers[targetIndex] : undefined;
  const targetBay = String(Math.max(1, targetIndex + 1)).padStart(2, "0");

  // Bind validation result strictly to the active (printerId, file) pair so switching
  // printers never flashes a stale verdict from the previous machine.
  const validationResult: ValidateUploadResponse | null =
    validationEntry &&
    pickedFile &&
    validationEntry.printerId === selectedPrinterId &&
    validationEntry.file === pickedFile
      ? validationEntry.data
      : null;

  // Treat the single render frame between switching targetPrinter/pickedFile and the
  // validation useEffect starting as pending (prevents flashing INTERNAL_ERROR).
  const isValidationPending =
    validating ||
    (Boolean(pickedFile) &&
      Boolean(selectedPrinterId) &&
      validationResult === null &&
      validationRequestError === null);

  const targetLimitsFingerprint = targetPrinter
    ? `${targetPrinter.profile.model}|${targetPrinter.profile.bedX}|${targetPrinter.profile.bedY}|${targetPrinter.profile.bedZ}|${targetPrinter.profile.maxNozzleTemp}|${targetPrinter.profile.maxBedTemp}`
    : "";

  // Clear bedExpired automatically if another tab/operator confirms the bed via WebSocket.
  useEffect(() => {
    if (
      bedExpired &&
      targetPrinter?.profile.bedState === "clear_confirmed" &&
      targetPrinter.profile.bedConfirmedAt !== null &&
      targetPrinter.profile.bedConfirmedAt !== bedExpiredAtRef.current
    ) {
      setBedExpired(false);
      setStartError(null);
    }
  }, [
    bedExpired,
    targetPrinter?.profile.bedState,
    targetPrinter?.profile.bedConfirmedAt,
  ]);

  // Re-validate on server whenever picked file, target printer, or printer physical limits change
  useEffect(() => {
    if (!pickedFile || !selectedPrinterId) {
      setValidationEntry(null);
      setValidationRequestError(null);
      setValidating(false);
      return;
    }

    const controller = new AbortController();
    const validatingPrinterId = selectedPrinterId;
    const validatingFile = pickedFile;
    setValidationEntry(null);
    setValidating(true);
    setValidationRequestError(null);
    setConfirmWarnings(false);
    setDuplicateConflict(false);
    setAllowDuplicate(false);
    setBedExpired(false);
    setStartError(null);

    hubApi
      .validateGcode(validatingPrinterId, validatingFile, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setValidationEntry({
          printerId: validatingPrinterId,
          file: validatingFile,
          data: res,
        });
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setValidationEntry(null);
        setValidationRequestError(
          err instanceof HubApiError
            ? err.userMessage
            : STRINGS.errors.NETWORK_ERROR,
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setValidating(false);
        }
      });

    return () => controller.abort();
  }, [pickedFile, selectedPrinterId, targetLimitsFingerprint, validationRevision]);

  const handleFilePicked = (file: File | undefined) => {
    if (!file || startingRef.current) return;
    if (!VALID_GCODE_EXT.test(file.name)) {
      showToast(STRINGS.upload.invalidExtension, "err");
      return;
    }
    setPickedFile(file);
  };

  const alternativePrinter = useMemo(
    () => findAlternativePrinter(validationResult, targetPrinter, printers),
    [validationResult, targetPrinter, printers],
  );

  const handleStartPrint = async () => {
    if (!pickedFile || !targetPrinter || startingRef.current) return;
    startingRef.current = true;
    const controller = new AbortController();
    startAbortRef.current = controller;
    setStarting(true);
    setStartError(null);
    try {
      const result = await hubApi.startPrint(
        targetPrinter.profile.id,
        pickedFile,
        {
          confirmWarnings,
          allowDuplicate,
          signal: controller.signal,
        },
      );
      if (!mountedRef.current || controller.signal.aborted) return;
      upsertJob(result.job);
      showToast(
        STRINGS.upload.startedToast(result.job.filename, targetPrinter.profile.name),
      );
      navigate({ name: "printer-detail", printerId: targetPrinter.profile.id });
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      if (err instanceof HubApiError) {
        if (err.code === "GCODE_DUPLICATE_RECENT") {
          setDuplicateConflict(true);
        }
        if (
          err.code === "BED_CONFIRMATION_EXPIRED" ||
          err.code === "BED_NOT_CONFIRMED"
        ) {
          bedExpiredAtRef.current = targetPrinter.profile.bedConfirmedAt;
          setBedExpired(true);
        }
        if (err.statusCode === 422 || err.code === "GCODE_MODEL_UNKNOWN") {
          // Printer limits or model changed concurrently: refresh validation report.
          setValidationRevision((r) => r + 1);
        }
        setStartError(err.userMessage);
      } else {
        setStartError(STRINGS.errors.NETWORK_ERROR);
      }
    } finally {
      if (startAbortRef.current === controller) {
        startAbortRef.current = null;
      }
      startingRef.current = false;
      if (mountedRef.current) {
        setStarting(false);
      }
    }
  };

  const latestTargetJob = targetPrinter
    ? jobs.find((j) => j.printerId === targetPrinter.profile.id)
    : undefined;

  return (
    <div className="panel-inner">
      <div className="ph">
        <h1>{STRINGS.upload.title}</h1>
        <p>{STRINGS.upload.subtitle}</p>
      </div>

      <div className="up">
        <div className="card up-left">
          <GcodeDropzone
            pickedFile={pickedFile}
            disabled={starting}
            onFilePicked={handleFilePicked}
            onClearFile={() => {
              setPickedFile(null);
              setValidationEntry(null);
            }}
          />

          <TargetPrinterPicker
            printers={printers}
            selectedPrinterId={selectedPrinterId}
            validationResult={validationResult}
            disabled={starting}
            onSelect={setSelectedPrinterId}
          />
        </div>

        <div className="card report-card">
          <ValidationReportCard
            pickedFile={pickedFile}
            validating={isValidationPending}
            printersCount={printers.length}
            initialDataLoaded={initialDataLoaded}
            dataError={dataError}
            onRetryData={() => void refreshAll().catch(() => undefined)}
            validationRequestError={validationRequestError}
            onRetryValidation={() => setValidationRevision((r) => r + 1)}
            validationResult={validationResult}
            targetPrinter={targetPrinter}
            alternativePrinter={alternativePrinter}
            confirmWarnings={confirmWarnings}
            onConfirmWarningsChange={setConfirmWarnings}
            duplicateConflict={duplicateConflict}
            allowDuplicate={allowDuplicate}
            onAllowDuplicateChange={setAllowDuplicate}
            bedExpired={bedExpired}
            starting={starting}
            startError={startError}
            onSelectPrinter={setSelectedPrinterId}
            onOpenBedModal={() => setBedModalOpen(true)}
            onStartPrint={() => void handleStartPrint()}
          />
        </div>
      </div>

      <BedConfirmModal
        printer={bedModalOpen && targetPrinter ? targetPrinter : null}
        bayIndex={targetBay}
        lastJob={latestTargetJob}
        onClose={() => setBedModalOpen(false)}
        onConfirmed={() => {
          setBedExpired(false);
          setStartError(null);
        }}
      />
    </div>
  );
}
