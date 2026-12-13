import type { PrintJob } from "@lapin/shared";
import { hubApi } from "../api/client.js";
import { Icon, type IconName } from "./Icon.js";

export interface JobThumbnailProps {
  job?: Pick<PrintJob, "id" | "hasThumbnail" | "metadata"> | undefined;
  className: string;
  fallbackIcon?: IconName;
  as?: "div" | "span";
}

export function JobThumbnail({
  job,
  className,
  fallbackIcon = "printer",
  as = "div",
}: JobThumbnailProps) {
  const src = job?.hasThumbnail
    ? hubApi.jobThumbnailUrl(job.id)
    : job?.metadata?.thumbnail?.dataBase64
      ? `data:image/png;base64,${job.metadata.thumbnail.dataBase64}`
      : undefined;

  const content = src ? (
    <img src={src} alt="" aria-hidden="true" loading="lazy" />
  ) : (
    <Icon name={fallbackIcon} size="sm" />
  );

  return as === "span" ? (
    <span className={className}>{content}</span>
  ) : (
    <div className={className}>{content}</div>
  );
}
