import { useId } from "react";
import type { GcodeBounds } from "@lapin/shared";
import { computeBedFootprint } from "../core/formatters.js";
import { STRINGS } from "../strings/pt-br.js";

export interface BedFootprintSvgProps {
  bounds: GcodeBounds;
  bedX: number;
  bedY: number;
  bedZ: number;
  printerShortName: string;
  /** `not_checked` draws the bed alone: nothing is known about the part on it. */
  mode?: "part" | "machine_overflow" | "not_checked";
}

const NO_BOUNDS: GcodeBounds = {
  minX: null,
  maxX: null,
  minY: null,
  maxY: null,
  minZ: null,
  maxZ: null,
};

export function BedFootprintSvg({
  bounds,
  bedX,
  bedY,
  bedZ,
  printerShortName,
  mode = "part",
}: BedFootprintSvgProps) {
  const uid = useId().replace(/:/g, "");
  const fp = computeBedFootprint(
    mode === "not_checked" ? NO_BOUNDS : bounds,
    bedX,
    bedY,
    bedZ,
  );

  const W = 248;
  const H = 216;
  const unionMinX = fp.hasXY ? Math.min(0, fp.minX) : 0;
  const unionMaxX = fp.hasXY ? Math.max(bedX, fp.maxX) : bedX;
  const unionMinY = fp.hasXY ? Math.min(0, fp.minY) : 0;
  const unionMaxY = fp.hasXY ? Math.max(bedY, fp.maxY) : bedY;

  const spanX = Math.max(1, unionMaxX - unionMinX);
  const spanY = Math.max(1, unionMaxY - unionMinY);
  const availW = 180;
  const availH = 152;
  const scale = Math.min(availW / spanX, availH / spanY);

  const totalW = spanX * scale;
  const totalH = spanY * scale;
  const leftOffset = (W - totalW) / 2;
  const topOffset = 26 + (availH - totalH) / 2;

  const bw = bedX * scale;
  const bh = bedY * scale;
  const ox = Number((leftOffset - unionMinX * scale).toFixed(1));
  const oy = Number((topOffset + (unionMaxY - bedY) * scale).toFixed(1));

  // Map real slicer coordinates (0,0 at bottom-left, Y upward) into SVG (Y downward)
  const px = Number((ox + fp.minX * scale).toFixed(1));
  const pw = Number(Math.max(4, fp.widthMm * scale).toFixed(1));
  const py = Number((oy + bh - fp.maxY * scale).toFixed(1));
  const pd = Number(Math.max(4, fp.depthMm * scale).toFixed(1));
  const yx = Number(Math.max(11, Math.min(ox, fp.hasXY ? px : ox) - 9).toFixed(1));

  const gridLines: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const step = bedX > 400 || bedY > 400 ? 50 : 25;
  for (let m = step; m < bedX; m += step) {
    const gx = Number((ox + m * scale).toFixed(1));
    gridLines.push({ x1: gx, y1: oy, x2: gx, y2: Number((oy + bh).toFixed(1)) });
  }
  for (let m = step; m < bedY; m += step) {
    const gy = Number((oy + m * scale).toFixed(1));
    gridLines.push({ x1: ox, y1: gy, x2: Number((ox + bw).toFixed(1)), y2: gy });
  }

  const fitsXY = fp.fitsX && fp.fitsY;
  const fill = fitsXY ? "var(--warn-bg)" : "var(--err-bg)";
  const stroke = fitsXY ? "var(--accent-text)" : "var(--err)";
  const hatchId = `hatch-${uid}`;
  const clipId = `outside-${uid}`;
  const labelInside = pw >= 54 && pd >= 18;
  const labelX = labelInside
    ? px + pw / 2
    : Math.min(Math.max(px + pw / 2, ox + 28), ox + bw - 28);
  const labelY = labelInside
    ? py + pd / 2 + 4
    : py + pd + 14 <= oy + bh - 4
      ? py + pd + 13
      : Math.max(oy + 12, py - 5);

  const isMachineOverflow = mode === "machine_overflow";

  return (
    <div className="fit">
      <div className="field-label">
        {isMachineOverflow
          ? STRINGS.upload.bedTravelOverflow
          : STRINGS.upload.bedOccupancy}
      </div>
      <div className="fit-svg-wrap">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          fontSize="11"
          fill="var(--text-muted)"
          role="img"
          aria-label={
            fp.hasXY
              ? isMachineOverflow
                ? STRINGS.upload.bedPlanAriaTravel(bedX, bedY, fp.widthMm, fp.depthMm)
                : STRINGS.upload.bedPlanAriaPart(bedX, bedY, fp.widthMm, fp.depthMm)
              : STRINGS.upload.bedPlanAria(bedX, bedY)
          }
        >
          <defs>
            <pattern
              id={hatchId}
              width="6"
              height="6"
              patternUnits="userSpaceOnUse"
              patternTransform="rotate(45)"
            >
              <line x1="0" y1="0" x2="0" y2="6" stroke="var(--err)" strokeWidth="1.2" />
            </pattern>
            <clipPath id={clipId}>
              <path
                d={`M0,0H${W}V${H}H0Z M${ox},${oy}V${oy + bh}H${ox + bw}V${oy}Z`}
                clipRule="evenodd"
              />
            </clipPath>
          </defs>

          <text x={W / 2} y="14" textAnchor="middle" fontSize="10.5" fontWeight="600">
            {bedX} × {bedY} mm
          </text>

          <rect
            x={ox}
            y={oy}
            width={bw}
            height={bh}
            rx="3"
            fill="var(--bg-surface)"
            stroke="var(--border-strong)"
            strokeWidth="1.2"
          />

          <g stroke="var(--bg-canvas)" strokeWidth="0.8">
            {gridLines.map((ln, i) => (
              <line key={i} x1={ln.x1} y1={ln.y1} x2={ln.x2} y2={ln.y2} />
            ))}
          </g>

          {fp.hasXY && (
            <>
              <rect
                x={px}
                y={py}
                width={pw}
                height={pd}
                rx="2"
                fill={fill}
                stroke={stroke}
                strokeWidth="1.5"
                strokeDasharray={fitsXY ? undefined : "4 3"}
              />
              {!fitsXY && (
                <rect
                  x={px}
                  y={py}
                  width={pw}
                  height={pd}
                  fill={`url(#${hatchId})`}
                  opacity="0.5"
                  clipPath={`url(#${clipId})`}
                />
              )}
              <text
                x={labelX}
                y={labelY}
                textAnchor="middle"
                fill={stroke}
                fontWeight="700"
                fontSize={labelInside ? "11" : "10"}
              >
                {fp.widthMm} × {fp.depthMm}
              </text>
            </>
          )}

          <circle cx={ox} cy={oy + bh} r="2.2" fill="var(--text-muted)" />
          <text
            x={ox + 4}
            y={oy + bh + 14}
            fontSize="9.5"
            fontWeight="600"
            fill="var(--text-muted)"
          >
            0,0
          </text>
          <g
            stroke="var(--text-muted)"
            strokeWidth="1.1"
            fill="none"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path
              d={`M${(ox + bw - 14).toFixed(1)},${(oy + bh + 11).toFixed(1)}h12m-3-2.5 3 2.5-3 2.5`}
            />
            <path
              d={`M${yx},${(oy + 27).toFixed(1)}v-11m-2.5 3 2.5-3 2.5 3`}
            />
          </g>
          <text
            x={(ox + bw - 18).toFixed(1)}
            y={oy + bh + 14}
            textAnchor="end"
            fontSize="9.5"
            fontWeight="600"
            fill="var(--text-muted)"
          >
            X
          </text>
          <text
            x={yx}
            y={oy + 10}
            textAnchor="middle"
            fontSize="9.5"
            fontWeight="600"
            fill="var(--text-muted)"
          >
            Y
          </text>
        </svg>
      </div>

      <div className="cap">
        {STRINGS.upload.bedPlanCaption(printerShortName, bedX, bedY)}
        {mode === "not_checked" ? (
          <small>{STRINGS.upload.bedNotChecked}</small>
        ) : !fp.hasXY ? (
          <small>{STRINGS.upload.bedBoundsUnavailable}</small>
        ) : fitsXY ? (
          <small>{STRINGS.upload.bedClearance(fp.marginX, fp.marginY)}</small>
        ) : (
          <small className="err-txt">
            {isMachineOverflow
              ? STRINGS.upload.bedTravelOverflowDetail(fp.overflowX, fp.overflowY)
              : STRINGS.upload.bedOverflow(fp.overflowX, fp.overflowY)}
          </small>
        )}
      </div>
    </div>
  );
}
