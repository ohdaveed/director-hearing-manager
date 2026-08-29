# PLAN — Move LLM calls server-side, remove browser-exposed provider keys

Branch: `fix/move-llm-calls-server-side`

## Why

`src/services/aiService.ts` and `src/services/modelSelector.ts` construct provider
SDK clients in the browser with `dangerouslyAllowBrowser: true`, reading
`import.meta.env.VITE_ANTHROPIC_API_KEY` / `VITE_OPENAI_API_KEY`. Vite **inlines
`VITE_*` values at build time**, so every build ships the key to any visitor.

Verified on 2026-08-29: `dist/assets/aiService-D8SI_IMY.js` (built 23 May) contains a
108-character `sk-ant-api03-…` token that is not a placeholder. `dist` is gitignored,
so it never entered git history, and no deploy config exists in this repo — **whether
that bundle was ever publicly served could not be determined.** Treat the key as
compromised regardless.

Clean: no `sk-[A-Za-z0-9]{48}` (legacy OpenAI) and no `AIza` (Google) matches in `dist/`.

## Design

The Edge Function is a **thin Anthropic relay**, not a reimplementation. All prompt
construction, Zod validation and post-processing stay in `aiService.ts`; only the
transport changes. This keeps the diff small and avoids duplicating SFHC/SOP prompt
logic into Deno.

Trust-boundary constraints on the relay (not optional — it holds a real key):

- Supabase JWT verification on (default) so it is not an open relay.
- Model pinned server-side; client cannot choose it.
- `max_tokens` capped server-side.

## Tasks

- [ ] 1. **USER ACTION — rotate the leaked Anthropic key** at console.anthropic.com,
     and confirm the old key is revoked. Nothing below makes the leaked key safe.
- [ ] 2. Delete the compromised `dist/` build artifact from disk (regenerable via build).
- [ ] 3. Add `supabase/functions/ai-proxy/index.ts` — server-side Anthropic call,
     JWT-gated, model pinned, `max_tokens` capped, reads `ANTHROPIC_API_KEY` from
     `Deno.env` (never `VITE_*`).
- [ ] 4. Rewire `src/services/aiService.ts` to call the relay via the Supabase client.
     Remove the browser `Anthropic` client and the `@anthropic-ai/sdk` import.
- [ ] 5. Delete `src/services/modelSelector.ts` — confirmed **zero importers**; it is
     dead code carrying two further browser-key exposures. (It also imports
     `@google-cloud/vertexai`, a Node-only SDK that cannot work in a browser.)
- [ ] 6. Update `src/services/__tests__/aiService.test.ts` — it currently mocks
     `@anthropic-ai/sdk`; it must mock the relay call instead.
- [ ] 7. Update `AGENTS.md:228-229`, which documents the two `VITE_*` keys as the
     intended configuration.
- [ ] 8. Verify: `bun run build`, then scan the fresh `dist/` for key patterns
     (expect 0), and run the test suite green. Record real output.
- [ ] 9. Record the AI-gateway decision from the parallel review (advice only — a
     gateway is a later consolidation layer, **not** the fix for this leak, because
     a browser pointed at a gateway would just hold a gateway credential instead).

## Decisions / notes

- Deploying the Edge Function and setting `ANTHROPIC_API_KEY` as a Supabase secret is
  a separate step needing the rotated key; it is out of scope until task 1 is done.
- No `.env*` files exist in this repo today, so the key baked into the May build came
  from a since-removed file or the shell environment.
