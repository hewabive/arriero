import { z } from "zod";

import { isEventStream } from "../proxy/http.js";
import { consumeSseEvents } from "../proxy/sse.js";

const text = z.string().nullish();
const chat = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: text,
          reasoning_content: text,
          reasoning: text,
          tool_calls: z
            .array(
              z.object({
                id: z.string().min(1),
                type: z.literal("function"),
                function: z.object({ name: z.string(), arguments: z.string() }),
              }),
            )
            .nullish(),
        }),
        finish_reason: z.string().min(1),
      }),
    )
    .min(1),
});
const chunk = z.object({
  choices: z.array(
    z.object({
      delta: z.object({ content: text }).optional(),
      finish_reason: text,
    }),
  ),
});
const prompt = "Reply with exactly these two words: ";

function verify(answer: string | null | undefined, expected: string) {
  const normalized = answer
    ?.trim()
    .replace(/\s+/g, " ")
    .replace(/[.!]$/, "")
    .toLowerCase();
  if (normalized !== expected.toLowerCase())
    throw new Error("Missing expected answer in content");
}

export function createChatClient(
  baseUrl: string,
  model: string,
  signal: AbortSignal,
  reasoningEffort?: string,
) {
  async function post(
    content: string,
    options: Record<string, unknown>,
    extraMs = 0,
  ) {
    const response = await fetch(baseUrl + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content }],
        stream: false,
        max_tokens: 128,
        temperature: 0,
        reasoning_effort: reasoningEffort,
        ...options,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(120_000 + extraMs)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Chat HTTP " + response.status);
    }
    return response;
  }

  async function completion(
    question: string,
    options: Record<string, unknown> = {},
    extraMs = 0,
  ) {
    const response = await post(question, options, extraMs);
    return chat.parse(await response.json()).choices[0]!;
  }

  async function plain(extraMs = 0, expected = "Arriero OK") {
    const answer = await completion(prompt + expected, {}, extraMs);
    if (answer.finish_reason !== "stop") throw new Error("Incomplete answer");
    verify(answer.message.content, expected);
  }

  async function readStream(question: string, stopAtContent = false) {
    const response = await post(question, { stream: true });
    if (!response.body || !isEventStream(response.headers)) {
      await response.body?.cancel();
      throw new Error("Missing SSE body");
    }
    let content = "";
    let terminal = false;
    await consumeSseEvents(response.body, (data) => {
      if (data === "[DONE]") {
        terminal = true;
        return true;
      }
      const first = chunk.parse(JSON.parse(data)).choices[0];
      if (first?.finish_reason) {
        if (first.finish_reason !== "stop")
          throw new Error("Incomplete stream");
        terminal = true;
      }
      content += first?.delta?.content ?? "";
      return stopAtContent && content !== "" && !terminal;
    });
    return { content, terminal };
  }

  async function stream() {
    const { content, terminal } = await readStream(prompt + "Arriero OK");
    if (!terminal) throw new Error("Unterminated stream");
    verify(content, "Arriero OK");
  }

  async function cancelAndRecover() {
    const { content, terminal } = await readStream(
      "Count from one to a hundred in words.",
      true,
    );
    if (!content || terminal)
      throw new Error("No content received before stream finished");
    await plain();
  }

  async function reasoning() {
    const { message, finish_reason } = await completion(
      "What is 17 times 19? Give only the number.",
      {
        reasoning_effort: "low",
        max_tokens: 512,
      },
    );
    if (!(message.reasoning_content || message.reasoning)?.trim())
      throw new Error("No separate reasoning");
    if (
      finish_reason !== "stop" ||
      !/^323[.]?$/.test(message.content?.trim() ?? "")
    )
      throw new Error("Incorrect or incomplete final answer");
  }

  async function tools() {
    const { message, finish_reason } = await completion(
      "Use the weather tool for Paris.",
      {
        tools: [
          {
            type: "function",
            function: {
              name: "weather",
              description: "Get the weather for a city",
              parameters: {
                type: "object",
                properties: { city: { type: "string" } },
                required: ["city"],
              },
            },
          },
        ],
        tool_choice: "auto",
      },
    );
    const call = message.tool_calls?.[0]?.function;
    if (
      finish_reason !== "tool_calls" ||
      call?.name !== "weather" ||
      JSON.parse(call.arguments)?.city !== "Paris"
    )
      throw new Error("No valid weather tool call for Paris");
  }

  async function parallelClients() {
    const results = await Promise.allSettled([
      plain(0, "Arriero Red"),
      plain(0, "Arriero Blue"),
    ]);
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  }

  return {
    plain,
    checks: {
      chat: plain,
      stream,
      parallelClients,
      cancelAndRecover,
      reasoning,
      tools,
    },
  };
}

export async function qualifyChat(
  client: ReturnType<typeof createChatClient>,
  signal: AbortSignal,
) {
  const checks: Record<string, { ok: boolean; ms: number; error?: string }> =
    {};
  for (const [name, run] of Object.entries(client.checks)) {
    signal.throwIfAborted();
    const start = performance.now();
    try {
      await run();
      checks[name] = { ok: true, ms: Math.round(performance.now() - start) };
    } catch (error) {
      signal.throwIfAborted();
      checks[name] = {
        ok: false,
        ms: Math.round(performance.now() - start),
        error: (error as Error).message,
      };
    }
  }
  return checks;
}
