import type {
  GcodeMultiAnalyzeResponse,
  GcodePrinterMatch,
  QueueSnapshotResponse,
  QueueTargetScope,
} from "@lapin/shared";
import type { PrinterWithStatus } from "../../api/types.js";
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
  isBedConfirmationExpired,
  isBedConfirmationValid,
  isPrinterBusy,
} from "../../core/printer-view-model.js";
import {
  formatStagedUnavailableMessage,
  resolveLiveQueueDuplicate,
} from "../../core/queue-view-model.js";
import { formatErrorCodeMessage, STRINGS } from "../../strings/pt-br.js";
import { mustPickAgain, type PreviewProblem } from "./picked-file-sender.js";
import {
  classifyValidationIssues,
  resolveLivePrinterAvailability,
  withoutOutdatedResult,
} from "./upload-view-model.js";
import { ValidationChecksList } from "./ValidationChecksList.js";

export type UploadSubmitMode = "print" | "queue";

export interface ValidationReportCardProps {
  pickedFile: File | null;
  validating: boolean;
  printersCount: number;
  initialDataLoaded: boolean;
  dataError: string | null;
  onRetryData: () => void;
  validationRequestError: string | null;
  onRetryValidation: () => void;
  analysis: GcodeMultiAnalyzeResponse | null;
  activeMatch: GcodePrinterMatch | null;
  /** The target printer changed after the analysis, which then says nothing about their fit. */
  reportOutdated: boolean;
  queueSnapshot: QueueSnapshotResponse | null;
  queueLoaded: boolean;
  nowMs: number;
  isAdmin: boolean;
  targetPrinter: PrinterWithStatus | undefined;
  alternativePrinter: PrinterWithStatus | null;
  submitMode: UploadSubmitMode;
  onSubmitModeChange: (mode: UploadSubmitMode) => void;
  targetScope: QueueTargetScope;
  onTargetScopeChange: (scope: QueueTargetScope) => void;
  copies: number;
  onCopiesChange: (copies: number) => void;
  note: string;
  onNoteChange: (note: string) => void;
  overrideQueue: boolean;
  onOverrideQueueChange: (checked: boolean) => void;
  confirmWarnings: boolean;
  onConfirmWarningsChange: (checked: boolean) => void;
  duplicateConflict: boolean;
  allowDuplicate: boolean;
  onAllowDuplicateChange: (checked: boolean) => void;
  bedExpired: boolean;
  starting: boolean;
  startError: string | null;
  previewProblem: PreviewProblem | null;
  onSelectPrinter: (printerId: string) => void;
  onOpenBedModal: () => void;
  onStartPrint: () => void;
  onEnqueue: () => void;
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
  analysis,
  activeMatch: analyzedMatch,
  reportOutdated,
  queueSnapshot,
  queueLoaded,
  nowMs,
  isAdmin,
  targetPrinter,
  alternativePrinter,
  submitMode,
  onSubmitModeChange,
  targetScope,
  onTargetScopeChange,
  copies,
  onCopiesChange,
  note,
  onNoteChange,
  overrideQueue,
  onOverrideQueueChange,
  confirmWarnings,
  onConfirmWarningsChange,
  duplicateConflict,
  allowDuplicate,
  onAllowDuplicateChange,
  bedExpired,
  starting,
  startError,
  previewProblem,
  onSelectPrinter,
  onOpenBedModal,
  onStartPrint,
  onEnqueue,
}: ValidationReportCardProps) {
  // It holds until the person picks a file, whatever else the card has to show.
  const [problemTitle, problemDesc] =
    previewProblem === "expired"
      ? [STRINGS.upload.previewExpiredTitle, STRINGS.upload.previewExpiredDesc]
      : [STRINGS.upload.sendAttemptedTitle, STRINGS.upload.sendAttemptedDesc];
  const problemHint = previewProblem !== null && (
    <div className="up-staged-hint warn" role="status">
      <Icon name="alert" size="sm" />
      <span>
        {problemTitle}. {problemDesc}
      </span>
    </div>
  );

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
          {problemHint}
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
        {problemHint}
      </div>
    );
  }

  if (validationRequestError || !analysis || !analyzedMatch || !targetPrinter) {
    // Another analysis would not make the file sendable, so there is nothing to retry here.
    if (problemHint) return <div className="rep-empty">{problemHint}</div>;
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

  /** Nothing in this card can send the file any more, so it only says how to go on. */
  const nothingCanBeSent = mustPickAgain(previewProblem);
  /** The same preview can still be tried, but the file is not simply ready to send. */
  const mayTryAgain = previewProblem === "unconfirmed";
  const activeMatch = withoutOutdatedResult(analyzedMatch, reportOutdated);
  const { validation } = activeMatch;
  const { metadata, errors } = validation;
  const blocked = !validation.ok && !reportOutdated;
  const hasWarningsToConfirm = validation.requiresConfirmation && !reportOutdated;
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

  const live = resolveLivePrinterAvailability(
    targetPrinter,
    activeMatch,
    queueSnapshot,
    nowMs,
  );
  const effectiveBedExpired =
    bedExpired || isBedConfirmationExpired(profile, nowMs);
  const bedValidNow =
    !effectiveBedExpired && isBedConfirmationValid(profile, nowMs);
  const busy = isPrinterBusy(status);
  const offlineOrErr = status.state === "offline" || status.state === "error";
  const bedLocked =
    !busy && !offlineOrErr && !profile.maintenanceMode && !bedValidNow;
  const hasQueueAhead = live.availability === "queued_ahead";
  const queuePaused = live.availability === "queue_paused";

  const canStartWithCurrentFlags =
    !blocked &&
    !effectiveBedExpired &&
    canStartNewPrint(profile, status, nowMs) &&
    !queuePaused &&
    (!hasQueueAhead || (isAdmin && overrideQueue));

  const statusBadge = blocked ? (
    <span className="badge b-err">
      <Icon name="x" size="sm" />
      {STRINGS.upload.badgeBlocked}
    </span>
  ) : reportOutdated ? (
    <span className="badge b-warn">
      <Icon name="alert" size="sm" />
      {STRINGS.upload.badgeOutdated}
    </span>
  ) : queuePaused ? (
    <span className="badge b-warn">
      <Icon name="pause" size="sm" />
      {STRINGS.upload.matchTags.paused}
    </span>
  ) : hasQueueAhead ? (
    <span className="badge b-warn">
      <Icon name="list" size="sm" />
      {STRINGS.upload.matchTags.queued}
    </span>
  ) : bedLocked ? (
    <span className="badge b-warn">
      <Icon name="lock" size="sm" />
      {effectiveBedExpired
        ? STRINGS.upload.matchTags.bedExpired
        : STRINGS.upload.badgeBedLocked}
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

  const modelPoolAllowed = analysis.detectedModel !== null;
  const effectiveScope: QueueTargetScope = modelPoolAllowed
    ? targetScope
    : "printer";

  /** The file can be sent, but nothing here may call it ready. */
  const notReadyText = (mayTryAgain || reportOutdated) && (
    <div className="vt">
      <h3>
        <Icon name="alert" />
        {mayTryAgain
          ? STRINGS.upload.sendUnconfirmedTitle
          : STRINGS.upload.checkOutdated(profile.name)}
      </h3>
      <p>
        {[
          mayTryAgain && STRINGS.upload.sendUnconfirmedDesc,
          reportOutdated && STRINGS.upload.verdictHubChecksDesc,
          hasWarningsToConfirm && STRINGS.upload.verdictWarningsDesc,
        ]
          .filter(Boolean)
          .join(" ")}
      </p>
    </div>
  );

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
              alt={STRINGS.upload.thumbnailAlt(analysis.filename)}
            />
          ) : (
            <Icon name="printer" />
          )}
        </div>
        <div className="rep-meta">
          <div className="grow">
            <h2>{analysis.filename}</h2>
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
          mode={reportOutdated ? "not_checked" : bedPlan.mode}
          bedX={profile.bedX}
          bedY={profile.bedY}
          bedZ={profile.bedZ}
          printerShortName={profile.name}
        />
        <ValidationChecksList
          profile={profile}
          metadata={metadata}
          issues={issues}
          outdated={reportOutdated}
          dimsText={dimsText}
          offlineOrErr={offlineOrErr}
          busy={busy}
          bedLocked={bedLocked}
          bedExpired={effectiveBedExpired}
          showPrinterSteps={!nothingCanBeSent}
        />
      </div>

      <div className="verdict-foot">
        {(() => {
          const liveDup = resolveLiveQueueDuplicate(
            analysis,
            queueSnapshot,
            queueLoaded,
          );
          if (blocked || !liveDup) return null;
          return (
            <div className="alert-box warn" role="status">
              <Icon name="alert" size="sm" />
              <span>
                {liveDup.kind === "queued" && liveDup.position !== null
                  ? STRINGS.upload.duplicateInQueueWarn(
                      liveDup.position,
                      liveDup.modelLabel,
                    )
                  : STRINGS.upload.duplicateSkippedInQueueWarn(
                      liveDup.modelLabel,
                    )}
                {previewProblem === null &&
                  ` ${STRINGS.upload.duplicateCanAddAnother}`}
              </span>
            </div>
          );
        })()}

        {!nothingCanBeSent && problemHint}

        {!blocked && previewProblem === null && analysis.stagedUploadId !== null && (
          <div className="up-staged-hint">
            <Icon name="check" size="sm" />
            <span>{STRINGS.upload.stagedActiveHint}</span>
          </div>
        )}

        {!blocked && previewProblem === null && analysis.stagedUploadId === null && (
          <div className="up-staged-hint warn" role="status">
            <Icon name="alert" size="sm" />
            <span>
              {formatStagedUnavailableMessage(analysis.stagedUnavailableReason)}
            </span>
          </div>
        )}

        {!blocked && (
          <div className="up-queue-panel">
            <div
              className="up-mode-switch"
              role="group"
              aria-label={STRINGS.upload.modeGroupAria}
            >
              <button
                type="button"
                className="up-mode-btn"
                aria-pressed={submitMode === "print"}
                disabled={starting || nothingCanBeSent}
                onClick={() => onSubmitModeChange("print")}
              >
                <Icon name="play" size="sm" />
                {STRINGS.upload.modePrintNow}
              </button>
              <button
                type="button"
                className="up-mode-btn"
                aria-pressed={submitMode === "queue"}
                disabled={starting || nothingCanBeSent || !activeMatch.canEnqueue}
                onClick={() => onSubmitModeChange("queue")}
              >
                <Icon name="list" size="sm" />
                {STRINGS.upload.modeEnqueue}
              </button>
            </div>

            {submitMode === "queue" && (
              <>
                <div
                  className="up-scope-row"
                  role="radiogroup"
                  aria-label={STRINGS.upload.scopeGroupAria}
                >
                  {modelPoolAllowed ? (
                    <>
                      <label className="up-scope-opt">
                        <input
                          type="radio"
                          name="queue-scope"
                          value="model"
                          checked={effectiveScope === "model"}
                          disabled={starting || nothingCanBeSent}
                          onChange={() => onTargetScopeChange("model")}
                        />
                        <span>
                          {STRINGS.upload.scopeAnyModel(
                            analysis.detectedModelLabel ?? profile.model,
                          )}
                        </span>
                      </label>
                      <label className="up-scope-opt">
                        <input
                          type="radio"
                          name="queue-scope"
                          value="printer"
                          checked={effectiveScope === "printer"}
                          disabled={starting || nothingCanBeSent}
                          onChange={() => onTargetScopeChange("printer")}
                        />
                        <span>
                          {STRINGS.upload.scopeSpecificPrinter}: {profile.name}
                        </span>
                      </label>
                    </>
                  ) : (
                    <div className="alert-box warn">
                      <Icon name="info" size="sm" />
                      <span>
                        {STRINGS.upload.scopeModelUnknownNote} ({profile.name})
                      </span>
                    </div>
                  )}
                </div>

                <div className="up-queue-fields">
                  <div className="up-queue-field">
                    <label htmlFor="upload-queue-copies">
                      {STRINGS.upload.copiesLabel}
                    </label>
                    <input
                      id="upload-queue-copies"
                      type="number"
                      min={1}
                      max={10}
                      step={1}
                      value={copies}
                      disabled={starting || nothingCanBeSent}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.target.value, 10);
                        if (Number.isFinite(parsed)) {
                          onCopiesChange(Math.min(10, Math.max(1, parsed)));
                        }
                      }}
                    />
                  </div>
                  <div className="up-queue-field">
                    <label htmlFor="upload-queue-note">
                      {STRINGS.upload.noteLabel}
                    </label>
                    <input
                      id="upload-queue-note"
                      type="text"
                      maxLength={140}
                      value={note}
                      placeholder={STRINGS.upload.notePlaceholder}
                      disabled={starting || nothingCanBeSent}
                      onChange={(e) => onNoteChange(e.target.value)}
                    />
                  </div>
                </div>
                <small>{STRINGS.upload.copiesHint}</small>
              </>
            )}
          </div>
        )}

        {!blocked &&
          !nothingCanBeSent &&
          hasWarningsToConfirm &&
          (submitMode === "queue" || canStartWithCurrentFlags) && (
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

        {submitMode === "print" &&
          !nothingCanBeSent &&
          duplicateConflict &&
          canStartWithCurrentFlags && (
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

        {submitMode === "print" &&
          !blocked &&
          !nothingCanBeSent &&
          hasQueueAhead &&
          isAdmin && (
            <label className="chk">
              <input
                type="checkbox"
                checked={overrideQueue}
                onChange={(e) => onOverrideQueueChange(e.target.checked)}
              />
              <span>
                <b>{STRINGS.upload.overrideQueueLabel}</b>
              </span>
            </label>
          )}

        {startError && (
          <div className="alert-box err" role="alert">
            <Icon name="alert" size="sm" />
            <span>{startError}</span>
          </div>
        )}

        {nothingCanBeSent ? (
          <div className="verdict warn" role="alert">
            <div className="vt">
              <h3>
                <Icon name="alert" />
                {problemTitle}
              </h3>
              <p>{problemDesc}</p>
            </div>
          </div>
        ) : blocked ? (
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
        ) : submitMode === "queue" ? (
          <div className={`verdict ${notReadyText ? "warn" : "ok"}`}>
            {notReadyText || (
              <div className="vt">
                <h3>
                  <Icon name="list" />
                  {effectiveScope === "model"
                    ? STRINGS.upload.scopeAnyModel(
                        analysis.detectedModelLabel ?? profile.model,
                      )
                    : `${STRINGS.upload.scopeSpecificPrinter}: ${profile.name}`}
                </h3>
                <p>
                  {validation.requiresConfirmation
                    ? STRINGS.upload.verdictWarningsDesc
                    : STRINGS.upload.copiesHint}
                </p>
              </div>
            )}
            <div className="va">
              <button
                type="button"
                className="btn pri sm"
                disabled={
                  starting ||
                  !activeMatch.canEnqueue ||
                  (hasWarningsToConfirm && !confirmWarnings)
                }
                onClick={onEnqueue}
              >
                <Icon name="list" size="sm" />
                {starting
                  ? STRINGS.upload.enqueuingBtn
                  : STRINGS.upload.enqueueBtn}
              </button>
            </div>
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
            {activeMatch.canEnqueue && (
              <div className="va">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onSubmitModeChange("queue")}
                >
                  <Icon name="list" size="sm" />
                  {STRINGS.upload.modeEnqueue}
                </button>
              </div>
            )}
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
            {activeMatch.canEnqueue && (
              <div className="va">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => onSubmitModeChange("queue")}
                >
                  <Icon name="list" size="sm" />
                  {STRINGS.upload.modeEnqueue}
                </button>
              </div>
            )}
          </div>
        ) : queuePaused ? (
          <div className="verdict warn">
            <div className="vt">
              <h3>
                <Icon name="pause" />
                {STRINGS.upload.verdictQueuePausedTitle(profile.name)}
              </h3>
              <p>{STRINGS.upload.verdictQueuePausedDesc}</p>
            </div>
            {activeMatch.canEnqueue && (
              <div className="va">
                <button
                  type="button"
                  className="btn pri sm"
                  onClick={() => onSubmitModeChange("queue")}
                >
                  <Icon name="list" size="sm" />
                  {STRINGS.upload.modeEnqueue}
                </button>
              </div>
            )}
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
            {activeMatch.canEnqueue && (
              <div className="va">
                <button
                  type="button"
                  className="btn pri sm"
                  onClick={() => onSubmitModeChange("queue")}
                >
                  <Icon name="list" size="sm" />
                  {STRINGS.upload.modeEnqueue}
                </button>
              </div>
            )}
          </div>
        ) : hasQueueAhead && !(isAdmin && overrideQueue) ? (
          <div className="verdict warn">
            <div className="vt">
              <h3>
                <Icon name="list" />
                {STRINGS.upload.verdictQueuedAheadTitle(
                  profile.name,
                  live.queueAhead,
                )}
              </h3>
              <p>
                {reportOutdated
                  ? STRINGS.upload.verdictHubChecksDesc
                  : STRINGS.upload.verdictQueuedAheadDesc}
              </p>
            </div>
            {activeMatch.canEnqueue && (
              <div className="va">
                <button
                  type="button"
                  className="btn pri sm"
                  onClick={() => onSubmitModeChange("queue")}
                >
                  <Icon name="list" size="sm" />
                  {STRINGS.upload.modeEnqueue}
                </button>
              </div>
            )}
          </div>
        ) : bedLocked ? (
          <div className="verdict warn">
            <div className="vt">
              <h3>
                <Icon name="lock" />
                {effectiveBedExpired
                  ? STRINGS.upload.verdictBedExpiredTitle
                  : reportOutdated
                    ? STRINGS.upload.verdictBedNotCheckedTitle
                    : STRINGS.upload.verdictBedTitle}
              </h3>
              <p>
                {effectiveBedExpired
                  ? STRINGS.upload.verdictBedExpiredDesc
                  : reportOutdated
                    ? STRINGS.upload.verdictBedNotCheckedDesc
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
          <div className={`verdict ${notReadyText ? "warn" : "ok"}`}>
            {notReadyText || (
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
            )}
            <div className="va">
              <button
                type="button"
                className="btn pri sm"
                disabled={
                  starting ||
                  (hasWarningsToConfirm && !confirmWarnings) ||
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
