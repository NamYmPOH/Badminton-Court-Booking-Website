import { convertToModelMessages, isStepCount, streamText, type UIMessage } from "ai";
import { google } from "@ai-sdk/google";
import { z } from "zod";
import { assertSameOrigin } from "@/lib/admin-policy";
import { requirePaymentUser } from "@/lib/payment-session";
import { redisConnection } from "@/lib/public-cache";
import { PaymentError, paymentErrorResponse, readPaymentBody } from "@/lib/sepay";
import { overChatLimit } from "@/lib/chatbot/rate-limit";
import { chatSystemPrompt } from "@/lib/chatbot/system-prompt";
import { chatTools } from "@/lib/chatbot/tools";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const bodySchema = z.object({
  messages: z.array(z.object({
    role: z.enum(["user", "assistant"]),
    parts: z.array(z.object({ type: z.string(), text: z.unknown().optional() })).max(50),
  })).min(1).max(100),
});

export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) throw new PaymentError(503, "Trợ lý ảo đang tạm ngưng.");

    let body: unknown;
    try { body = JSON.parse((await readPaymentBody(request, 256 * 1024)).toString("utf8")); } catch (error) {
      if (error instanceof PaymentError) throw error;
      throw new PaymentError(400, "JSON không hợp lệ.");
    }
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) throw new PaymentError(400, "Tin nhắn không hợp lệ.");

    let userId: string | null = null;
    try { userId = await requirePaymentUser(); } catch (error) {
      if (!(error instanceof PaymentError) || ![401, 503].includes(error.status)) throw error;
    }
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
    if (await overChatLimit(await redisConnection(true), userId ?? `ip:${ip}`)) {
      throw new PaymentError(429, "Bạn gửi hơi nhanh, vui lòng thử lại sau ít phút.");
    }

    // Chỉ giữ phần văn bản của 20 tin gần nhất: rẻ hơn và không tin dữ liệu tool do client gửi lại.
    const history = parsed.data.messages.slice(-20)
      .map(m => ({ role: m.role, parts: m.parts.flatMap(p => (p.type === "text" && typeof p.text === "string" ? [{ type: "text" as const, text: p.text.slice(0, 2000) }] : [])) }))
      .filter(m => m.parts.length);
    const last = history[history.length - 1];
    if (last?.role !== "user") throw new PaymentError(400, "Thiếu câu hỏi.");
    if (last.parts.reduce((n, p) => n + p.text.length, 0) > 1000) throw new PaymentError(400, "Câu hỏi tối đa 1000 ký tự.");

    const modelId = process.env.CHAT_MODEL || "gemini-3.5-flash-lite";
    const result = streamText({
      model: google(modelId),
      // Suy nghĩ dài + hàng đợi gói miễn phí từng làm vượt giới hạn thời gian của Vercel.
      providerOptions: modelId.includes("flash") ? { google: { thinkingConfig: { thinkingLevel: "minimal" } } } : undefined,
      // Dừng trước maxDuration để còn kịp gửi lỗi về widget thay vì bị cắt ngang.
      abortSignal: AbortSignal.timeout(50_000),
      maxRetries: 1,
      instructions: chatSystemPrompt(Boolean(userId)),
      messages: await convertToModelMessages(history as Omit<UIMessage, "id">[]),
      tools: chatTools(userId),
      stopWhen: isStepCount(5),
      maxOutputTokens: 800,
      onError: () => console.error("Chat stream failed."),
    });
    return result.toUIMessageStreamResponse({
      headers: { "Cache-Control": "no-store" },
      onError: () => "Trợ lý đang quá tải hoặc phản hồi quá lâu, vui lòng thử lại sau ít phút.",
    });
  } catch (error) {
    return paymentErrorResponse(error);
  }
}
