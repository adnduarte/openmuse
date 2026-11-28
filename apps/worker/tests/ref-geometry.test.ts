import assert from "node:assert/strict";
import test from "node:test";

import { centroBoundingBox } from "../src/ref-geometry.ts";

const viewport = { width: 1280, height: 800 };

test("centro de un bounding-box visible", () => {
  assert.deepEqual(centroBoundingBox({ x: 100, y: 50, width: 200, height: 100 }, viewport), {
    x: 200,
    y: 100,
  });
  assert.deepEqual(centroBoundingBox({ x: 0, y: 0, width: 10, height: 10 }, viewport), {
    x: 5,
    y: 5,
  });
  assert.deepEqual(centroBoundingBox({ x: 10.5, y: 20.25, width: 101, height: 51 }, viewport), {
    x: 61,
    y: 45.75,
  });
});

test("un box parcialmente recortado sigue siendo accionable si su centro está dentro", () => {
  assert.deepEqual(centroBoundingBox({ x: -20, y: -20, width: 100, height: 100 }, viewport), {
    x: 30,
    y: 30,
  });
  assert.deepEqual(centroBoundingBox({ x: 1200, y: 760, width: 79, height: 39 }, viewport), {
    x: 1239.5,
    y: 779.5,
  });
});

test("box ausente, sin área o con valores no finitos no es accionable", () => {
  assert.equal(centroBoundingBox(null, viewport), null);
  assert.equal(centroBoundingBox(undefined, viewport), null);
  assert.equal(centroBoundingBox({ x: 10, y: 10, width: 0, height: 10 }, viewport), null);
  assert.equal(centroBoundingBox({ x: 10, y: 10, width: 10, height: 0 }, viewport), null);
  assert.equal(centroBoundingBox({ x: 10, y: 10, width: -10, height: 10 }, viewport), null);
  assert.equal(centroBoundingBox({ x: 10, y: 10, width: 10, height: -10 }, viewport), null);
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(centroBoundingBox({ x: value, y: 10, width: 10, height: 10 }, viewport), null);
    assert.equal(centroBoundingBox({ x: 10, y: value, width: 10, height: 10 }, viewport), null);
    assert.equal(centroBoundingBox({ x: 10, y: 10, width: value, height: 10 }, viewport), null);
    assert.equal(centroBoundingBox({ x: 10, y: 10, width: 10, height: value }, viewport), null);
  }
});

test("un centro fuera del viewport no es accionable", () => {
  assert.equal(centroBoundingBox({ x: -100, y: 100, width: 50, height: 50 }, viewport), null);
  assert.equal(centroBoundingBox({ x: 100, y: -100, width: 50, height: 50 }, viewport), null);
  assert.equal(centroBoundingBox({ x: 1270, y: 100, width: 50, height: 50 }, viewport), null);
  assert.equal(centroBoundingBox({ x: 100, y: 790, width: 50, height: 50 }, viewport), null);
  // El borde derecho/inferior exacto queda fuera (coordenadas 0..width-1).
  assert.equal(centroBoundingBox({ x: 1260, y: 100, width: 40, height: 40 }, viewport), null);
  assert.equal(centroBoundingBox({ x: 100, y: 780, width: 40, height: 40 }, viewport), null);
});

test("un viewport inválido no produce un punto de acción", () => {
  const box = { x: 10, y: 10, width: 10, height: 10 };
  assert.equal(centroBoundingBox(box, { width: 0, height: 800 }), null);
  assert.equal(centroBoundingBox(box, { width: 1280, height: 0 }), null);
  assert.equal(centroBoundingBox(box, { width: -1, height: 800 }), null);
  assert.equal(centroBoundingBox(box, { width: Number.NaN, height: 800 }), null);
});
