import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import { hubApi } from "../api/client.js";
import {
  HubApiError,
  type PrinterWithStatus,
  type ValidateUploadResponse,
} from "../api/types.js";
import { BedConfirmModal } from "../components/BedConfirmModal.js";
import { BedFootprintSvg } from "../components/BedFootprintSvg.js";
import { Icon } from "../components/Icon.js";
import { useHub } from "../context/HubContext.js";
import {
  computeBedFootprint,
  formatDuration,
  formatFileSize,
  formatRelativeDateTime,
  resolveBedPlan,
  selectPartBounds,
} from "../core/formatters.js";
import {
  canStartNewPrint,
  isPrinterBusy,
} from "../core/printer-view-model.js";
import { useRouter } from "../lib/router.js";
import { formatErrorCodeMessage, STRINGS } from "../strings/pt-br.js";

const VALID_GCODE_EXT = /\.(gcode|gco|g)$/i;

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
  const [dragging, setDragging] = useState(false);
  const [validating, setValidating] = useState(false);
  const [validationResult, setValidationResult] =
    useState<ValidateUploadResponse | null>(null);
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

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const appliedPreselectRef = useRef<string | undefined>(undefined);
  const startingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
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

  // Re-validate on server whenever picked file or target printer changes
  useEffect(() => {
    if (!pickedFile || !selectedPrinterId) {
      setValidationResult(null);
      setValidationRequestError(null);
      setValidating(false);
      return;
    }

    const controller = new AbortController();
    setValidationResult(null);
    setValidating(true);
    setValidationRequestError(null);
    setConfirmWarnings(false);
    setDuplicateConflict(false);
    setAllowDuplicate(false);
    setBedExpired(false);
    setStartError(null);

    hubApi
      .validateGcode(selectedPrinterId, pickedFile, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setValidationResult(res);
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setValidationResult(null);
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
  }, [pickedFile, selectedPrinterId]);

  const handleFilePicked = (file: File | undefined) => {
    if (!file || startingRef.current) return;
    if (!VALID_GCODE_EXT.test(file.name)) {
      showToast(STRINGS.upload.invalidExtension, "err");
      return;
    }
    setPickedFile(file);
  };

  const handleDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setDragging(false);
    if (startingRef.current) return;
    handleFilePicked(e.dataTransfer.files?.[0]);
  };

  const handleTargetKeyDown = (
    e: KeyboardEvent<HTMLDivElement>,
  ) => {
    if (printers.length <= 1 || startingRef.current) return;
    const delta =
      e.key === "ArrowDown" || e.key === "ArrowRight"
        ? 1
        : e.key === "ArrowUp" || e.key === "ArrowLeft"
          ? -1
          : 0;
    if (!delta) return;
    e.preventDefault();
    const nextIdx = (targetIndex + delta + printers.length) % printers.length;
    const nextPrinter = printers[nextIdx];
    if (nextPrinter) {
      setSelectedPrinterId(nextPrinter.profile.id);
      radioRefs.current[nextIdx]?.focus();
    }
  };

  // Suggest alternative printer only when failure is printer-specific (not binary/empty/truncated)
  const alternativePrinter = useMemo(() => {
    if (!validationResult || validationResult.validation.ok || !targetPrinter) {
      return null;
    }
    const hasIntegrityFailure = validationResult.validation.errors.some(
      (e) =>
        e.code === "GCODE_EMPTY" ||
        e.code === "GCODE_BINARY_UNSUPPORTED" ||
        e.code === "GCODE_NO_MOVEMENT" ||
        e.code === "GCODE_TRUNCATED" ||
        e.code === "GCODE_DANGEROUS_COMMAND",
    );
    if (hasIntegrityFailure) {
      return null;
    }
    const meta = validationResult.validation.metadata;
    return (
      printers.find((candidate) => {
        if (candidate.profile.id === targetPrinter.profile.id) return false;
        const fp = computeBedFootprint(
          meta.bounds,
          candidate.profile.bedX,
          candidate.profile.bedY,
          candidate.profile.bedZ,
        );
        const tempOk =
          (meta.maxNozzleTemp === null ||
            meta.maxNozzleTemp <= candidate.profile.maxNozzleTemp) &&
          (meta.maxBedTemp === null ||
            meta.maxBedTemp <= candidate.profile.maxBedTemp);
        const modelMatches =
          !meta.printerModel ||
          normalizeModelKey(candidate.profile.model) ===
            normalizeModelKey(meta.printerModel);
        return fp.fits && tempOk && modelMatches;
      }) ?? null
    );
  }, [validationResult, targetPrinter, printers]);

  const handleStartPrint = async () => {
    if (!pickedFile || !targetPrinter || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setStartError(null);
    try {
      const result = await hubApi.startPrint(
        targetPrinter.profile.id,
        pickedFile,
        {
          confirmWarnings,
          allowDuplicate,
        },
      );
      if (!mountedRef.current) return;
      upsertJob(result.job);
      showToast(
        STRINGS.upload.startedToast(result.job.filename, targetPrinter.profile.name),
      );
      navigate({ name: "printer-detail", printerId: targetPrinter.profile.id });
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof HubApiError) {
        if (err.code === "GCODE_DUPLICATE_RECENT") {
          setDuplicateConflict(true);
        }
        if (
          err.code === "BED_CONFIRMATION_EXPIRED" ||
          err.code === "BED_NOT_CONFIRMED"
        ) {
          setBedExpired(true);
        }
        setStartError(err.userMessage);
      } else {
        setStartError(STRINGS.errors.NETWORK_ERROR);
      }
    } finally {
      startingRef.current = false;
      if (mountedRef.current) {
        setStarting(false);
      }
    }
  };

  const renderPrinterStatusHint = (item: PrinterWithStatus) => {
    const { profile, status } = item;
    if (status.state === "offline" || status.state === "error") {
      return {
        text: STRINGS.upload.targetUnavailable(
          STRINGS.labels.operationalState[status.state],
        ),
        cls: "st-err",
        tag: { cls: "err", label: STRINGS.upload.matchTags.unavailable },
      };
    }
    if (profile.maintenanceMode) {
      return {
        text: STRINGS.upload.targetMaintenance,
        cls: "st-warn",
        tag: { cls: "warn", label: STRINGS.upload.matchTags.unavailable },
      };
    }
    if (isPrinterBusy(status)) {
      return {
        text: STRINGS.upload.targetBusy(
          STRINGS.labels.operationalState[status.state],
          Math.round(status.progress * 100),
        ),
        cls: "st-run",
        tag: { cls: "idle", label: STRINGS.upload.matchTags.busy },
      };
    }
    if (profile.bedState !== "clear_confirmed") {
      return {
        text: STRINGS.upload.targetBedConfirm(
          STRINGS.labels.bedState[profile.bedState],
        ),
        cls: "st-warn",
        tag: { cls: "warn", label: STRINGS.upload.matchTags.unlock },
      };
    }
    return {
      text: STRINGS.upload.targetBedReady,
      cls: "st-ok",
      tag: { cls: "ok", label: STRINGS.upload.matchTags.compatible },
    };
  };

  const latestTargetJob = targetPrinter
    ? jobs.find((j) => j.printerId === targetPrinter.profile.id)
    : undefined;

  const renderValidationReport = () => {
    if (!pickedFile) {
      return (
        <div className="rep-empty">
          <div className="add-ic">
            <Icon name="upload" />
          </div>
          <h2>{STRINGS.upload.emptyTitle}</h2>
          <p>{STRINGS.upload.emptyDesc}</p>
        </div>
      );
    }

    if (validating) {
      return (
        <div className="rep-empty">
          <div className="add-ic">
            <Icon name="refresh" className="spin-once" />
          </div>
          <h2>{STRINGS.upload.validatingTitle}</h2>
          <p>{STRINGS.upload.validatingDesc}</p>
        </div>
      );
    }

    if (printers.length === 0) {
      if (!initialDataLoaded && dataError) {
        return (
          <div className="rep-empty" role="alert">
            <h2>{STRINGS.dashboard.loadErrorTitle}</h2>
            <p>
              {STRINGS.dashboard.loadErrorDesc} ({dataError})
            </p>
            <button
              type="button"
              className="btn pri sm"
              onClick={() => void refreshAll().catch(() => undefined)}
            >
              <Icon name="refresh" size="sm" />
              {STRINGS.dashboard.retryBtn}
            </button>
          </div>
        );
      }
      return (
        <div className="rep-empty">
          <div className="add-ic">
            <Icon name="printer" />
          </div>
          <h2>{STRINGS.upload.noPrintersTitle}</h2>
          <p>{STRINGS.upload.noPrintersDesc}</p>
        </div>
      );
    }

    if (validationRequestError || !validationResult || !targetPrinter) {
      return (
        <div className="rep-empty">
          <div className="alert-box err" role="alert">
            <Icon name="alert" size="sm" />
            <span>{validationRequestError ?? STRINGS.errors.INTERNAL_ERROR}</span>
          </div>
        </div>
      );
    }

    const { validation } = validationResult;
    const { metadata, errors, warnings } = validation;
    const { profile, status } = targetPrinter;
    const partBounds = selectPartBounds(metadata);
    const bedPlan = resolveBedPlan(
      metadata,
      profile.bedX,
      profile.bedY,
      profile.bedZ,
    );
    const fp = computeBedFootprint(
      partBounds,
      profile.bedX,
      profile.bedY,
      profile.bedZ,
    );

    const integrityErrs = errors.filter(
      (e) =>
        e.code === "GCODE_EMPTY" ||
        e.code === "GCODE_BINARY_UNSUPPORTED" ||
        e.code === "GCODE_NO_MOVEMENT" ||
        e.code === "GCODE_TRUNCATED",
    );
    const tempErrs = errors.filter((e) => e.code === "GCODE_TEMP_EXCEEDED");
    const boundsErrs = errors.filter((e) => e.code === "GCODE_BOUNDS_EXCEEDED");
    const mismatchErr = errors.find((e) => e.code === "GCODE_PRINTER_MISMATCH");
    const modelWarn = warnings.find((w) => w.code === "GCODE_MODEL_UNKNOWN");

    const coveredCodes = new Set<string>([
      "GCODE_EMPTY",
      "GCODE_BINARY_UNSUPPORTED",
      "GCODE_NO_MOVEMENT",
      "GCODE_TRUNCATED",
      "GCODE_TEMP_EXCEEDED",
      "GCODE_BOUNDS_EXCEEDED",
      "GCODE_PRINTER_MISMATCH",
      "GCODE_MODEL_UNKNOWN",
    ]);
    const extraIssues = [...errors, ...warnings].filter(
      (issue) => !coveredCodes.has(issue.code),
    );

    const nozzleVal = metadata.maxNozzleTemp ?? 0;
    const bedVal = metadata.maxBedTemp ?? 0;
    const nozzleOk = nozzleVal <= profile.maxNozzleTemp;
    const bedOk = bedVal <= profile.maxBedTemp;

    const busy = isPrinterBusy(status);
    const offlineOrErr = status.state === "offline" || status.state === "error";
    const bedLocked =
      !busy &&
      !offlineOrErr &&
      !profile.maintenanceMode &&
      (profile.bedState !== "clear_confirmed" || bedExpired);
    const readyToStart =
      validation.ok && !bedExpired && canStartNewPrint(profile, status);
    const integrityBlocked = integrityErrs.length > 0;
    const modelMissing = !integrityBlocked && metadata.printerModel === null;

    const statusBadge = !validation.ok ? (
      <span className="badge b-err">
        <Icon name="x" size="sm" />
        {STRINGS.upload.badgeBlocked}
      </span>
    ) : bedLocked ? (
      <span className="badge b-warn">
        <Icon name="lock" size="sm" />
        {STRINGS.upload.badgeBedLocked}
      </span>
    ) : busy ? (
      <span className="badge b-idle">
        <span className="mark sec-dot" />
        {STRINGS.upload.badgeBusy}
      </span>
    ) : validation.requiresConfirmation ? (
      <span className="badge b-warn">
        <Icon name="alert" size="sm" />
        {STRINGS.upload.badgeWarnings}
      </span>
    ) : (
      <span className="badge b-ok">
        <Icon name="check" size="sm" />
        {STRINGS.upload.badgeApproved}
      </span>
    );

    const materialText =
      metadata.filamentType && metadata.filamentGrams !== null
        ? `${metadata.filamentType} · ${Math.round(metadata.filamentGrams)} g`
        : metadata.filamentType
          ? metadata.filamentType
          : metadata.filamentGrams !== null
            ? `${Math.round(metadata.filamentGrams)} g`
            : "—";

    const dimsText = fp.hasXY
      ? `${fp.widthMm} × ${fp.depthMm} × ${fp.heightMm} mm`
      : "—";

    const tempsText =
      metadata.maxNozzleTemp !== null || metadata.maxBedTemp !== null
        ? `${metadata.maxNozzleTemp ?? "—"}° / ${metadata.maxBedTemp ?? "—"} °C`
        : "—";

    return (
      <>
        <div className="rep-h">
          <div
            className="thumb"
            {...(metadata.thumbnail
              ? {}
              : {
                  role: "img",
                  "aria-label": "Sem miniatura embutida no G-code",
                })}
          >
            {metadata.thumbnail ? (
              <img
                src={`data:image/png;base64,${metadata.thumbnail.dataBase64}`}
                alt={`Miniatura de ${validationResult.filename}`}
              />
            ) : (
              <Icon name="printer" />
            )}
          </div>
          <div className="rep-meta">
            <div className="grow">
              <h2>{validationResult.filename}</h2>
              <div className="rep-slicer-line">
                <span>{STRINGS.labels.slicer[metadata.slicer]}</span>
                {metadata.printerModel ? (
                  <>
                    {" "}
                    · perfil <b>{metadata.printerModel}</b>
                  </>
                ) : null}
              </div>
            </div>
            {statusBadge}
          </div>
          <div className="specs">
            <div>
              <span className="field-label">{STRINGS.upload.specDims}</span>
              {dimsText}
            </div>
            <div>
              <span className="field-label">{STRINGS.upload.specTime}</span>
              {formatDuration(metadata.estimatedTimeSec)}
            </div>
            <div>
              <span className="field-label">{STRINGS.upload.specMaterial}</span>
              {materialText}
            </div>
            <div>
              <span className="field-label">{STRINGS.upload.specTemps}</span>
              {tempsText}
            </div>
          </div>
        </div>

        <div className="rep-b">
          <BedFootprintSvg
            bounds={bedPlan.bounds}
            mode={bedPlan.mode}
            bedX={profile.bedX}
            bedY={profile.bedY}
            bedZ={profile.bedZ}
            printerShortName={profile.name}
          />

          <ul className="checks">
            <li>
              <span className={`ck ${integrityErrs.length > 0 ? "err" : "ok"}`}>
                <Icon name={integrityErrs.length > 0 ? "x" : "check"} />
              </span>
              <div className="check-body">
                <b>{STRINGS.upload.checkIntegrityOk}</b>
                {integrityErrs.length > 0 ? (
                  integrityErrs.map((err, idx) => (
                    <small key={`${err.code}-${idx}`}>
                      {formatErrorCodeMessage(err.code, err.params)}
                      <br />
                      <span className="err-code">{err.code}</span>
                    </small>
                  ))
                ) : (
                  <small>
                    {metadata.hasEndCommand
                      ? STRINGS.upload.checkIntegrityOkSub
                      : STRINGS.upload.checkIntegrityNoEnd}
                  </small>
                )}
              </div>
            </li>

            <li>
              <span
                className={`ck ${tempErrs.length > 0 ? "err" : integrityBlocked ? "info" : "ok"}`}
              >
                <Icon
                  name={
                    tempErrs.length > 0
                      ? "x"
                      : integrityBlocked
                        ? "info"
                        : "check"
                  }
                />
              </span>
              <div className="check-body">
                <b>
                  {tempErrs.length > 0
                    ? STRINGS.upload.checkTempErr
                    : STRINGS.upload.checkTempOk}
                </b>
                {tempErrs.length > 0 ? (
                  tempErrs.map((err, idx) => (
                    <small key={`${err.code}-${idx}`}>
                      {formatErrorCodeMessage(err.code, err.params)}
                      <br />
                      <span className="err-code">{err.code}</span>
                    </small>
                  ))
                ) : integrityBlocked ? (
                  <small>{STRINGS.upload.checkNotEvaluated}</small>
                ) : (
                  <small>{STRINGS.upload.checkTempWithinLimits(profile.name)}</small>
                )}
                {!integrityBlocked && (
                  <div className="dual-meters" aria-hidden="true">
                    <div className="dm-item">
                      <div className={`dm-head${nozzleOk ? "" : " err"}`}>
                        <span>{STRINGS.printerCard.nozzle}</span>
                        <b>
                          {nozzleVal}/{profile.maxNozzleTemp} °C
                        </b>
                      </div>
                      <div className={`temp-meter${nozzleOk ? "" : " err"}`}>
                        <i
                          style={{
                            width: `${Math.min(100, Math.round((nozzleVal / Math.max(1, profile.maxNozzleTemp)) * 100))}%`,
                          }}
                        />
                      </div>
                    </div>
                    <div className="dm-item">
                      <div className={`dm-head${bedOk ? "" : " err"}`}>
                        <span>{STRINGS.printerCard.bed}</span>
                        <b>
                          {bedVal}/{profile.maxBedTemp} °C
                        </b>
                      </div>
                      <div className={`temp-meter${bedOk ? "" : " err"}`}>
                        <i
                          style={{
                            width: `${Math.min(100, Math.round((bedVal / Math.max(1, profile.maxBedTemp)) * 100))}%`,
                          }}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </li>

            <li>
              <span
                className={`ck ${boundsErrs.length > 0 ? "err" : integrityBlocked ? "info" : "ok"}`}
              >
                <Icon
                  name={
                    boundsErrs.length > 0
                      ? "x"
                      : integrityBlocked
                        ? "info"
                        : "check"
                  }
                />
              </span>
              <div className="check-body">
                <b>
                  {boundsErrs.length > 0
                    ? STRINGS.upload.checkBoundsErr
                    : STRINGS.upload.checkBoundsOk}
                </b>
                {boundsErrs.length > 0 ? (
                  boundsErrs.map((err, idx) => (
                    <small key={`${err.code}-${idx}`}>
                      {formatErrorCodeMessage(err.code, err.params)}
                      <br />
                      <span className="err-code">{err.code}</span>
                    </small>
                  ))
                ) : integrityBlocked ? (
                  <small>{STRINGS.upload.checkNotEvaluated}</small>
                ) : (
                  <small>
                    {STRINGS.upload.checkBoundsWithinLimits(
                      dimsText,
                      profile.bedX,
                      profile.bedY,
                      profile.bedZ,
                    )}
                  </small>
                )}
              </div>
            </li>

            <li>
              <span
                className={`ck ${
                  mismatchErr
                    ? "err"
                    : integrityBlocked
                      ? "info"
                      : modelWarn || modelMissing
                        ? "warn"
                        : "ok"
                }`}
              >
                <Icon
                  name={
                    mismatchErr
                      ? "x"
                      : integrityBlocked
                        ? "info"
                        : modelWarn || modelMissing
                          ? "alert"
                          : "check"
                  }
                />
              </span>
              <div className="check-body">
                <b>
                  {mismatchErr
                    ? STRINGS.upload.checkModelErr
                    : integrityBlocked
                      ? STRINGS.upload.checkModelOk
                      : modelWarn || modelMissing
                        ? STRINGS.upload.checkModelWarn
                        : STRINGS.upload.checkModelOk}
                </b>
                <small>
                  {mismatchErr ? (
                    <>
                      {formatErrorCodeMessage(mismatchErr.code, mismatchErr.params)}
                      <br />
                      <span className="err-code">{mismatchErr.code}</span>
                    </>
                  ) : integrityBlocked ? (
                    STRINGS.upload.checkNotEvaluated
                  ) : modelWarn || modelMissing ? (
                    <>
                      {formatErrorCodeMessage("GCODE_MODEL_UNKNOWN", modelWarn?.params)}
                      <br />
                      <span className="warn-code">GCODE_MODEL_UNKNOWN</span>
                    </>
                  ) : (
                    STRINGS.upload.checkModelCompatible(profile.model)
                  )}
                </small>
              </div>
            </li>

            {extraIssues.map((issue, i) => (
              <li key={`${issue.code}-${i}`}>
                <span
                  className={`ck ${issue.severity === "error" ? "err" : "warn"}`}
                >
                  <Icon name={issue.severity === "error" ? "x" : "alert"} />
                </span>
                <div className="check-body">
                  <b>{formatErrorCodeMessage(issue.code, issue.params)}</b>
                  <small>
                    <span
                      className={
                        issue.severity === "error" ? "err-code" : "warn-code"
                      }
                    >
                      {issue.code}
                    </span>
                  </small>
                </div>
              </li>
            ))}

            <li>
              <span
                className={`ck ${
                  offlineOrErr
                    ? "err"
                    : profile.maintenanceMode || bedLocked
                      ? "warn"
                      : busy
                        ? "info"
                        : "ok"
                }`}
              >
                <Icon
                  name={
                    offlineOrErr
                      ? "alert"
                      : profile.maintenanceMode || bedLocked
                        ? "lock"
                        : busy
                          ? "info"
                          : "check"
                  }
                />
              </span>
              <div className="check-body">
                <b>
                  {offlineOrErr
                    ? STRINGS.upload.checkBedOffline
                    : profile.maintenanceMode
                      ? STRINGS.upload.checkBedMaintenance
                      : busy
                        ? STRINGS.upload.checkBedBusy
                        : bedLocked
                          ? STRINGS.upload.checkBedWarn
                          : STRINGS.upload.checkBedOk}
                </b>
                <small>
                  {offlineOrErr
                    ? STRINGS.upload.verdictOfflineDesc
                    : profile.maintenanceMode
                      ? STRINGS.upload.verdictMaintenanceDesc
                      : busy
                        ? STRINGS.upload.verdictBusyDesc
                        : bedExpired
                          ? STRINGS.upload.verdictBedExpiredDesc
                          : bedLocked
                            ? STRINGS.upload.checkBedPendingSub
                            : profile.bedConfirmedBy && profile.bedConfirmedAt
                              ? STRINGS.printerCard.bedReleasedBy(
                                  profile.bedConfirmedBy,
                                  formatRelativeDateTime(profile.bedConfirmedAt),
                                )
                              : STRINGS.upload.checkBedReadyFallback}
                </small>
              </div>
            </li>
          </ul>
        </div>

        <div className="verdict-foot">
          {validation.ok && validation.requiresConfirmation && readyToStart && (
            <label className="chk">
              <input
                type="checkbox"
                checked={confirmWarnings}
                onChange={(e) => setConfirmWarnings(e.target.checked)}
              />
              <span>
                <b>{STRINGS.upload.confirmWarningsLabel}</b>
              </span>
            </label>
          )}

          {duplicateConflict && readyToStart && (
            <label className="chk">
              <input
                type="checkbox"
                checked={allowDuplicate}
                onChange={(e) => setAllowDuplicate(e.target.checked)}
              />
              <span>
                <b>{STRINGS.upload.allowDuplicateLabel}</b>
              </span>
            </label>
          )}

          {startError && (
            <div className="alert-box err" role="alert">
              <Icon name="alert" size="sm" />
              <span>{startError}</span>
            </div>
          )}

          {!validation.ok ? (
            <div className="verdict err">
              <div className="vt">
                <h3>
                  <Icon name="x" />
                  {STRINGS.upload.verdictBlockedTitle(profile.name)}
                </h3>
                <p>
                  {errors[0]
                    ? formatErrorCodeMessage(errors[0].code, errors[0].params)
                    : STRINGS.errors.VALIDATION_ERROR}
                </p>
              </div>
              {alternativePrinter && (
                <div className="va">
                  <button
                    type="button"
                    className="btn pri sm"
                    onClick={() =>
                      setSelectedPrinterId(alternativePrinter.profile.id)
                    }
                  >
                    {STRINGS.upload.switchTargetBtn(
                      alternativePrinter.profile.name,
                    )}
                  </button>
                </div>
              )}
            </div>
          ) : offlineOrErr ? (
            <div className="verdict err">
              <div className="vt">
                <h3>
                  <Icon name="alert" />
                  {STRINGS.upload.verdictOfflineTitle(profile.name)}
                </h3>
                <p>{STRINGS.upload.verdictOfflineDesc}</p>
              </div>
            </div>
          ) : profile.maintenanceMode ? (
            <div className="verdict warn">
              <div className="vt">
                <h3>
                  <Icon name="wrench" />
                  {STRINGS.upload.verdictMaintenanceTitle(profile.name)}
                </h3>
                <p>{STRINGS.upload.verdictMaintenanceDesc}</p>
              </div>
            </div>
          ) : busy ? (
            <div className="verdict warn">
              <div className="vt">
                <h3>
                  <Icon name="info" />
                  {STRINGS.upload.verdictBusyTitle(profile.name)}
                </h3>
                <p>{STRINGS.upload.verdictBusyDesc}</p>
              </div>
            </div>
          ) : bedLocked ? (
            <div className="verdict warn">
              <div className="vt">
                <h3>
                  <Icon name="lock" />
                  {bedExpired
                    ? STRINGS.upload.verdictBedExpiredTitle
                    : STRINGS.upload.verdictBedTitle}
                </h3>
                <p>
                  {bedExpired
                    ? STRINGS.upload.verdictBedExpiredDesc
                    : STRINGS.upload.verdictBedDesc}
                </p>
              </div>
              <div className="va">
                <button
                  type="button"
                  className="btn acc sm"
                  onClick={() => setBedModalOpen(true)}
                >
                  <Icon name="camera" size="sm" />
                  {STRINGS.printerCard.confirmBed}
                </button>
              </div>
            </div>
          ) : (
            <div className="verdict ok">
              <div className="vt">
                <h3>
                  <Icon name="check" />
                  {validation.requiresConfirmation
                    ? STRINGS.upload.verdictWarningsTitle(profile.name)
                    : STRINGS.upload.verdictReadyTitle(profile.name)}
                </h3>
                <p>
                  {validation.requiresConfirmation
                    ? STRINGS.upload.verdictWarningsDesc
                    : STRINGS.upload.verdictReadyDesc}
                </p>
              </div>
              <div className="va">
                <button
                  type="button"
                  className="btn pri sm"
                  disabled={
                    starting ||
                    (validation.requiresConfirmation && !confirmWarnings) ||
                    (duplicateConflict && !allowDuplicate)
                  }
                  onClick={() => void handleStartPrint()}
                >
                  <Icon name="play" size="sm" />
                  {starting
                    ? STRINGS.upload.startingPrintBtn
                    : STRINGS.upload.startPrintBtn}
                </button>
              </div>
            </div>
          )}
        </div>
      </>
    );
  };

  return (
    <div className="panel-inner">
      <div className="ph">
        <h1>{STRINGS.upload.title}</h1>
        <p>{STRINGS.upload.subtitle}</p>
      </div>

      <div className="up">
        <div className="card up-left">
          <div className="step">
            <div className="field-label">{STRINGS.upload.step1Label}</div>
            <h2>{STRINGS.upload.step1Heading}</h2>
            <label
              className={`drop${dragging ? " drag" : ""}`}
              onDragEnter={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".gcode,.gco,.g"
                disabled={starting}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.currentTarget.value = "";
                  handleFilePicked(file);
                }}
              />
              <span className="drop-ic" aria-hidden="true">
                <Icon name="upload" />
              </span>
              <span>
                <b>{STRINGS.upload.dropTitle}</b>
                {STRINGS.upload.dropSub}
              </span>
            </label>

            {pickedFile && (
              <div className="picked-file">
                <div className="grow">
                  <span className="mono trunc" title={pickedFile.name}>
                    {pickedFile.name}
                  </span>
                  <span className="muted" style={{ fontSize: "0.75rem" }}>
                    {formatFileSize(pickedFile.size)}
                  </span>
                </div>
                <button
                  type="button"
                  className="copy-btn"
                  disabled={starting}
                  aria-label="Remover arquivo selecionado"
                  onClick={() => {
                    setPickedFile(null);
                    setValidationResult(null);
                    if (fileInputRef.current) fileInputRef.current.value = "";
                  }}
                >
                  <Icon name="x" size="sm" />
                </button>
              </div>
            )}
          </div>

          <div className="step">
            <div className="field-label">{STRINGS.upload.step2Label}</div>
            <h2>{STRINGS.upload.step2Heading}</h2>
            <div
              role="radiogroup"
              aria-label={STRINGS.upload.targetAria}
              onKeyDown={handleTargetKeyDown}
            >
              {printers.map((item, idx) => {
                const selected = item.profile.id === selectedPrinterId;
                const hint = renderPrinterStatusHint(item);
                const selectedTag =
                  selected && validationResult
                    ? !validationResult.validation.ok
                      ? { cls: "err", label: STRINGS.upload.matchTags.incompatible }
                      : validationResult.validation.requiresConfirmation
                        ? { cls: "warn", label: STRINGS.upload.matchTags.warning }
                        : hint.tag
                    : hint.tag;

                return (
                  <button
                    key={item.profile.id}
                    ref={(el) => {
                      radioRefs.current[idx] = el;
                    }}
                    type="button"
                    className="opt"
                    role="radio"
                    aria-checked={selected}
                    disabled={starting}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setSelectedPrinterId(item.profile.id)}
                  >
                    <span className="radio" />
                    <span className="grow">
                      <span className="opt-top">
                        <b>{item.profile.name}</b>
                        <span className={`match-tag ${selectedTag.cls}`}>
                          {selectedTag.label}
                        </span>
                      </span>
                      <small>
                        {STRINGS.upload.targetBedLimits(
                          item.profile.bedX,
                          item.profile.bedY,
                          item.profile.bedZ,
                          item.profile.maxNozzleTemp,
                        )}
                      </small>
                      <small className={hint.cls}>{hint.text}</small>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="card report-card">{renderValidationReport()}</div>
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

const IGNORED_BRANDS = new Set([
  "creality",
  "bambu",
  "bambulab",
  "prusa",
  "anycubic",
  "elegoo",
  "voron",
  "sovol",
]);

function normalizeModelKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\b\d+(?:\.\d+)?\s*(?:mm\s*)?nozzle\b/g, " ")
    .replace(/\b\d+(?:\.\d+)?\s*mm\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0 && !IGNORED_BRANDS.has(token))
    .join(" ");
}
