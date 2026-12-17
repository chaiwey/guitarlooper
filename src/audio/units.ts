/** Shared level conversions. The worklet keeps its own copy -- it runs in a
 *  separate module scope on the audio thread and cannot import from here. */

export const SILENCE_DB = -100;

export function dbToGain(db: number): number {
  return 10 ** (db / 20);
}

export function gainToDb(gain: number): number {
  if (gain <= 0) return SILENCE_DB;
  return 20 * Math.log10(gain);
}

/** Map a dB value onto 0..1 for meters and faders. */
export function dbToFraction(db: number, floorDb = -60): number {
  if (db <= floorDb) return 0;
  if (db >= 0) return 1;
  return (db - floorDb) / -floorDb;
}

export function formatDb(db: number): string {
  if (db <= SILENCE_DB) return '-inf';
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)}`;
}
