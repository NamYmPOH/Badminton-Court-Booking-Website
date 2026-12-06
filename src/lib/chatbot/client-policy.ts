export const CHAT_HISTORY_MAX_MESSAGES = 20;
export const CHAT_HISTORY_MAX_CHARACTERS = 16_000;
export const CHAT_MESSAGE_MAX_CHARACTERS = 2_000;
export const CHAT_QUESTION_MAX_CHARACTERS = 1_000;
export const CHAT_INTERRUPTED_MESSAGE = "Câu trả lời bị gián đoạn hoặc phản hồi quá lâu. Vui lòng thử lại.";

type HistoryInput = { role: string; parts: readonly { type: string; text?: unknown }[] };
type TextMessage = { role: "user" | "assistant"; parts: { type: "text"; text: string }[] };

// Không gửi lại tool output; ưu tiên câu hỏi mới nhất khi lịch sử đầy ngân sách.
export function chatHistory(messages: readonly HistoryInput[]): TextMessage[] {
  const recent = messages.slice(-CHAT_HISTORY_MAX_MESSAGES);
  const history: TextMessage[] = [];
  let remaining = CHAT_HISTORY_MAX_CHARACTERS;
  for (let i = recent.length - 1; i >= 0 && remaining > 0; i--) {
    const message = recent[i];
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = message.parts
      .flatMap(part => part.type === "text" && typeof part.text === "string" ? [part.text] : [])
      .join("")
      .slice(0, Math.min(CHAT_MESSAGE_MAX_CHARACTERS, remaining));
    if (!text.trim()) continue;
    history.push({ role: message.role, parts: [{ type: "text", text }] });
    remaining -= text.length;
  }
  return history.reverse();
}

export function internalChatPath(path: string, origin: string): boolean {
  if (!/^\/(?!\/)/.test(path) || /[\\\u0000-\u001f\u007f-\u009f]/.test(path)) return false;
  try {
    return new URL(path, origin).origin === origin;
  } catch {
    return false;
  }
}
