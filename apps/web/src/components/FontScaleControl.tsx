import { useCallback, useEffect, useState } from "react";
import {
  FONT_SCALE_OPTIONS,
  type FontScalePercent,
} from "../core/font-scale.js";
import {
  getCurrentFontScale,
  setFontScale,
  subscribeExternalFontScale,
} from "../lib/font-scale.js";
import { STRINGS } from "../strings/pt-br.js";

export function FontScaleControl() {
  const [fontScale, setFontScaleState] = useState<FontScalePercent>(() =>
    getCurrentFontScale(),
  );

  useEffect(() => subscribeExternalFontScale(setFontScaleState), []);

  const handleChange = useCallback((nextScale: FontScalePercent) => {
    setFontScaleState(setFontScale(nextScale));
  }, []);

  return (
    <div className="pop-font-block">
      <div className="pop-font-copy">
        <span>{STRINGS.accountPopover.fontSizeTitle}</span>
        <small>{STRINGS.accountPopover.fontScaleLabels[fontScale]}</small>
      </div>
      <div
        className="font-scale-group"
        role="group"
        aria-label={STRINGS.accountPopover.fontSizeGroupAria}
      >
        {FONT_SCALE_OPTIONS.map((scale) => {
          const btnCopy = STRINGS.accountPopover.fontScaleButtons[scale];
          return (
            <button
              key={scale}
              type="button"
              aria-pressed={fontScale === scale}
              aria-label={btnCopy.aria}
              title={btnCopy.title}
              onClick={() => handleChange(scale)}
            >
              {btnCopy.short}
            </button>
          );
        })}
      </div>
    </div>
  );
}
