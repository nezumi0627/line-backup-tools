import type { ExtractedFile } from "../vendor/ios-backup/extract.js";

export function metadataTokens(value: unknown): string[] {
  if (typeof value === "string" || typeof value === "number") return [String(value)];
  if (!value || typeof value !== "object") return [];
  return Object.values(value as Record<string, unknown>).flatMap(metadataTokens);
}

export function findIosMediaFile(tokens: string[], candidates: ExtractedFile[]): ExtractedFile | undefined {
  const byName = new Map<string, ExtractedFile>();
  for (const file of candidates) {
    const name = file.relativePath.split(/[\\/]/).pop()?.toLowerCase();
    if (name && !byName.has(name)) byName.set(name, file);
    const stem = name?.replace(/\.[^.]+$/, "");
    if (stem && !byName.has(stem)) byName.set(stem, file);
  }
  const exact = tokens.map((token) => byName.get(token.toLowerCase())).find(Boolean);
  if (exact) return exact;
  for (const token of tokens) {
    const normalized = token.toLowerCase();
    if (normalized.length < 8) continue;
    const match = candidates.find((file) => file.relativePath.toLowerCase().includes(normalized));
    if (match) return match;
  }
  return undefined;
}

export function isIosMediaContentType(type: number): boolean {
  return [1, 2, 3, 7, 14].includes(type);
}

export function iosMediaContentType(type: number): string {
  return ({ 1: "IMAGE", 2: "VIDEO", 3: "AUDIO", 7: "STICKER", 14: "FILE" } as Record<number, string>)[type] ?? "UNKNOWN";
}

export function iosMediaMimeType(path: string, kind: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (/\.(jpg|jpeg)$/.test(lower)) return "image/jpeg";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (/\.(m4a|aac)$/.test(lower)) return "audio/mp4";
  if (kind === "IMAGE" || kind === "STICKER") return "image/jpeg";
  if (kind === "VIDEO") return "video/mp4";
  if (kind === "AUDIO") return "audio/mp4";
  return "application/octet-stream";
}
