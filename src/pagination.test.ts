import { expect, test } from "bun:test";
import { nextPageCursor } from "./pagination.js";

test("stops an empty page even when the service repeats its cursor", () => {
  const seen = new Set<string>();
  expect(nextPageCursor("cursor-a", "cursor-a", 0, seen)).toBeUndefined();
  expect(seen.size).toBe(0);
});

test("accepts new cursors once and stops cycles", () => {
  const seen = new Set<string>();
  expect(nextPageCursor(undefined, "cursor-a", 2, seen)).toBe("cursor-a");
  expect(nextPageCursor("cursor-a", "cursor-b", 1, seen)).toBe("cursor-b");
  expect(nextPageCursor("cursor-b", "cursor-a", 1, seen)).toBeUndefined();
});
