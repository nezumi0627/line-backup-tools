import { expect, test } from "bun:test";
import { findIosMediaFile, metadataTokens } from "./ios-media.js";

test("matches a backup media file from nested LINE metadata tokens", () => {
  const file = { fileID: "1", domain: "LINE", relativePath: "Library/Caches/Attachments/media-abcdef123456.jpg", size: 12, localPath: "x", manifest: {} };
  const metadata = { content: { objectId: "abcdef123456" } };
  expect(metadataTokens(metadata)).toContain("abcdef123456");
  expect(findIosMediaFile(["message-id", ...metadataTokens(metadata)], [file])).toBe(file);
});
