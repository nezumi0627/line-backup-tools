import { emitKeypressEvents } from "node:readline";
import { stdin, stdout } from "node:process";
import type { Readable, Writable } from "node:stream";

type RawInput = Readable & {
  isTTY?: boolean;
  setRawMode?: (enabled: boolean) => void;
};

export async function readHiddenInput(
  prompt: string,
  input: RawInput = stdin,
  output: Writable = stdout,
): Promise<string> {
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    throw new Error("Hidden input requires an interactive terminal");
  }

  output.write(prompt);
  emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  let value = "";
  let onKeypress: ((sequence: string, key: { name?: string; ctrl?: boolean; meta?: boolean }) => void) | undefined;

  try {
    return await new Promise<string>((resolve, reject) => {
      onKeypress = (sequence, key) => {
        if (key.ctrl && key.name === "c") {
          reject(new Error("Cancelled"));
        } else if (key.name === "return" || sequence === "\r" || sequence === "\n") {
          resolve(value);
        } else if (key.name === "backspace" || sequence === "\u007f") {
          value = value.slice(0, -1);
        } else if (sequence && !key.ctrl && !key.meta) {
          value += sequence;
        }
      };
      input.on("keypress", onKeypress);
    });
  } finally {
    if (onKeypress) input.off("keypress", onKeypress);
    input.setRawMode(false);
    output.write("\n");
  }
}
