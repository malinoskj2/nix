export type Clock = "core" | "memory";

export type ClockBounds = readonly [min: number, max: number];

export interface CurvePoint {
  readonly voltage: number;
  readonly frequency: number;
  readonly factoryFrequency: number;
  readonly offsetKHz: number;
}

export interface Device {
  readonly pstates: () => number[];
  readonly powerLimit: () => number;
  readonly clockOffset: (clock: Clock, pstate: number) => number;
  readonly setClockOffset: (clock: Clock, pstate: number, offset: number) => void;
  readonly voltage: () => number;
  readonly curve: () => ReadonlyMap<number, CurvePoint>;
  readonly resetCurve: () => void;
  readonly resetPowerLimit: () => void;
  readonly lock: (bounds: ClockBounds) => void;
  readonly unlock: () => void;
}

export class DriverError extends Error {}
