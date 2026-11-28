/**
 * Deterministic geometry for snapshot ref actions.
 *
 * The accessibility snapshot exposes opaque refs, never coordinates. When an
 * input arrives with `ref` + `snapshotId`, the browser manager scrolls the
 * marked element into view, measures its bounding box at action time and
 * clicks the center. This module keeps the math pure so it can be tested
 * without Chromium; the browser calls stay in `browser.ts`.
 */

/** Bounding box in CSS pixels, relative to the main frame viewport. */
export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Main frame viewport, in CSS pixels. */
export interface ViewportSize {
  width: number;
  height: number;
}

/** Point in CSS pixels, relative to the main frame viewport. */
export interface Point {
  x: number;
  y: number;
}

function esNumero(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Returns the center of a visible bounding box, or `null` when the element has
 * no usable area or its center falls outside the viewport. Callers must fail
 * closed instead of clicking an off-screen, clipped or zero-size target.
 */
export function centroBoundingBox(
  box: BoundingBox | null | undefined,
  viewport: ViewportSize,
): Point | null {
  if (!box) return null;
  if (!esNumero(box.x) || !esNumero(box.y)) return null;
  if (!esNumero(box.width) || !esNumero(box.height)) return null;
  if (!esNumero(viewport.width) || !esNumero(viewport.height)) return null;
  if (box.width <= 0 || box.height <= 0) return null;
  if (viewport.width <= 0 || viewport.height <= 0) return null;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (!esNumero(x) || !esNumero(y)) return null;
  if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) return null;
  return { x, y };
}
