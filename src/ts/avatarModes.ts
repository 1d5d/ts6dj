/** Режимы наложения vinyl-preview. */
export const VINYL_MODES = ["crop", "contain", "ring", "stretch"] as const;
export type VinylMode = (typeof VINYL_MODES)[number];
export const DEFAULT_VINYL_MODE: VinylMode = "stretch";

export function isVinylMode(value: unknown): value is VinylMode {
  return typeof value === "string" && (VINYL_MODES as readonly string[]).includes(value);
}
