import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";

export interface LoadErrorStateProps {
  title?: string;
  description?: string;
  errorDetail: string;
  onRetry: () => void;
}

export function LoadErrorState({
  title = STRINGS.dashboard.loadErrorTitle,
  description = STRINGS.dashboard.loadErrorDesc,
  errorDetail,
  onRetry,
}: LoadErrorStateProps) {
  return (
    <div className="empty-state" role="alert">
      <h2>{title}</h2>
      <p>
        {description} ({errorDetail})
      </p>
      <button type="button" className="btn pri sm" onClick={onRetry}>
        <Icon name="refresh" size="sm" />
        {STRINGS.dashboard.retryBtn}
      </button>
    </div>
  );
}

export interface TableErrorRowProps {
  colSpan: number;
  title?: string;
  description?: string;
  errorDetail: string;
  onRetry: () => void;
}

export function TableErrorRow({
  colSpan,
  title = STRINGS.dashboard.loadErrorTitle,
  description = STRINGS.dashboard.loadErrorDesc,
  errorDetail,
  onRetry,
}: TableErrorRowProps) {
  return (
    <tr className="empty-row">
      <td colSpan={colSpan} className="empty-cell" role="alert">
        <div className="empty-cell-title">{title}</div>
        <div className="muted empty-cell-sub">
          {description} ({errorDetail})
        </div>
        <button type="button" className="btn pri sm" onClick={onRetry}>
          <Icon name="refresh" size="sm" />
          {STRINGS.dashboard.retryBtn}
        </button>
      </td>
    </tr>
  );
}

export interface TableStatusRowProps {
  colSpan: number;
  message: string;
  isLoading?: boolean;
}

export function TableStatusRow({
  colSpan,
  message,
  isLoading = false,
}: TableStatusRowProps) {
  return (
    <tr className="empty-row">
      <td
        colSpan={colSpan}
        className="empty-cell muted"
        role={isLoading ? "status" : undefined}
      >
        {message}
      </td>
    </tr>
  );
}
