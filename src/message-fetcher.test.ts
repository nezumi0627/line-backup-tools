import { describe, expect, test } from "bun:test";
import { createMessageFetcher } from "../vendor/protocol-stack/client/features/chat/fetcher.ts";

describe("createMessageFetcher", () => {
  test("returns an empty page when there are no earlier messages", async () => {
    const client = {
      base: {
        talk: {
          getMessageBoxes: async () => ({ messageBoxes: [{ id: "chat-1", lastDeliveredMessageId: { deliveredTime: 1, messageId: 1 } }] }),
          getPreviousMessagesV2WithRequest: async () => [],
        },
      },
    };
    const chat = { mid: "chat-1" };

    const fetcher = await createMessageFetcher(client as never, chat as never);

    expect(await fetcher.fetch(100)).toEqual([]);
  });

  test("uses the chat MID when the message-box list does not include the chat", async () => {
    let request: unknown;
    const client = {
      base: {
        talk: {
          getMessageBoxes: async () => ({ messageBoxes: [] }),
          getPreviousMessagesV2WithRequest: async (value: unknown) => { request = value; return []; },
        },
      },
    };
    const fetcher = await createMessageFetcher(client as never, { mid: "chat-2" } as never);

    expect(await fetcher.fetch(50)).toEqual([]);
    expect(request).toMatchObject({ request: { messageBoxId: "chat-2", messagesCount: 50 } });
  });

  test("returns encrypted raw messages when E2EE decryption fails", async () => {
    const raw = {
      id: "42",
      deliveredTime: 123,
      contentType: "NONE",
      contentMetadata: { e2eeVersion: "2" },
      text: "encrypted-payload",
      from: { type: "USER", id: "sender" },
      to: { type: "USER", id: "chat-3" },
    };
    const client = {
      base: {
        talk: {
          getMessageBoxes: async () => ({ messageBoxes: [{ id: "chat-3", lastDeliveredMessageId: { deliveredTime: 123, messageId: 42 } }] }),
          getPreviousMessagesV2WithRequest: async () => [raw],
        },
        e2ee: { decryptE2EEMessage: async () => { throw new Error("bad key"); } },
      },
    };
    const fetcher = await createMessageFetcher(client as never, { mid: "chat-3" } as never);

    const [message] = await fetcher.fetch(1);

    expect(message?.raw).toBe(raw);
    expect((message as unknown as { _decryptionError?: string })._decryptionError).toContain("bad key");
  });

  test("stops when the service repeats the same history boundary", async () => {
    const message = { id: "42", deliveredTime: 123, contentType: "NONE", contentMetadata: {}, text: "hello" };
    const client = {
      base: {
        talk: {
          getMessageBoxes: async () => ({ messageBoxes: [{ id: "chat-4", lastDeliveredMessageId: { deliveredTime: 123, messageId: 42 } }] }),
          getPreviousMessagesV2WithRequest: async () => [message],
        },
      },
    };
    const fetcher = await createMessageFetcher(client as never, { mid: "chat-4" } as never);

    expect(await fetcher.fetch(10)).toHaveLength(1);
    expect(await fetcher.fetch(10)).toEqual([]);
  });
});
