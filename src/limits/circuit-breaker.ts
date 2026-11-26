/** Consecutive failures that open the circuit. */
const FAILURE_THRESHOLD = 5;

/** How long an open circuit fails fast before letting a request try again. */
const COOL_DOWN_MS = 30_000;

/** One upstream's recent history. */
interface CircuitState {
  failures: number;
  openUntil: number;
}

/**
 * Circuit breakers for upstream providers (plan §15). After `FAILURE_THRESHOLD` failures in a row
 * a provider's circuit opens and requests fail at once, with a clear message, instead of piling up
 * behind an outage. After the cool-down, requests go through again; one success closes the
 * circuit, one more failure opens it for another cool-down.
 *
 * State is per node on purpose: each node learns about an outage from its own requests, which is
 * fast enough and needs nothing shared.
 */
export class CircuitBreaker {
  private readonly circuits = new Map<string, CircuitState>();

  constructor(
    private readonly threshold = FAILURE_THRESHOLD,
    private readonly coolDownMs = COOL_DOWN_MS,
  ) {}

  /** Milliseconds until `id` may be tried again, or 0 when its circuit is closed or cooling off. */
  openFor(id: string): number {
    const state = this.circuits.get(id);
    if (!state || state.failures < this.threshold) return 0;
    return Math.max(0, state.openUntil - Date.now());
  }

  /** Closes the circuit. */
  succeeded(id: string): void {
    this.circuits.delete(id);
  }

  /** Counts a failure, opening the circuit at the threshold. */
  failed(id: string): void {
    const state = this.circuits.get(id) ?? { failures: 0, openUntil: 0 };
    state.failures += 1;
    if (state.failures >= this.threshold)
      state.openUntil = Date.now() + this.coolDownMs;
    this.circuits.set(id, state);
  }
}
