/** A photo this old is stale. A request this old no longer holds its place. */
export const FRAME_STALE_MS = 30_000;

// The Hub accepts 120 photos a minute per user. By itself a page asks for up to
// 48: 8 at once, then one every 1.5 s. Two pages still leave room for the
// photos that someone asks for. Those never wait: the automatic ones pause to
// make up for them. The page never owes more than 10 photos, so that pause ends
// about 4.5 s after the last request, however many there were.
const PHOTO_EVERY_MS = 1_500;
const PHOTOS_AT_ONCE = 8;
const PHOTOS_OWED = 10;
const CHECK_EVERY_MS = 250;

export interface CameraTurn {
  readonly element: Element;
  /** Changes the photo's address. */
  readonly load: () => void;
  /** Time between automatic photos. 0 loads one only when it is wanted. */
  repeatMs: number;
  /** Whether coming back to the tab asks for a new photo. */
  refreshOnReturn: boolean;
  onScreen: boolean;
  wanted: boolean;
  loading: boolean;
  startedAt: number;
}

/** Decides when each camera on the page may ask the Hub for a photo. */
export class CameraSchedule {
  private readonly turns = new Map<Element, CameraTurn>();
  private observer: IntersectionObserver | null = null;
  private timer: number | undefined;
  private paidUntil = 0;
  private session = 0;

  /** The pace carries over from page to page, but not to another sign-in session. */
  add(element: Element, load: () => void, session: number): CameraTurn {
    if (session !== this.session) {
      this.session = session;
      this.paidUntil = 0;
    }
    const turn: CameraTurn = {
      element,
      load,
      repeatMs: 0,
      refreshOnReturn: false,
      onScreen: false,
      wanted: true,
      loading: false,
      startedAt: 0,
    };
    if (!this.observer) {
      this.observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const seen = this.turns.get(entry.target);
          if (seen) seen.onScreen = entry.isIntersecting;
        }
        this.check();
      });
      this.timer = window.setInterval(this.check, CHECK_EVERY_MS);
      document.addEventListener("visibilitychange", this.handleVisibility);
    }
    this.turns.set(element, turn);
    this.observer.observe(element);
    return turn;
  }

  remove(turn: CameraTurn): void {
    this.turns.delete(turn.element);
    this.observer?.unobserve(turn.element);
    if (this.turns.size > 0) return;
    this.observer?.disconnect();
    this.observer = null;
    window.clearInterval(this.timer);
    document.removeEventListener("visibilitychange", this.handleVisibility);
  }

  /** Starts a photo now, whatever the pace. */
  start(turn: CameraTurn): void {
    const now = performance.now();
    this.paidUntil = Math.min(
      Math.max(now, this.paidUntil) + PHOTO_EVERY_MS,
      now + PHOTOS_OWED * PHOTO_EVERY_MS,
    );
    turn.wanted = false;
    turn.loading = true;
    turn.startedAt = now;
    turn.load();
  }

  private readonly handleVisibility = (): void => {
    if (document.visibilityState !== "visible") return;
    for (const turn of this.turns.values()) {
      if (turn.refreshOnReturn) turn.wanted = true;
    }
    this.check();
  };

  private readonly check = (): void => {
    if (document.visibilityState !== "visible") return;
    const now = performance.now();
    // An open dialog covers the page: only its own camera loads, and it does not wait.
    const dialogOpen = document.querySelector("dialog[open]") !== null;
    const due = [...this.turns.values()]
      .filter((turn) => {
        const shown = dialogOpen
          ? turn.element.closest("dialog[open]") !== null
          : turn.onScreen;
        const age = now - turn.startedAt;
        if (!shown || (turn.loading && age < FRAME_STALE_MS)) return false;
        return turn.wanted || (turn.repeatMs > 0 && age >= turn.repeatMs);
      })
      .sort((a, b) => a.startedAt - b.startedAt);

    for (const turn of due) {
      const waiting = this.paidUntil - now;
      if (!dialogOpen && waiting > (PHOTOS_AT_ONCE - 1) * PHOTO_EVERY_MS) return;
      this.start(turn);
    }
  };
}

export const cameraSchedule = new CameraSchedule();
