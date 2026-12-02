import test from "node:test";
import assert from "node:assert/strict";
import { shape, sameShape } from "../lib/shape.mjs";

test("shape records top-level types and keys, not values or lengths", () => {
  const snapshot = shape({
    b: 2,
    a: "super-secret-token",
    nested: { list: [{ id: "model-a" }, { id: "model-b" }] },
  });
  assert.equal(snapshot.type, "object");
  assert.deepEqual(snapshot.keys, ["a", "b", "nested"]);
  assert.deepEqual(snapshot.fields.a, { type: "string" });
  assert.deepEqual(snapshot.fields.b, { type: "number" });
  assert.deepEqual(snapshot.fields.nested, { type: "object" });
  assert.equal(JSON.stringify(snapshot).includes("super-secret-token"), false);
  assert.equal(JSON.stringify(snapshot).includes("model-a"), false);
  assert.equal(JSON.stringify(snapshot).includes('"length"'), false);
});

test("shape is stable across key insertion order", () => {
  assert.equal(sameShape(shape({ a: 1, b: 2 }), shape({ b: 2, a: 1 })), true);
});

test("shape is stable across host-state values and array population", () => {
  assert.equal(
    sameShape(
      shape({ model: "a", systemPrompt: "short", items: [1, 2, 3] }),
      shape({ model: "a-much-longer-model-name", systemPrompt: "much longer prompt", items: [] }),
    ),
    true,
  );
});

test("nested model configuration is opaque, not a per-model shape", () => {
  assert.equal(
    sameShape(
      shape({ model: { id: "a", baseUrl: "https://one.example", thinking: ["low"] } }),
      shape({ model: { id: "b", tokenizer: "other", compat: { x: true } } }),
    ),
    true,
  );
});

test("shape distinguishes a changed top-level field set", () => {
  assert.equal(sameShape(shape({ a: 1 }), shape({ a: 1, b: 2 })), false);
});

test("shape distinguishes a changed top-level field type", () => {
  assert.equal(sameShape(shape({ a: 1 }), shape({ a: "1" })), false);
});

test("shape distinguishes an object from an array at the root", () => {
  assert.equal(sameShape(shape({ a: 1 }), shape([1])), false);
});

test("shape wildcards a null or undefined root", () => {
  assert.equal(shape(null), "any");
  assert.equal(shape(undefined), "any");
});
