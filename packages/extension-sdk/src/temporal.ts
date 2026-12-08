declare global {
  namespace Temporal {
    type Disambiguation = "compatible" | "earlier" | "later" | "reject";

    interface Instant {
      readonly epochMilliseconds: number;
      toZonedDateTimeISO(timeZone: string): ZonedDateTime;
      toString(): string;
    }

    interface PlainDateTime {
      readonly year: number;
      readonly month: number;
      readonly day: number;
      readonly hour: number;
      readonly minute: number;
      readonly second: number;
      readonly millisecond: number;
      toZonedDateTime(
        timeZone: string,
        options?: { disambiguation?: Disambiguation }
      ): ZonedDateTime;
      toString(): string;
    }

    interface ZonedDateTime {
      readonly epochMilliseconds: number;
      readonly timeZoneId: string;
      readonly year: number;
      readonly month: number;
      readonly day: number;
      readonly hour: number;
      readonly minute: number;
      readonly second: number;
      readonly millisecond: number;
      readonly offset: string;
      toInstant(): Instant;
      toPlainDateTime(): PlainDateTime;
      with(
        fields: Partial<{
          year: number;
          month: number;
          day: number;
          hour: number;
          minute: number;
          second: number;
          millisecond: number;
        }>,
        options?: { disambiguation?: Disambiguation }
      ): ZonedDateTime;
      add(duration: {
        days?: number;
        hours?: number;
        minutes?: number;
        seconds?: number;
        milliseconds?: number;
      }): ZonedDateTime;
      toString(): string;
    }

    const Instant: {
      fromEpochMilliseconds(epochMilliseconds: number): Instant;
      from(item: string): Instant;
    };

    const PlainDateTime: {
      new (
        isoYear: number,
        isoMonth: number,
        isoDay: number,
        hour?: number,
        minute?: number,
        second?: number,
        millisecond?: number
      ): PlainDateTime;
      from(item: string): PlainDateTime;
    };

    const ZonedDateTime: {
      from(
        item: string,
        options?: { disambiguation?: Disambiguation }
      ): ZonedDateTime;
    };

    const Now: {
      instant(): Instant;
      zonedDateTimeISO(timeZone?: string): ZonedDateTime;
    };
  }
}

export {};
