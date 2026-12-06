"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import * as Popover from "@radix-ui/react-popover";
import { useChat } from "@ai-sdk/react";
import { Loader2, MessageCircle, Send, X } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { CHAT_INTERRUPTED_MESSAGE, CHAT_QUESTION_MAX_CHARACTERS, internalChatPath } from "@/lib/chatbot/client-policy";
import { ChatWidgetTransport } from "@/lib/chatbot/client-transport";

const SUGGESTIONS = ["Sân nào còn trống tối nay?", "Chính sách hủy sân thế nào?", "Đơn đặt sân của tôi"];

// Chỉ biến [chữ](/đường-dẫn-nội-bộ) thành link; mọi thứ khác hiển thị dạng chữ thường.
function RichText({ text }: { text: string }) {
  const parts = text.split(/(\[[^\]]+\]\(\/[^)\s]*\))/g);
  return (
    <>
      {parts.map((part, i) => {
        const m = part.match(/^\[([^\]]+)\]\((\/[^)\s]*)\)$/);
        return m && typeof location !== "undefined" && internalChatPath(m[2], location.origin) ? (
          <Link key={i} href={m[2]} className="font-semibold text-court-600 underline dark:text-court-300">{m[1]}</Link>
        ) : (
          <Fragment key={i}>{part.replace(/\*\*/g, "")}</Fragment>
        );
      })}
    </>
  );
}

function errorText(error: Error | undefined) {
  if (!error) return "";
  // Lỗi HTTP đến dạng JSON {message}; lỗi giữa luồng đến dạng chữ thuần từ onError của route.
  try { return JSON.parse(error.message).message || "Trợ lý đang bận, vui lòng thử lại."; } catch { return error.message || "Trợ lý đang bận, vui lòng thử lại."; }
}

export function ChatWidget() {
  const { user, isLoading } = useAuth();
  // Chờ xác thực xong; key mới bỏ toàn bộ tin nhắn, bản nháp và lỗi của tài khoản cũ.
  if (isLoading) return null;
  const chatId = user ? `smashbook-chat:user:${user.id}` : "smashbook-chat:guest";
  return <ScopedChatWidget key={chatId} chatId={chatId} />;
}

function ScopedChatWidget({ chatId }: { chatId: string }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState("");
  const [interruption, setInterruption] = useState("");
  const [transport] = useState(() => new ChatWidgetTransport());
  const active = useRef(true);
  const { messages, sendMessage, stop, status, error } = useChat({
    id: chatId,
    transport,
    onFinish: ({ isAbort, isDisconnect }) => {
      if (active.current && (isAbort || isDisconnect)) setInterruption(CHAT_INTERRUPTED_MESSAGE);
    },
  });
  const listRef = useRef<HTMLDivElement>(null);
  const busy = status === "submitted" || status === "streaming";
  const last = messages[messages.length - 1];
  // Luồng có thể đóng mà không có chữ và không báo lỗi (vd. bị ngắt giữa chừng).
  const noReply = status === "ready" && !error && !interruption && last && (last.role === "user" || !last.parts.some(p => p.type === "text" && p.text.trim()));

  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight }); }, [messages, status]);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      void stop();
    };
  }, [stop]);

  if (pathname.startsWith("/admin") || pathname.startsWith("/venue-operations") || pathname.startsWith("/checkout")) return null;

  const send = (text: string) => {
    const value = text.trim();
    if (!value || busy) return;
    setInterruption("");
    void sendMessage({ text: value.slice(0, CHAT_QUESTION_MAX_CHARACTERS) });
    setInput("");
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-label={open ? "Đóng trợ lý ảo" : "Mở trợ lý ảo"}
          className="fixed bottom-24 right-4 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-court-600 text-white shadow-lg transition hover:bg-court-700 focus:outline-none focus-visible:ring-4 focus-visible:ring-court-300 lg:bottom-6 lg:right-6"
        >
          {open ? <X className="h-6 w-6" /> : <MessageCircle className="h-6 w-6" />}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          side="top"
          align="end"
          sideOffset={12}
          aria-label="Trợ lý ảo đặt sân"
          className="z-50 flex h-[min(70vh,560px)] w-[min(calc(100vw-2rem),380px)] flex-col overflow-hidden rounded-2xl border border-border bg-surface text-ink shadow-2xl"
        >
          <div className="bg-court-600 px-4 py-3 text-white">
            <p className="font-semibold">Trợ lý đặt sân</p>
            <p className="text-xs text-court-100">Hỏi về sân trống, giá, HLV, ưu đãi, chính sách</p>
          </div>

          <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto p-4 text-sm" aria-live="polite">
            {messages.length === 0 && (
              <div className="space-y-2">
                <p className="text-muted">Xin chào! Mình có thể giúp gì cho bạn?</p>
                {SUGGESTIONS.map(s => (
                  <button key={s} type="button" onClick={() => send(s)} className="block w-full rounded-xl border border-border px-3 py-2 text-left hover:bg-court-50 dark:hover:bg-court-950">
                    {s}
                  </button>
                ))}
              </div>
            )}
            {messages.map(m => {
              const text = m.parts.map(p => (p.type === "text" ? p.text : "")).join("");
              if (!text) return null;
              return (
                <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex justify-start"}>
                  <div className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-2 ${m.role === "user" ? "bg-court-600 text-white" : "bg-mist text-ink dark:bg-court-950"}`}>
                    {m.role === "user" ? text : <RichText text={text} />}
                  </div>
                </div>
              );
            })}
            {busy && <p className="flex items-center gap-2 text-muted"><Loader2 className="h-4 w-4 animate-spin" /> Đang trả lời…</p>}
            {error && <p role="alert" className="text-danger">{errorText(error)}</p>}
            {!error && interruption && <p role="alert" className="text-danger">{interruption}</p>}
            {noReply && <p role="alert" className="text-danger">Không nhận được câu trả lời, vui lòng thử lại.</p>}
          </div>

          <form onSubmit={e => { e.preventDefault(); send(input); }} className="flex gap-2 border-t border-border p-3">
            <label htmlFor="chat-input" className="sr-only">Câu hỏi</label>
            <input
              id="chat-input"
              value={input}
              onChange={e => setInput(e.target.value)}
              maxLength={CHAT_QUESTION_MAX_CHARACTERS}
              placeholder="Nhập câu hỏi…"
              autoComplete="off"
              className="flex-1 rounded-xl border border-border bg-bg px-3 py-2 text-sm outline-none focus:border-court-500"
            />
            <button type="submit" disabled={busy || !input.trim()} aria-label="Gửi" className="rounded-xl bg-court-600 px-3 text-white disabled:opacity-50">
              <Send className="h-4 w-4" />
            </button>
          </form>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
