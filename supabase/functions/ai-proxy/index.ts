import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// Pinned server-side: the caller may not choose the model or exceed this budget.
// Every current call site uses this model with max_tokens between 1000 and 4000.
const MODEL = "claude-haiku-4-5-20251001";
const MAX_TOKENS_CEILING = 4096;
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;
const requestLog = new Map<string, number[]>();
const OPERATIONS = {
  extractViolations: { maxTokens: 1000, system: "Extract structured San Francisco Health Code Article 11 violations. Return only the requested JSON array." },
  analyzePacketCompliance: { maxTokens: 2000, system: "Analyze the Director Hearing Packet for SFDPH SOP compliance. Return only the requested JSON object." },
  generateCorrectedPacket: { maxTokens: 4000, system: "Rewrite the Director Hearing Packet to address its compliance report. Return only the corrected document text." },
} as const;

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS")
    return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  // This function holds a paid provider credential, so an unauthenticated caller
  // must never reach Anthropic through it.
  const authHeader = req.headers.get("Authorization") ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return json({ error: "Missing bearer token" }, 401);
  }
  // Validate the caller's JWT explicitly. This uses only SUPABASE_URL and
  // SUPABASE_SERVICE_ROLE_KEY — the two variables every other function in this repo
  // already relies on — rather than SUPABASE_ANON_KEY, which nothing here uses and
  // whose absence would silently 401 every AI request.
  const {
    data: { user },
    error: authError,
  } = await createClient(
    Deno.env.get("SUPABASE_URL") ?? "",
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  ).auth.getUser(authHeader.slice("Bearer ".length));
  if (authError || !user) return json({ error: "Unauthorized" }, 401);

  const now = Date.now();
  const recent = (requestLog.get(user.id) ?? []).filter((time) => now - time < RATE_WINDOW_MS);
  if (recent.length >= RATE_LIMIT) return json({ error: "Rate limit exceeded" }, 429);
  recent.push(now);
  requestLog.set(user.id, recent);

  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey)
    return json({ error: "Server is not configured for AI requests" }, 503);

  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object")
    return json({ error: "Invalid JSON body" }, 400);

  const { operation, messages } = body;
  const config = typeof operation === "string" && operation in OPERATIONS
    ? OPERATIONS[operation as keyof typeof OPERATIONS]
    : null;
  if (!config) return json({ error: "Unsupported operation" }, 400);
  if (!Array.isArray(messages) || messages.length === 0) {
    return json({ error: "messages must be a non-empty array" }, 400);
  }
  const messagesValid = messages.every(
    (m) =>
      m &&
      typeof m === "object" &&
      (m.role === "user" || m.role === "assistant") &&
      typeof m.content === "string",
  );
  if (!messagesValid || messages.some((m) => m.content.length > 100_000)) {
    return json(
      {
        error: "each message needs role 'user'|'assistant' and string content",
      },
      400,
    );
  }
  if (
    typeof max_tokens !== "number" ||
    !Number.isInteger(max_tokens) ||
    max_tokens < 1
  ) {
    return json({ error: "max_tokens must be a positive integer" }, 400);
  }

  const upstream = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: Math.min(config.maxTokens, MAX_TOKENS_CEILING),
      system: config.system,
      messages,
    }),
  });

  if (!upstream.ok) {
    // Upstream errors can echo request detail; log server-side, return a flat status.
    console.error(
      "Anthropic request failed",
      upstream.status,
      await upstream.text(),
    );
    return json({ error: "Upstream AI request failed" }, 502);
  }

  const result = await upstream.json();
  return json({ content: result.content }, 200);
});
