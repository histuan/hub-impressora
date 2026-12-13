import type {
  PrinterWithStatus,
  ValidateUploadResponse,
} from "../../api/types.js";
import { BedFootprintSvg } from "../../components/BedFootprintSvg.js";
import { printerHasCamera } from "../../components/CameraView.js";
import { Icon } from "../../components/Icon.js";
import {
  computeBedFootprint,
  formatDuration,
  resolveBedPlan,
  selectPartBounds,
} from "../../core/formatters.js";
import {
  canStartNewPrint,
  isPrinterBusy,
} from "../../core/printer-view-model.js";
import { formatErrorCodeMessage, STRINGS } from "../../strings/pt-br.js";
import { classifyValidationIssues } from "./upload-view-model.js";
import { ValidationChecksList } from "./ValidationChecksList.js";

export interface ValidationReportCardProps {
  pickedFile: File | null;
  validating: boolean;
  printersCount: number;
  initialDataLoaded: boolean;
  dataError: string | null;
  onRetryData: () => void;
  validationRequestError: string | null;
  onRetryValidation: () => void;
  validationResult: ValidateUploadResponse | null;
  targetPrinter: PrinterWithStatus | undefined;
  alternativePrinter: PrinterWithStatus | null;
  confirmWarnings: boolean;
  onConfirmWarningsChange: (checked: boolean) => void;
  duplicateConflict: boolean;
  allowDuplicate: boolean;
  onAllowDuplicateChange: (checked: boolean) => void;
  bedExpired: boolean;
  starting: boolean;
  startError: string | null;
  onSelectPrinter: (printerId: string) => void;
  onOpenBedModal: () => void;
  onStartPrint: () => void;
}

export function ValidationReportCard({
  pickedFile,
  validating,
  printersCount,
  initialDataLoaded,
  dataError,
  onRetryData,
  validationRequestError,
  onRetryValidation,
  validationResult,
  targetPrinter,
  alternativePrinter,
  confirmWarnings,
  onConfirmWarningsChange,
  duplicateConflict,
  allowDuplicate,
  onAllowDuplicateChange,
  bedExpired,
  starting,
  startError,
  onSelectPrinter,
  onOpenBedModal,
  onStartPrint,
}: ValidationReportCardProps) {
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
      <div className="rep-empty" role="status">
        <div className="add-ic">
          <Icon name="refresh" className="spin-loop" />
        </div>
        <h2>{STRINGS.upload.validatingTitle}</h2>
        <p>{STRINGS.upload.validatingDesc}</p>
      </div>
    );
  }

  if (printersCount === 0) {
    if (!initialDataLoaded && dataError) {
      return (
        <div className="rep-empty" role="alert">
          <h2>{STRINGS.dashboard.loadErrorTitle}</h2>
          <p>
            {STRINGS.dashboard.loadErrorDesc} ({dataError})
          </p>
          <button type="button" className="btn pri sm" onClick={onRetryData}>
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
        {targetPrinter && (
          <button
            type="button"
            className="btn pri sm"
            onClick={onRetryValidation}
          >
            <Icon name="refresh" size="sm" />
            {STRINGS.upload.retryValidationBtn}
          </button>
        )}
      </div>
    );
  }

  const { validation } = validationResult;
  const { metadata, errors } = validation;
  const { profile, status } = targetPrinter;
  const issues = classifyValidationIssues(validation);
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

  const busy = isPrinterBusy(status);
  const offlineOrErr = status.state === "offline" || status.state === "error";
  const bedLocked =
    !busy &&
    !offlineOrErr &&
    !profile.maintenanceMode &&
    (profile.bedState !== "clear_confirmed" || bedExpired);
  const readyToStart =
    validation.ok && !bedExpired && canStartNewPrint(profile, status);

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
                "aria-label": STRINGS.upload.noThumbnailAria,
              })}
        >
          {metadata.thumbnail ? (
            <img
              src={`data:image/png;base64,${metadata.thumbnail.dataBase64}`}
              alt={STRINGS.upload.thumbnailAlt(validationResult.filename)}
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
                  · {STRINGS.upload.slicerProfilePrefix}{" "}
                  <b>{metadata.printerModel}</b>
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
        <ValidationChecksList
          profile={profile}
          metadata={metadata}
          issues={issues}
          dimsText={dimsText}
          offlineOrErr={offlineOrErr}
          busy={busy}
          bedLocked={bedLocked}
          bedExpired={bedExpired}
        />
      </div>

      <div className="verdict-foot">
        {validation.ok && validation.requiresConfirmation && readyToStart && (
          <label className="chk">
            <input
              type="checkbox"
              checked={confirmWarnings}
              onChange={(e) => onConfirmWarningsChange(e.target.checked)}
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
              onChange={(e) => onAllowDuplicateChange(e.target.checked)}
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
                  onClick={() => onSelectPrinter(alternativePrinter.profile.id)}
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
                onClick={onOpenBedModal}
              >
                <Icon
                  name={printerHasCamera(targetPrinter) ? "camera" : "check"}
                  size="sm"
                />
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
                onClick={onStartPrint}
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
}
