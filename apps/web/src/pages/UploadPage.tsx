import { useEffect, useMemo, useRef, useState } from "react";
import {
  isAdminRole,
  type EventCursor,
  type GcodeMultiAnalyzeResponse,
  type QueueTargetScope,
} from "@lapin/shared";
import { hubApi } from "../api/client.js";
import { HubApiError, type PrinterWithStatus } from "../api/types.js";
import { BedConfirmModal } from "../components/BedConfirmModal.js";
import { Icon } from "../components/Icon.js";
import { useHub } from "../context/HubContext.js";
import { shouldPreferQueueSnapshotOverAnalysis } from "../core/queue-view-model.js";
import { useRouter } from "../lib/router.js";
import { STRINGS } from "../strings/pt-br.js";
import { GcodeDropzone } from "./upload/GcodeDropzone.js";
import {
  analysisToShow,
  leavesDoubt,
  mustPickAgain,
  PickedFileSender,
  previewProblemAfter,
  previewProblemWhenGone,
  refusesTheFile,
  sendErrorMessage,
  type PreviewProblem,
} from "./upload/picked-file-sender.js";
import { TargetPrinterPicker } from "./upload/TargetPrinterPicker.js";
import {
  findAlternativePrinter,
  findOutdatedPrinters,
  printerLimitsKey,
  VALID_GCODE_EXT,
  type AnalyzedLimits,
} from "./upload/upload-view-model.js";
import {
  ValidationReportCard,
  type UploadSubmitMode,
} from "./upload/ValidationReportCard.js";

export function UploadPage({
  preselectPrinterId,
}: {
  preselectPrinterId?: string | undefined;
}) {
  const {
    user,
    printers,
    jobs,
    queueSnapshot,
    queueLoaded,
    queueLoading,
    queueError,
    queueReceivedAtMs,
    queueCursor,
    bedClockMs,
    initialDataLoaded,
    dataError,
    refreshAll,
    refreshQueue,
    openQueueDrawer,
    upsertJob,
    showToast,
  } = useHub();
  const { navigate } = useRouter();
  const isAdmin = isAdminRole(user?.role);

  const [selectedPrinterId, setSelectedPrinterId] = useState<string>(
    preselectPrinterId ?? "",
  );
  const [pickedFile, setPickedFile] = useState<File | null>(null);
  const [validating, setValidating] = useState(false);
  const [analysisEntry, setAnalysisEntry] = useState<{
    file: File;
    data: GcodeMultiAnalyzeResponse;
    limits: AnalyzedLimits;
    cursor: EventCursor | null;
    receivedAtMs: number;
  } | null>(null);
  const [validationRevision, setValidationRevision] = useState(0);
  const [validationRequestError, setValidationRequestError] = useState<
    string | null
  >(null);

  const [submitMode, setSubmitMode] = useState<UploadSubmitMode>("print");
  const [targetScope, setTargetScope] = useState<QueueTargetScope>("model");
  const [copies, setCopies] = useState<number>(1);
  const [note, setNote] = useState<string>("");
  const [overrideQueue, setOverrideQueue] = useState(false);
  const [confirmWarnings, setConfirmWarnings] = useState(false);
  const [duplicateConflict, setDuplicateConflict] = useState(false);
  const [allowDuplicate, setAllowDuplicate] = useState(false);
  const [bedExpired, setBedExpired] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startFailure, setStartFailure] = useState<{
    message: string | null;
    printerId: string;
  } | null>(null);
  const [previewProblem, setPreviewProblem] = useState<PreviewProblem | null>(null);
  const [bedModalOpen, setBedModalOpen] = useState(false);

  const appliedPreselectRef = useRef<string | undefined>(undefined);
  const userPinnedPrinterRef = useRef<boolean>(Boolean(preselectPrinterId));
  const selectedPrinterIdRef = useRef<string>(preselectPrinterId ?? "");
  selectedPrinterIdRef.current = selectedPrinterId;
  const stagedUploadIdRef = useRef<string | null>(null);
  const senderRef = useRef(new PickedFileSender());
  const startingRef = useRef(false);
  const startAbortRef = useRef<AbortController | null>(null);
  const bedExpiredAtRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const previewProblemRef = useRef(previewProblem);
  previewProblemRef.current = previewProblem;

  const releaseActiveStaging = () => {
    const id = stagedUploadIdRef.current;
    if (!id) return;
    stagedUploadIdRef.current = null;
    void hubApi.releaseStagedUpload(id).catch(() => undefined);
  };

  useEffect(() => {
    mountedRef.current = true;
    const handlePageHide = () => {
      const id = stagedUploadIdRef.current;
      releaseActiveStaging();
      if (!id) return;
      // The browser may bring this page back. Its file had a preview, so it must not be sent whole.
      stagedUploadIdRef.current = id;
      // What failed before may ask for something that no longer helps.
      if (!mustPickAgain(previewProblemRef.current)) setStartFailure(null);
      setPreviewProblem(previewProblemWhenGone);
    };
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      mountedRef.current = false;
      startAbortRef.current?.abort();
      startAbortRef.current = null;
      releaseActiveStaging();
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
      userPinnedPrinterRef.current = true;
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

  // Re-analyze only if physical/model profile of any registered printer changes
  const printersLimitsFingerprint = useMemo(
    () =>
      printers.map(({ profile }) => `${profile.id}|${printerLimitsKey(profile)}`).join(";"),
    [printers],
  );
  const latestAnalysisKey =
    printers.length === 0 ? "" : `${validationRevision};${printersLimitsFingerprint}`;
  const analysisKeyRef = useRef(latestAnalysisKey);
  const analysisKey = analysisToShow(
    latestAnalysisKey,
    analysisKeyRef.current,
    starting,
    previewProblem,
  );
  analysisKeyRef.current = analysisKey;

  // Bind analysis strictly to the active picked file so changing files never flashes stale data
  const activeAnalysisEntry =
    analysisEntry && pickedFile && analysisEntry.file === pickedFile
      ? analysisEntry
      : null;
  const analysis: GcodeMultiAnalyzeResponse | null =
    activeAnalysisEntry?.data ?? null;
  const analyzedLimits = activeAnalysisEntry?.limits ?? null;
  const outdatedPrinterIds = useMemo(
    () =>
      analyzedLimits
        ? findOutdatedPrinters(analyzedLimits, printers)
        : new Set<string>(),
    [analyzedLimits, printers],
  );
  const reportOutdated = outdatedPrinterIds.has(selectedPrinterId);

  const preferLiveQueueSnapshot = shouldPreferQueueSnapshotOverAnalysis({
    queueLoaded,
    queueSnapshot: queueLoaded ? queueSnapshot : null,
    queueError,
    queueCursor,
    queueReceivedAtMs,
    analysisCursor: activeAnalysisEntry?.cursor ?? null,
    analysisReceivedAtMs: activeAnalysisEntry?.receivedAtMs ?? null,
  });
  const effectiveQueueSnapshot = preferLiveQueueSnapshot ? queueSnapshot : null;
  const effectiveQueueLoaded = preferLiveQueueSnapshot;

  const activeMatch = useMemo(() => {
    if (!analysis || !selectedPrinterId) return null;
    return (
      analysis.matches.find((m) => m.printerId === selectedPrinterId) ?? null
    );
  }, [analysis, selectedPrinterId]);

  const isValidationPending =
    validating ||
    (Boolean(pickedFile) &&
      printers.length > 0 &&
      analysis === null &&
      validationRequestError === null);

  // Clear bedExpired automatically if another tab/operator confirms the bed via WebSocket.
  useEffect(() => {
    if (
      bedExpired &&
      targetPrinter?.profile.bedState === "clear_confirmed" &&
      targetPrinter.profile.bedConfirmedAt !== null &&
      targetPrinter.profile.bedConfirmedAt !== bedExpiredAtRef.current
    ) {
      setBedExpired(false);
      setStartFailure(null);
    }
  }, [
    bedExpired,
    targetPrinter?.profile.bedState,
    targetPrinter?.profile.bedConfirmedAt,
  ]);

  // Single-upload multi-printer analysis + ephemeral staging whenever file or printer limits change
  useEffect(() => {
    if (!pickedFile || analysisKey === "") {
      setAnalysisEntry(null);
      setValidationRequestError(null);
      setValidating(false);
      return;
    }

    const controller = new AbortController();
    const validatingFile = pickedFile;
    const limits = Object.fromEntries(
      printers.map(({ profile }) => [profile.id, printerLimitsKey(profile)]),
    );
    const prevStagedId = stagedUploadIdRef.current;
    stagedUploadIdRef.current = null;

    setAnalysisEntry(null);
    setValidating(true);
    setValidationRequestError(null);
    setConfirmWarnings(false);
    setOverrideQueue(false);

    hubApi
      .analyzeGcodeMultiWithCursor(validatingFile, {
        ...(prevStagedId ? { replaceStagedId: prevStagedId } : {}),
        signal: controller.signal,
      })
      .then(({ analysis: res, cursor }) => {
        if (controller.signal.aborted || !mountedRef.current) {
          // Avoid leaking a staged slot if the response raced with abort/file swap/unmount
          if (res.stagedUploadId) {
            void hubApi
              .releaseStagedUpload(res.stagedUploadId)
              .catch(() => undefined);
          }
          return;
        }
        stagedUploadIdRef.current = res.stagedUploadId;
        setAnalysisEntry({
          file: validatingFile,
          data: res,
          limits,
          cursor,
          receivedAtMs: Date.now(),
        });

        let chosenPrinterId = selectedPrinterIdRef.current;
        if (!userPinnedPrinterRef.current && res.recommendedPrinterId) {
          chosenPrinterId = res.recommendedPrinterId;
          setSelectedPrinterId(res.recommendedPrinterId);
        }

        const chosenMatch =
          res.matches.find((m) => m.printerId === chosenPrinterId) ?? null;

        if (userPinnedPrinterRef.current && chosenMatch) {
          if (
            chosenMatch.compatible &&
            (chosenMatch.availability === "ready_now" ||
              chosenMatch.availability === "needs_bed_confirm" ||
              chosenMatch.availability === "bed_expired") &&
            chosenMatch.queueLengthAhead === 0
          ) {
            setSubmitMode("print");
          } else if (chosenMatch.compatible) {
            setSubmitMode("queue");
          } else {
            setSubmitMode("print");
          }
          setTargetScope(res.detectedModel !== null ? "model" : "printer");
        } else if (res.recommendedMode === "enqueue_model") {
          setSubmitMode("queue");
          setTargetScope("model");
        } else if (res.recommendedMode === "enqueue_printer") {
          setSubmitMode("queue");
          setTargetScope("printer");
        } else {
          setSubmitMode("print");
          setTargetScope(res.detectedModel !== null ? "model" : "printer");
        }
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setAnalysisEntry(null);
        setValidationRequestError(
          err instanceof HubApiError
            ? err.userMessage
            : STRINGS.errors.NETWORK_ERROR,
        );
      })
      .finally(() => {
        if (!controller.signal.aborted && mountedRef.current) {
          setValidating(false);
        }
      });

    return () => controller.abort();
  }, [pickedFile, analysisKey]);

  const handleSelectPrinter = (printerId: string) => {
    userPinnedPrinterRef.current = true;
    setSelectedPrinterId(printerId);
    setConfirmWarnings(false);
    setDuplicateConflict(false);
    setAllowDuplicate(false);
    setOverrideQueue(false);
    setBedExpired(false);
    // Once the file must be picked again, the refusal stays with the printer that it is about.
    if (!mustPickAgain(previewProblem)) setStartFailure(null);
  };

  const handleFilePicked = (file: File | undefined) => {
    if (!file || startingRef.current) return;
    if (!VALID_GCODE_EXT.test(file.name)) {
      showToast(STRINGS.upload.invalidExtension, "err");
      return;
    }
    senderRef.current.reset();
    setPreviewProblem(null);
    setStartFailure(null);
    setDuplicateConflict(false);
    setAllowDuplicate(false);
    setBedExpired(false);
    setCopies(1);
    setNote("");
    setPickedFile(file);
  };

  const handleClearFile = () => {
    if (startingRef.current) return;
    releaseActiveStaging();
    setPickedFile(null);
    setAnalysisEntry(null);
    setValidationRequestError(null);
    setStartFailure(null);
    setDuplicateConflict(false);
    setAllowDuplicate(false);
    setOverrideQueue(false);
    setConfirmWarnings(false);
    setBedExpired(false);
  };

  /** Warnings read for a printer say nothing about it after it changes. */
  const warningsConfirmed = confirmWarnings && !reportOutdated;

  const alternativePrinter = useMemo(
    () =>
      findAlternativePrinter(
        analysis,
        activeMatch?.validation ?? null,
        targetPrinter,
        printers,
        outdatedPrinterIds,
      ),
    [analysis, activeMatch, targetPrinter, printers, outdatedPrinterIds],
  );

  /** The Hub refused what the analysis allowed on this printer, so that result no longer counts. */
  const dropRefusedResult = (printerId: string) => {
    setAnalysisEntry(
      (entry) => entry && { ...entry, limits: { ...entry.limits, [printerId]: "" } },
    );
    setValidationRevision((r) => r + 1);
    if (previewProblem === null) {
      // The new analysis shows why.
      setStartFailure(null);
    } else {
      // Nothing is analyzed until the next pick, so the refusal stays.
      void refreshAll().catch(() => undefined);
    }
  };

  const handleStartPrint = async () => {
    if (!pickedFile || !targetPrinter || startingRef.current) return;
    startingRef.current = true;
    const controller = new AbortController();
    startAbortRef.current = controller;
    const stagedUploadId = stagedUploadIdRef.current;
    setStarting(true);
    setStartFailure(null);

    try {
      const options = {
        confirmWarnings: warningsConfirmed,
        allowDuplicate,
        overrideQueue: Boolean(isAdmin && overrideQueue),
      };
      const result = await senderRef.current.send({
        stagedUploadId,
        sendStaged: (id) =>
          hubApi.startStagedPrint(
            targetPrinter.profile.id,
            { stagedUploadId: id, ...options },
            controller.signal,
          ),
        sendFile: () =>
          hubApi.startPrint(targetPrinter.profile.id, pickedFile, {
            ...options,
            signal: controller.signal,
          }),
      });
      stagedUploadIdRef.current = null;

      if (!mountedRef.current || controller.signal.aborted) return;
      upsertJob(result.job);
      void refreshQueue().catch(() => undefined);
      showToast(
        STRINGS.upload.startedToast(
          result.job.filename,
          targetPrinter.profile.name,
        ),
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
      setPreviewProblem((problem) =>
        previewProblemAfter(err, problem, stagedUploadId !== null),
      );
      setStartFailure({
        message: sendErrorMessage(err, STRINGS.upload.startUnconfirmed),
        printerId: targetPrinter.profile.id,
      });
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
      }
      if (refusesTheFile(err)) dropRefusedResult(targetPrinter.profile.id);
      if (leavesDoubt(err) || (err instanceof HubApiError && err.statusCode >= 500)) {
        // Ambiguous failure: refresh real printer state so the user can verify whether
        // the first request took effect before taking any manual action.
        void refreshAll().catch(() => undefined);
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

  const handleEnqueue = async () => {
    if (!pickedFile || !analysis || !targetPrinter || startingRef.current) return;
    startingRef.current = true;
    const controller = new AbortController();
    startAbortRef.current = controller;
    const stagedUploadId = stagedUploadIdRef.current;
    setStarting(true);
    setStartFailure(null);

    const effectiveScope: QueueTargetScope =
      analysis.detectedModel !== null ? targetScope : "printer";
    const effectivePrinterId =
      effectiveScope === "printer" ? targetPrinter.profile.id : null;
    const trimmedNote = note.trim() || null;

    try {
      const options = {
        targetScope: effectiveScope,
        copies,
        confirmWarnings: warningsConfirmed,
      };
      const createdItems = await senderRef.current.send({
        stagedUploadId,
        sendStaged: (id) =>
          hubApi.enqueueStaged(
            {
              stagedUploadId: id,
              ...options,
              ...(effectivePrinterId ? { targetPrinterId: effectivePrinterId } : {}),
              ...(trimmedNote ? { note: trimmedNote } : {}),
            },
            controller.signal,
          ),
        sendFile: () =>
          hubApi.enqueueMultipart(pickedFile, {
            ...options,
            targetPrinterId: effectivePrinterId,
            note: trimmedNote,
            signal: controller.signal,
          }),
      });
      stagedUploadIdRef.current = null;

      if (!mountedRef.current || controller.signal.aborted) return;
      const targetModelKey = createdItems[0]?.targetModel ?? null;
      const filename = createdItems[0]?.filename ?? pickedFile.name;
      setPickedFile(null);
      setAnalysisEntry(null);
      setCopies(1);
      setNote("");
      setConfirmWarnings(false);
      setStartFailure(null);
      void refreshQueue().catch(() => undefined);
      showToast(STRINGS.upload.enqueuedToast(filename, createdItems.length));
      openQueueDrawer(targetModelKey);
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === "AbortError")
      ) {
        return;
      }
      setPreviewProblem((problem) =>
        previewProblemAfter(err, problem, stagedUploadId !== null),
      );
      setStartFailure({
        message: sendErrorMessage(err, STRINGS.upload.enqueueUnconfirmed),
        printerId: targetPrinter.profile.id,
      });
      if (refusesTheFile(err)) dropRefusedResult(targetPrinter.profile.id);
      if (leavesDoubt(err)) {
        // The person has to check the queue and the printers, so show both as they are now.
        void refreshAll().catch(() => undefined);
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

      {queueError !== null && (
        <div className="dash-queue-alert" role="alert">
          <div className="dash-queue-alert-copy">
            <Icon name="alert" size="sm" />
            <div>
              <strong>{STRINGS.upload.queueSyncStaleTitle}</strong>
              <span>{STRINGS.upload.queueSyncStaleDesc(queueLoaded)}</span>
            </div>
          </div>
          <button
            type="button"
            className="btn sec sm"
            disabled={queueLoading}
            onClick={() => void refreshQueue()}
          >
            <Icon name="refresh" size="sm" />
            {STRINGS.upload.refreshQueueBtn}
          </button>
        </div>
      )}

      <div className="up">
        <div className="card up-left">
          <GcodeDropzone
            pickedFile={pickedFile}
            disabled={starting}
            onFilePicked={handleFilePicked}
            onClearFile={handleClearFile}
          />

          <TargetPrinterPicker
            printers={printers}
            selectedPrinterId={selectedPrinterId}
            analysis={analysis}
            outdatedPrinterIds={outdatedPrinterIds}
            queueSnapshot={effectiveQueueSnapshot}
            nowMs={bedClockMs}
            disabled={starting}
            onSelect={handleSelectPrinter}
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
            analysis={analysis}
            activeMatch={activeMatch}
            reportOutdated={reportOutdated}
            queueSnapshot={effectiveQueueSnapshot}
            queueLoaded={effectiveQueueLoaded}
            nowMs={bedClockMs}
            isAdmin={isAdmin}
            targetPrinter={targetPrinter}
            alternativePrinter={alternativePrinter}
            submitMode={submitMode}
            onSubmitModeChange={(mode) => {
              setSubmitMode(mode);
              setStartFailure(null);
            }}
            targetScope={targetScope}
            onTargetScopeChange={setTargetScope}
            copies={copies}
            onCopiesChange={setCopies}
            note={note}
            onNoteChange={setNote}
            overrideQueue={overrideQueue}
            onOverrideQueueChange={setOverrideQueue}
            confirmWarnings={confirmWarnings}
            onConfirmWarningsChange={setConfirmWarnings}
            duplicateConflict={duplicateConflict}
            allowDuplicate={allowDuplicate}
            onAllowDuplicateChange={setAllowDuplicate}
            bedExpired={bedExpired}
            starting={starting}
            startError={
              startFailure?.printerId === selectedPrinterId ? startFailure.message : null
            }
            previewProblem={previewProblem}
            onSelectPrinter={handleSelectPrinter}
            onOpenBedModal={() => setBedModalOpen(true)}
            onStartPrint={() => void handleStartPrint()}
            onEnqueue={() => void handleEnqueue()}
          />
        </div>
      </div>

      <BedConfirmModal
        printer={bedModalOpen && targetPrinter ? targetPrinter : null}
        bayIndex={targetBay}
        lastJob={latestTargetJob}
        allowStartNextFromQueue={false}
        onClose={() => setBedModalOpen(false)}
        onConfirmed={() => {
          setBedExpired(false);
          setStartFailure(null);
        }}
      />
    </div>
  );
}
