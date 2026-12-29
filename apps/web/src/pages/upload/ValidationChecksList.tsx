import type { GcodeMetadata, PrinterProfile } from "@lapin/shared";
import { Icon } from "../../components/Icon.js";
import { formatRelativeDateTime } from "../../core/formatters.js";
import { formatErrorCodeMessage, STRINGS } from "../../strings/pt-br.js";
import type { ClassifiedValidationIssues } from "./upload-view-model.js";

export interface ValidationChecksListProps {
  profile: PrinterProfile;
  metadata: GcodeMetadata;
  issues: ClassifiedValidationIssues;
  /** The printer changed after the analysis, so what it says about their fit does not count. */
  outdated: boolean;
  dimsText: string;
  offlineOrErr: boolean;
  busy: boolean;
  bedLocked: boolean;
  bedExpired: boolean;
  /** Whether to say what to do about the printer. Off when that would not let the file be sent. */
  showPrinterSteps: boolean;
}

/** Whether the file fits the printer: temperatures, bed and model. */
function FitChecks({
  profile,
  metadata,
  issues,
  dimsText,
}: Pick<ValidationChecksListProps, "profile" | "metadata" | "issues" | "dimsText">) {
  const { tempErrs, boundsErrs, mismatchErr, modelWarn, integrityBlocked } = issues;
  const nozzleVal = metadata.maxNozzleTemp ?? 0;
  const bedVal = metadata.maxBedTemp ?? 0;
  const nozzleOk = nozzleVal <= profile.maxNozzleTemp;
  const bedOk = bedVal <= profile.maxBedTemp;
  const modelMissing = !integrityBlocked && metadata.printerModel === null;

  return (
    <>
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
              <small key={`${err.code}-${idx}`} title={err.code}>
                {formatErrorCodeMessage(err.code, err.params)}
              </small>
            ))
          ) : integrityBlocked ? (
            <small>{STRINGS.upload.checkNotEvaluated}</small>
          ) : (
            <small>{STRINGS.upload.checkTempWithinLimits(profile.name)}</small>
          )}
          {!integrityBlocked && (
            <div className="dual-meters">
              <div className="dm-item">
                <div className={`dm-head${nozzleOk ? "" : " err"}`}>
                  <span>{STRINGS.printerCard.nozzle}</span>
                  <b>
                    {nozzleVal}/{profile.maxNozzleTemp} °C
                  </b>
                </div>
                <div
                  className={`temp-meter${nozzleOk ? "" : " err"}`}
                  aria-hidden="true"
                >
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
                <div
                  className={`temp-meter${bedOk ? "" : " err"}`}
                  aria-hidden="true"
                >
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
              <small key={`${err.code}-${idx}`} title={err.code}>
                {formatErrorCodeMessage(err.code, err.params)}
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
              <span title={mismatchErr.code}>
                {formatErrorCodeMessage(mismatchErr.code, mismatchErr.params)}
              </span>
            ) : integrityBlocked ? (
              STRINGS.upload.checkNotEvaluated
            ) : modelWarn || modelMissing ? (
              <span title="GCODE_MODEL_UNKNOWN">
                {formatErrorCodeMessage("GCODE_MODEL_UNKNOWN", modelWarn?.params)}{" "}
                {STRINGS.upload.checkModelUnknownTip}
              </span>
            ) : (
              STRINGS.upload.checkModelCompatible(profile.model)
            )}
          </small>
        </div>
      </li>
    </>
  );
}

export function ValidationChecksList({
  profile,
  metadata,
  issues,
  outdated,
  dimsText,
  offlineOrErr,
  busy,
  bedLocked,
  bedExpired,
  showPrinterSteps,
}: ValidationChecksListProps) {
  const printerReady = !offlineOrErr && !profile.maintenanceMode && !busy && !bedLocked;
  const { integrityErrs, extraIssues } = issues;

  return (
    <ul className="checks">
      <li>
        <span className={`ck ${integrityErrs.length > 0 ? "err" : "ok"}`}>
          <Icon name={integrityErrs.length > 0 ? "x" : "check"} />
        </span>
        <div className="check-body">
          <b>{STRINGS.upload.checkIntegrityOk}</b>
          {integrityErrs.length > 0 ? (
            integrityErrs.map((err, idx) => (
              <small key={`${err.code}-${idx}`} title={err.code}>
                {formatErrorCodeMessage(err.code, err.params)}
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

      {outdated ? (
        <li>
          <span className="ck warn">
            <Icon name="alert" />
          </span>
          <div className="check-body">
            <b>{STRINGS.upload.checkOutdated(profile.name)}</b>
            <small>{STRINGS.upload.checkOutdatedSub}</small>
          </div>
        </li>
      ) : (
        <FitChecks profile={profile} metadata={metadata} issues={issues} dimsText={dimsText} />
      )}

      {extraIssues.map((issue, i) => (
        <li key={`${issue.code}-${i}`}>
          <span
            className={`ck ${issue.severity === "error" ? "err" : "warn"}`}
          >
            <Icon name={issue.severity === "error" ? "x" : "alert"} />
          </span>
          <div className="check-body">
            <b title={issue.code}>
              {formatErrorCodeMessage(issue.code, issue.params)}
            </b>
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
          {(printerReady || showPrinterSteps) && (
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
          )}
        </div>
      </li>
    </ul>
  );
}
