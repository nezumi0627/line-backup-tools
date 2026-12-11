import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { readHiddenInput } from "./hidden-input.js";

test("reads hidden input through Enter and restores terminal mode", async () => {
  const input = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode: (enabled: boolean) => void };
  input.isTTY = true;
  const modeChanges: boolean[] = [];
  input.setRawMode = (enabled) => modeChanges.push(enabled);
  const output = new PassThrough();
  const outputChunks: Buffer[] = [];
  output.on("data", (chunk: Buffer) => outputChunks.push(chunk));

  const pending = readHiddenInput("Secret: ", input, output);
  input.write("example-secret\r");

  expect(await pending).toBe("example-secret");
  expect(Buffer.concat(outputChunks).toString()).toBe("Secret: \n");
  expect(modeChanges).toEqual([true, false]);
});
