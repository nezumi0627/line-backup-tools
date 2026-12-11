import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const INPUT_ENV = "LINE_BACKUP_DPAPI_INPUT";

async function dpapi(action: "Protect" | "Unprotect", value: string): Promise<string> {
  if (process.platform !== "win32") {
    throw new Error("Credential storage currently requires Windows DPAPI");
  }
  const expression = action === "Protect"
    ? "[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)"
    : "[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)";
  const output = action === "Protect"
    ? `[Convert]::ToBase64String(${expression})`
    : `[Text.Encoding]::UTF8.GetString(${expression})`;
  const script = `Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String($env:${INPUT_ENV}); ${output}`;
  const { stdout } = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    env: { ...process.env, [INPUT_ENV]: action === "Protect" ? Buffer.from(value).toString("base64") : value },
  });
  return stdout.trim();
}

export const protectSecret = (value: string) => dpapi("Protect", value);
export const unprotectSecret = (value: string) => dpapi("Unprotect", value);
