/**
 * Temporizador para dormir: tras un tiempo (o al acabar la canción actual)
 * Bemol para la música y se sale. El reloj y los timers son inyectables
 * para poder probarlo sin esperar.
 */

export type SleepState = { mode: "off" } | { mode: "timer"; endsAt: number } | { mode: "endOfTrack" };

type Clock = {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const SLEEP_MAX_MS = 12 * 60 * 60_000;

export class SleepTimer {
  private state: SleepState = { mode: "off" };
  private handle: unknown = null;

  constructor(
    private readonly onFire: () => void,
    private readonly clock: Clock = realClock,
  ) {}

  get status(): SleepState {
    return this.state;
  }

  get remainingMs(): number {
    return this.state.mode === "timer" ? Math.max(0, this.state.endsAt - this.clock.now()) : 0;
  }

  /** Programa la parada dentro de `ms` (acotado a 12 h). */
  start(ms: number): number {
    this.cancel();
    const delay = Math.min(SLEEP_MAX_MS, Math.max(1_000, Math.round(ms)));
    this.state = { mode: "timer", endsAt: this.clock.now() + delay };
    this.handle = this.clock.setTimeout(() => this.fire(), delay);
    return delay;
  }

  /** Para cuando termine la canción que suena (lo comprueba el reproductor con `takeEndOfTrack`). */
  atEndOfTrack(): void {
    this.cancel();
    this.state = { mode: "endOfTrack" };
  }

  /** Si estaba en modo "al acabar la canción", lo consume y devuelve true. */
  takeEndOfTrack(): boolean {
    if (this.state.mode !== "endOfTrack") return false;
    this.state = { mode: "off" };
    return true;
  }

  cancel(): boolean {
    const wasActive = this.state.mode !== "off";
    if (this.handle !== null) this.clock.clearTimeout(this.handle);
    this.handle = null;
    this.state = { mode: "off" };
    return wasActive;
  }

  private fire(): void {
    this.handle = null;
    this.state = { mode: "off" };
    this.onFire();
  }
}
