import type { PrinterProfile } from "@lapin/shared";
import type { PrinterWithStatus } from "../../api/types.js";
import { Icon } from "../../components/Icon.js";
import { PrinterStatusBadge } from "../../components/PrinterStatusBadge.js";
import {
  TableErrorRow,
  TableStatusRow,
} from "../../components/StateFeedback.js";
import { formatPrinterEndpoint } from "../../core/printer-view-model.js";
import { STRINGS } from "../../strings/pt-br.js";

export interface PrintersAdminSectionProps {
  printers: PrinterWithStatus[];
  nowMs?: number | undefined;
  initialDataLoaded: boolean;
  dataError: string | null;
  isMasterAdmin: boolean;
  onRetry: () => void;
  onCreate: () => void;
  onEdit: (profile: PrinterProfile) => void;
  onDelete: (profile: PrinterProfile) => void;
}

export function PrintersAdminSection({
  printers,
  nowMs,
  initialDataLoaded,
  dataError,
  isMasterAdmin,
  onRetry,
  onCreate,
  onEdit,
  onDelete,
}: PrintersAdminSectionProps) {
  return (
    <section className="card" aria-labelledby="admin-printers-title">
      <div className="admin-card-head">
        <div>
          <h2 id="admin-printers-title">{STRINGS.admin.printersTitle}</h2>
          <p>{STRINGS.admin.printersDesc}</p>
        </div>
        <button type="button" className="btn pri sm" onClick={onCreate}>
          <Icon name="plus" size="sm" />
          {STRINGS.admin.newPrinterBtn}
        </button>
      </div>

      <div className="table-wrap resp-table">
        <table>
          <thead>
            <tr>
              <th scope="col">{STRINGS.admin.table.printer}</th>
              <th scope="col">{STRINGS.admin.table.connection}</th>
              <th scope="col">{STRINGS.admin.table.limits}</th>
              <th scope="col">{STRINGS.admin.table.status}</th>
              <th scope="col" className="col-act">
                {STRINGS.admin.table.actions}
              </th>
            </tr>
          </thead>
          <tbody>
            {!initialDataLoaded && dataError ? (
              <TableErrorRow
                colSpan={5}
                errorDetail={dataError}
                onRetry={onRetry}
              />
            ) : printers.length === 0 ? (
              <TableStatusRow
                colSpan={5}
                message={STRINGS.admin.printersEmpty}
              />
            ) : (
              printers.map(({ profile, status }) => {
                const ep = formatPrinterEndpoint(profile);
                return (
                  <tr key={profile.id}>
                    <th scope="row" className="hc-file">
                      <div>
                        <div>{profile.name}</div>
                        <span className="note-sub">{profile.model}</span>
                      </div>
                    </th>
                    <td
                      className="hc-meta"
                      data-lbl={STRINGS.admin.table.connection}
                    >
                      <span>
                        {STRINGS.labels.adapterType[profile.adapterType]}
                      </span>
                      <span className="note-sub mono">{ep.displayValue}</span>
                    </td>
                    <td
                      className="hc-meta"
                      data-lbl={STRINGS.admin.table.limits}
                    >
                      <span>
                        {profile.bedX} × {profile.bedY} × {profile.bedZ} mm
                      </span>
                      <span className="note-sub">
                        {STRINGS.printerCard.thermalLimitsValue(
                          profile.maxNozzleTemp,
                          profile.maxBedTemp,
                        )}
                      </span>
                    </td>
                    <td className="hc-status">
                      <PrinterStatusBadge
                        profile={profile}
                        status={status}
                        nowMs={nowMs}
                      />
                    </td>
                    <td className="hc-act">
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn sec xs"
                          aria-label={STRINGS.admin.actions.editPrinterAria(
                            profile.name,
                          )}
                          onClick={() => onEdit(profile)}
                        >
                          <Icon name="edit" size="sm" />
                          {STRINGS.admin.actions.edit}
                        </button>
                        {isMasterAdmin && (
                          <button
                            type="button"
                            className="btn dan xs"
                            aria-label={STRINGS.admin.actions.deletePrinterAria(
                              profile.name,
                            )}
                            onClick={() => onDelete(profile)}
                          >
                            <Icon name="trash" size="sm" />
                            {STRINGS.admin.actions.delete}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
