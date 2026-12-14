import {
  useEffect,
  useId,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
} from "react";
import type { PrinterWithStatus } from "../api/types.js";
import {
  splitHighlightSegments,
  type PrinterSuggestionItem,
} from "../core/printer-view-model.js";
import { STRINGS } from "../strings/pt-br.js";
import { Icon } from "./Icon.js";
import { PrinterStatusBadge } from "./PrinterStatusBadge.js";

export interface PrinterSearchBoxProps {
  value: string;
  suggestions: readonly PrinterSuggestionItem[];
  printersById: ReadonlyMap<string, PrinterWithStatus>;
  nowMs?: number | undefined;
  onChange: (nextValue: string) => void;
  onSelectSuggestion: (suggestion: PrinterSuggestionItem) => void;
}

function HighlightedText({ text, query }: { text: string; query: string }) {
  const segments = splitHighlightSegments(text, query);
  return (
    <>
      {segments.map((seg, idx) =>
        seg.match ? (
          <mark key={idx} className="search-hl">
            {seg.text}
          </mark>
        ) : (
          <span key={idx}>{seg.text}</span>
        ),
      )}
    </>
  );
}

export function PrinterSearchBox({
  value,
  suggestions,
  printersById,
  nowMs,
  onChange,
  onSelectSuggestion,
}: PrinterSearchBoxProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listId = useId();

  const hasQuery = value.trim().length > 0;
  const showDropdown = open && hasQuery;
  const hasSuggestions = suggestions.length > 0;

  useEffect(() => {
    setActiveIndex((prev) => (prev >= suggestions.length ? -1 : prev));
  }, [suggestions.length]);

  useEffect(() => {
    if (!showDropdown || activeIndex < 0) return;
    optionRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [showDropdown, activeIndex]);

  const handleSelect = (item: PrinterSuggestionItem) => {
    onSelectSuggestion(item);
    setOpen(false);
    setActiveIndex(-1);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      if (!hasQuery) return;
      e.preventDefault();
      setOpen(true);
      if (hasSuggestions) {
        setActiveIndex((prev) => (prev + 1) % suggestions.length);
      }
      return;
    }

    if (e.key === "ArrowUp") {
      if (!hasQuery) return;
      e.preventDefault();
      setOpen(true);
      if (hasSuggestions) {
        setActiveIndex((prev) =>
          prev <= 0 ? suggestions.length - 1 : prev - 1,
        );
      }
      return;
    }

    if (e.key === "Enter") {
      if (showDropdown && activeIndex >= 0) {
        const picked = suggestions[activeIndex];
        if (picked) {
          e.preventDefault();
          handleSelect(picked);
        }
      } else if (showDropdown) {
        setOpen(false);
      }
      return;
    }

    if (e.key === "Escape") {
      if (showDropdown) {
        e.preventDefault();
        setOpen(false);
        setActiveIndex(-1);
      } else if (value.length > 0) {
        e.preventDefault();
        onChange("");
      }
    }
  };

  const handleBlur = (e: FocusEvent<HTMLDivElement>) => {
    const nextTarget = e.relatedTarget as Node | null;
    if (!nextTarget || !containerRef.current?.contains(nextTarget)) {
      setOpen(false);
      setActiveIndex(-1);
    }
  };

  const activeDescendant =
    showDropdown && activeIndex >= 0 && suggestions[activeIndex]
      ? `${listId}-opt-${activeIndex}`
      : undefined;

  const liveAnnouncement = !showDropdown
    ? ""
    : hasSuggestions
      ? STRINGS.dashboard.searchLiveMatches(suggestions.length)
      : STRINGS.dashboard.searchNoSuggestions;

  return (
    <div
      ref={containerRef}
      className="search-box search-box-has-dropdown"
      onBlur={handleBlur}
    >
      <Icon name="search" size="sm" />
      <input
        ref={inputRef}
        type="search"
        role="combobox"
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded={showDropdown && hasSuggestions}
        aria-controls={showDropdown && hasSuggestions ? listId : undefined}
        aria-activedescendant={activeDescendant}
        value={value}
        onFocus={() => {
          if (value.trim().length > 0) {
            setOpen(true);
          }
        }}
        onChange={(e) => {
          const next = e.target.value;
          onChange(next);
          setOpen(next.trim().length > 0);
          setActiveIndex(-1);
        }}
        onKeyDown={handleKeyDown}
        placeholder={STRINGS.dashboard.searchPlaceholder}
        aria-label={STRINGS.dashboard.searchAria}
      />

      {value.length > 0 && (
        <button
          type="button"
          className="search-clear-btn"
          aria-label={STRINGS.dashboard.searchClearAria}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onChange("");
            setOpen(false);
            setActiveIndex(-1);
            inputRef.current?.focus();
          }}
        >
          <Icon name="x" size="sm" />
        </button>
      )}

      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {liveAnnouncement}
      </div>

      {showDropdown &&
        (hasSuggestions ? (
          <div
            id={listId}
            className="search-suggestions"
            role="listbox"
            aria-label={STRINGS.dashboard.searchSuggestionsAria}
          >
            {suggestions.map((item, idx) => {
              const full = printersById.get(item.printerId);
              const isActive = idx === activeIndex;
              return (
                <button
                  key={item.printerId}
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  id={`${listId}-opt-${idx}`}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isActive}
                  className={`search-suggestion-item${isActive ? " is-active" : ""}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSelect(item)}
                >
                  <span className="search-sugg-bay">{item.bayIndex}</span>
                  <span className="search-sugg-main">
                    <span className="search-sugg-name trunc">
                      <HighlightedText text={item.name} query={value} />
                    </span>
                    <span className="search-sugg-sub trunc">
                      {item.matchedFilename ? (
                        <span className="mono">
                          <HighlightedText
                            text={item.matchedFilename}
                            query={value}
                          />
                        </span>
                      ) : (
                        <>
                          <HighlightedText text={item.model} query={value} />
                          {" · "}
                          {item.adapterLabel}
                        </>
                      )}
                    </span>
                  </span>
                  {full && (
                    <PrinterStatusBadge
                      profile={full.profile}
                      status={full.status}
                      nowMs={nowMs}
                    />
                  )}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="search-suggestions">
            <div className="search-suggestion-empty">
              <Icon name="search" size="sm" />
              <span>{STRINGS.dashboard.searchNoSuggestions}</span>
            </div>
          </div>
        ))}
    </div>
  );
}
