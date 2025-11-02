import OpenAI from "openai";
import Groq from "groq-sdk";

type Msg = { role: "system" | "user" | "assistant"; content: string };

function simulateReply(messages: Msg[]) {
  const lastUser =
    [...messages].reverse().find((m) => m.role === "user")?.content || "";
  return [
    "[SIMULATED] Test-mode reply (no paid API).",
    "This is not medical advice.",
    "",
    "You said:",
    lastUser,
    "",
    "Suggested next steps:",
    "• Hydration and rest",
    "• OTC pain/fever relief per label",
    "• Seek urgent care if severe or worsening"
  ].join("\n");
}

export async function chatLLM(
  openaiKey: string | undefined,
  messages: Msg[],
  opts?: { temperature?: number; model?: string }
) {
  const temperature = opts?.temperature ?? 0.2;

  // Fail fast if no keys at all; still allow simulate fallback
  const hasOpenAI = !!openaiKey;
  const hasGroq = !!process.env.GROQ_API_KEY;

  // 1) Try OpenAI
  if (hasOpenAI) {
    const client = new OpenAI({ apiKey: openaiKey });
    try {
      const res = await client.chat.completions.create({
        model: opts?.model ?? "gpt-4o-mini",
        temperature,
        messages,
      });
      return res.choices?.[0]?.message?.content ?? "";
    } catch (e: any) {
      const code = e?.code || e?.error?.code;
      const status = e?.status || e?.response?.status;
      if (!(code === "insufficient_quota" || status === 429)) {
        console.warn("OpenAI error, falling back to Groq:", e?.message);
      }
    }
  }

  // 2) Try Groq
  if (hasGroq) {
    try {
      const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
      const res = await groq.chat.completions.create({
        model: "llama-3.1-8b-instant",
        temperature,
        messages,
      });
      return res.choices?.[0]?.message?.content ?? "";
    } catch (e: any) {
      console.warn("Groq failed, using simulated fallback:", e?.message);
    }
  }

  // 3) Simulated reply
  return simulateReply(messages);
}
