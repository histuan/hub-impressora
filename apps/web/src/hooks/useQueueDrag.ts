import { useLayoutEffect, useRef, type PointerEvent, type RefObject } from "react";
import { queueDragTarget, reorderIdList } from "../core/queue-view-model.js";

const THRESHOLD = 4;
const EDGE = 40;

interface Gesture {
  ids: readonly string[];
  cancel: () => void;
}

/** The DOM moves only during the gesture. React and the Hub own the actual order. */
export function useQueueDrag(
  list: RefObject<HTMLDivElement | null>,
  ids: readonly string[],
  model: string,
  enabled: boolean,
  commit: (model: string, ids: string[]) => Promise<void>,
) {
  const gesture = useRef<Gesture | null>(null);

  // Ignore routine telemetry refreshes but never overwrite another user's reorder.
  useLayoutEffect(() => {
    const current = gesture.current;
    if (current && (current.ids.length !== ids.length || current.ids.some((id, i) => ids[i] !== id))) {
      current.cancel();
    }
  }, [ids]);

  useLayoutEffect(() => () => gesture.current?.cancel(), [enabled, model]);

  return (event: PointerEvent<HTMLButtonElement>, id: string) => {
    const body = list.current;
    const panel = body?.closest<HTMLElement>(".q-panel");
    if (!enabled || !body || !panel || gesture.current || !event.isPrimary || event.button !== 0) return;
    const rows = Array.from(body.querySelectorAll<HTMLElement>("[data-draggable='true']"));
    const from = ids.indexOf(id);
    const row = rows[from];
    if (!row || rows.length < 2 || rows.length !== ids.length ||
        rows.some((el, i) => el.dataset.qid !== ids[i])) return;

    const grip: HTMLButtonElement = event.currentTarget;
    const { pointerId, clientY: startY } = event;
    const scroller = getComputedStyle(body).overflowY === "auto" ? body : panel;
    const header = panel.querySelector<HTMLElement>(".q-head-top");
    const scrollStart = scroller.scrollTop;
    const scrollLimit = scroller.scrollHeight - scroller.clientHeight;
    const gap = parseFloat(getComputedStyle(body).rowGap) || 0;
    const rects = rows.map(el => el.getBoundingClientRect());
    const strides = rects.map(rect => rect.height + gap);
    const min = rects[0]!.top - rects[from]!.top;
    const max = rects.at(-1)!.bottom - rects[from]!.bottom;
    const events = new AbortController();
    const options = { signal: events.signal };
    let y = startY;
    let active = false;
    let target = from;
    let frame = 0;

    const draw = () => {
      const dy = Math.max(min, Math.min(max, y - startY + scroller.scrollTop - scrollStart));
      row.style.transform = `translateY(${dy}px)`;
      const next = queueDragTarget(strides, from, dy);
      if (next === target) return;
      target = next;
      rows.forEach((el, i) => {
        if (i === from) return;
        const offset = i > from && i <= target ? -strides[from]!
          : i < from && i >= target ? strides[from]! : 0;
        el.style.transform = offset ? `translateY(${offset}px)` : "";
      });
    };

    function scrollAtEdge() {
      frame = 0;
      const rect = scroller.getBoundingClientRect();
      const top = scroller === panel && header ? header.getBoundingClientRect().bottom : rect.top;
      const speed = Math.min(0, y - top - EDGE) + Math.max(0, y - rect.bottom + EDGE);
      if (!speed) return;
      const before = scroller.scrollTop;
      const delta = Math.max(-15, Math.min(15, speed * 0.3));
      scroller.scrollTop = Math.max(0, Math.min(scrollLimit, before + delta));
      if (before === scroller.scrollTop) return;
      draw();
      frame = requestAnimationFrame(scrollAtEdge);
    }

    const finish = (save: boolean) => {
      if (events.signal.aborted) return;
      events.abort();
      cancelAnimationFrame(frame);
      gesture.current = null;
      body.classList.remove("q-dragging");
      row.classList.remove("is-dragging");
      for (const el of rows) el.style.removeProperty("transform");
      if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
      if (!save && active) scroller.scrollTop = scrollStart;
      if (!save || !active || from === target || !grip.isConnected) return;
      void commit(model, reorderIdList(ids, id, ids[target]!, target < from ? "before" : "after"));
    };

    const cancel = () => finish(false);
    grip.setPointerCapture(pointerId);
    gesture.current = { ids, cancel };
    grip.addEventListener("pointermove", e => {
      if (e.pointerId !== pointerId) return;
      y = e.clientY;
      if (!active) {
        if (Math.abs(y - startY) < THRESHOLD) return;
        active = true;
        body.classList.add("q-dragging");
        row.classList.add("is-dragging");
      }
      draw();
      if (!frame) frame = requestAnimationFrame(scrollAtEdge);
    }, options);
    grip.addEventListener("pointerup", e => {
      if (e.pointerId !== pointerId) return;
      if (active) {
        y = e.clientY;
        draw();
      }
      finish(true);
    }, options);
    grip.addEventListener("pointercancel", cancel, options);
    grip.addEventListener("lostpointercapture", cancel, options);
    scroller.addEventListener("scroll", () => { if (active) draw(); }, options);
    window.addEventListener("blur", cancel, options);
    window.addEventListener("resize", cancel, options);
    document.addEventListener("visibilitychange", cancel, options);
    window.addEventListener("keydown", e => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }, { ...options, capture: true });
  };
}
