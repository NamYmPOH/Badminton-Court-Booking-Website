import { DefaultChatTransport, type UIMessage } from "ai";
import { CHAT_INTERRUPTED_MESSAGE, chatHistory } from "./client-policy";

export class ChatWidgetTransport extends DefaultChatTransport<UIMessage> {
  constructor(options: { fetch?: typeof globalThis.fetch } = {}) {
    super({
      ...options,
      prepareSendMessagesRequest: ({ messages }) => ({ body: { messages: chatHistory(messages) } }),
    });
  }

  protected processResponseStream(stream: ReadableStream<Uint8Array>) {
    // AI SDK 7 bỏ qua chunk abort phía server, kể cả sau khi đã nhận một phần chữ.
    return super.processResponseStream(stream).pipeThrough(new TransformStream({
      transform(chunk, controller) {
        if (chunk.type === "abort") throw new Error(CHAT_INTERRUPTED_MESSAGE);
        controller.enqueue(chunk);
      },
    }));
  }
}
