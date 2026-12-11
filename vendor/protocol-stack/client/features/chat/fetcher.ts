import type { Client } from "../../client.ts";
import type { Chat } from "./mod.ts";
import type * as line from "@vyline/line-types";
import { TalkMessage } from "../message/mod.js";

export interface MessageFetcher {
  fetch: (limit: number) => Promise<TalkMessage[]>;
}
const messageBoxesByClient = new WeakMap<Client, Promise<line.ExtendedMessageBox[]>>();

export function fetchMessageBoxesOnce(client: Client): Promise<line.ExtendedMessageBox[]> {
  let pending = messageBoxesByClient.get(client);
  if (!pending) {
    pending = client.base.talk.getMessageBoxes({ messageBoxListRequest: {} })
      .then((result) => result.messageBoxes ?? []);
    messageBoxesByClient.set(client, pending);
  }
  return pending;
}

export const createMessageFetcher = async (client: Client, chat: Chat) => {
  const boxes = await fetchMessageBoxesOnce(client);
  const box = boxes.find((box) => box.id === chat.mid);
  const boxId = box?.id ?? chat.mid;

  let lastMessageId: line.MessageBoxV2MessageId = box?.lastDeliveredMessageId ?? {
    deliveredTime: BigInt(Date.now()),
    messageId: BigInt(Date.now()) * 1000n,
  };
  const seenBoundaries = new Set<string>();
  return {
    async fetch(limit: number) {
      const messages = await client.base.talk.getPreviousMessagesV2WithRequest({
        request: {
          messageBoxId: boxId,
          endMessageId: lastMessageId,
          messagesCount: limit,
        },
      });
      if (messages.length === 0) return [];
      const lastMessage = messages.at(-1)!;
      const boundary = `${String(lastMessage.deliveredTime)}:${lastMessage.id}`;
      if (seenBoundaries.has(boundary)) return [];
      seenBoundaries.add(boundary);
      lastMessageId = {
        deliveredTime: lastMessage.deliveredTime,
        messageId: parseInt(lastMessage.id),
      };

      return await Promise.all(messages.map(async (message) => {
        try {
          return await TalkMessage.fromRawTalk(message, client);
        } catch (error) {
          const fallback = new TalkMessage({ client, raw: message });
          Object.assign(fallback, { _decryptionError: error instanceof Error ? error.message : String(error) });
          return fallback;
        }
      }));
    },
  };
};
