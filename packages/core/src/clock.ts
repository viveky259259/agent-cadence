export interface Clock {
  nowMs(): number;
  nowIso(): string;
  zonedNow(timezone: string): Temporal.ZonedDateTime;
}

export class SystemClock implements Clock {
  nowMs(): number {
    return Date.now();
  }

  nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  zonedNow(timezone: string): Temporal.ZonedDateTime {
    return Temporal.Instant.fromEpochMilliseconds(this.nowMs()).toZonedDateTimeISO(timezone);
  }
}

export class ManualSimulatedClock implements Clock {
  private currentMs: number;

  constructor(initialMs: number | string = Date.now()) {
    this.currentMs =
      typeof initialMs === "string" ? Date.parse(initialMs) : initialMs;
  }

  nowMs(): number {
    return this.currentMs;
  }

  nowIso(): string {
    return new Date(this.currentMs).toISOString();
  }

  zonedNow(timezone: string): Temporal.ZonedDateTime {
    return Temporal.Instant.fromEpochMilliseconds(this.currentMs).toZonedDateTimeISO(timezone);
  }

  setNowMs(ms: number | string): void {
    this.currentMs = typeof ms === "string" ? Date.parse(ms) : ms;
  }

  advanceByMs(deltaMs: number): void {
    if (deltaMs < 0) {
      throw new Error(`Cannot advance simulated clock backwards by ${deltaMs}ms`);
    }
    this.currentMs += deltaMs;
  }

  simulateSleepMs(sleepDurationMs: number): void {
    this.advanceByMs(sleepDurationMs);
  }
}
