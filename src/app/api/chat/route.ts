import { convertToModelMessages, createUIMessageStreamResponse, isStepCount, streamText, type UIMessageChunk } from "ai";
import { google } from "@ai-sdk/google";
import { z } from "zod";
import { assertSameOrigin } from "@/lib/admin-policy";
import { requirePaymentUser } from "@/lib/payment-session";
import { redisConnection } from "@/lib/public-cache";
import { PaymentError, paymentErrorResponse, readPaymentBody } from "@/lib/sepay";
import { overChatLimit } from "@/lib/chatbot/rate-limit";
import { CHAT_QUESTION_MAX_CHARACTERS, chatHistory } from "@/lib/chatbot/client-policy";
import { chatSystemPrompt } from "@/lib/chatbot/system-prompt";
import { chatTools } from "@/lib/chatbot/tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const CHAT_DEADLINE_MS = 50_000;
const TIMEOUT_MESSAGE = "Trợ lý phản hồi quá lâu. Vui lòng thử lại.";
const STREAM_ERROR_MESSAGE = "Trợ lý đang bận hoặc câu trả lời bị gián đoạn. Vui lòng thử lại.";

const bodySchema = z.object({
  messages: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    parts: z.array(z.object({ type: z.string(), text: z.unknown().optional() })).max(50),
  })).min(1).max(100),
});

function untilAborted<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: () => void;
  return new Promise<T>((resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    operation.then(resolve, reject);
  }).finally(() => signal.removeEventListener("abort", abort));
}

function withStreamDeadline(source: ReadableStream<UIMessageChunk>, signal: AbortSignal, deadline: AbortSignal) {
  const reader = source.getReader();
  let canceled = false;

  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      try {
        const { done, value } = await untilAborted(reader.read(), signal);
        if (canceled) return;
        signal.throwIfAborted();
        if (done) {
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        if (canceled) return;
        controller.enqueue({ type: "error", errorText: deadline.aborted ? TIMEOUT_MESSAGE : STREAM_ERROR_MESSAGE });
        controller.close();
        void reader.cancel(error).catch(() => {});
      }
    },
    cancel(reason) {
      canceled = true;
      return reader.cancel(reason);
    },
  });
}

export async function POST(request: Request) {
  // Để lại thời gian gửi lỗi trước giới hạn 60 giây, kể cả khi đọc body, DB hoặc Redis chậm.
  const deadline = AbortSignal.timeout(CHAT_DEADLINE_MS);
  const signal = AbortSignal.any([request.signal, deadline]);
  try {
    assertSameOrigin(request);
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) throw new PaymentError(503, "Trợ lý ảo đang tạm ngưng.");

    let body: unknown;
    try { body = JSON.parse((await untilAborted(readPaymentBody(request, 256 * 1024), signal)).toString("utf8")); } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof PaymentError) throw error;
      throw new PaymentError(400, "JSON không hợp lệ.");
    }
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) throw new PaymentError(400, "Tin nhắn không hợp lệ.");

    let userId: string | null = null;
    try { userId = await untilAborted(requirePaymentUser(), signal); } catch (error) {
      if (!(error instanceof PaymentError) || ![401, 503].includes(error.status)) throw error;
    }
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0].trim()
      || request.headers.get("x-real-ip")?.trim() || "unknown";
    const limitKeys = [`ip:${ip}`];
    if (userId) limitKeys.push(`user:${userId}`);
    const redis = await untilAborted(redisConnection(true), signal);
    if (await untilAborted(overChatLimit(redis, limitKeys), signal)) {
      throw new PaymentError(429, "Bạn gửi hơi nhanh, vui lòng thử lại sau ít phút.");
    }

    const last = parsed.data.messages.at(-1);
    if (last?.role !== "user") throw new PaymentError(400, "Thiếu câu hỏi.");
    const question = last.parts.map(part => part.type === "text" && typeof part.text === "string" ? part.text : "").join("");
    if (!question.trim()) throw new PaymentError(400, "Thiếu câu hỏi.");
    if (question.length > CHAT_QUESTION_MAX_CHARACTERS) {
      throw new PaymentError(400, `Câu hỏi tối đa ${CHAT_QUESTION_MAX_CHARACTERS} ký tự.`);
    }

    // Áp lại ngân sách ở server và bỏ dữ liệu tool do client gửi.
    const messages = await untilAborted(convertToModelMessages(chatHistory(parsed.data.messages)), signal);
    const modelId = process.env.CHAT_MODEL || "gemini-3.5-flash-lite";
    const result = streamText({
      model: google(modelId),
      // Suy nghĩ dài + hàng đợi gói miễn phí từng làm vượt giới hạn thời gian của Vercel.
      providerOptions: modelId.includes("flash") ? { google: { thinkingConfig: { thinkingLevel: "minimal" } } } : undefined,
      abortSignal: signal,
      maxRetries: 1,
      instructions: chatSystemPrompt(Boolean(userId)),
      messages,
      tools: chatTools(userId),
      stopWhen: isStepCount(5),
      maxOutputTokens: 800,
      onError: () => console.error("Chat stream failed."),
    });
    const stream = result.toUIMessageStream({ onError: () => STREAM_ERROR_MESSAGE });
    return createUIMessageStreamResponse({
      stream: withStreamDeadline(stream, signal, deadline),
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    if (deadline.aborted) return paymentErrorResponse(new PaymentError(504, TIMEOUT_MESSAGE));
    return paymentErrorResponse(error);
  }
}
