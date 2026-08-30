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
     **STILL OPEN — this is the only step that undoes the exposure.**
- [x] 2. Compromised `dist/` artifact removed. No destructive `rm` was needed: Vite's
     default `emptyOutDir` wipes `dist/` on build, and `aiService-D8SI_IMY.js` was
     confirmed gone after the rebuild.
- [x] 3. Added `supabase/functions/ai-proxy/index.ts` — JWT-gated (rejects any caller
     without a valid Supabase user), model pinned server-side, `max_tokens` capped at
     4096, `messages`/`system` shape-validated, reads `ANTHROPIC_API_KEY` from
     `Deno.env`. Upstream errors are logged server-side and returned as a flat 502 so
     provider error text is not echoed to the browser.
- [x] 4. Rewired `src/services/aiService.ts` to a `callClaude()` helper over
     `supabase.functions.invoke("ai-proxy")`. All prompt construction, Zod validation
     and post-processing were left untouched — transport-only change.
- [ ] 5. Delete `src/services/modelSelector.ts` — confirmed **zero importers**, and
     confirmed tree-shaken out of the bundle (`ModelExhaustedError`: 0 occurrences in
     `dist/`), so it is dead code rather than a live exposure. **Awaiting confirmation
     before deleting.** (It also imports `@google-cloud/vertexai`, a Node-only SDK that
     cannot work in a browser.)
- [x] 6. Updated `src/services/__tests__/aiService.test.ts` to mock `@/lib/supabase`
     rather than `@anthropic-ai/sdk`. Every existing assertion was preserved.
- [x] 7. Updated `AGENTS.md` — removed both `VITE_*` provider keys and documented the
     server-side `ANTHROPIC_API_KEY` secret, with a warning about the `VITE_` prefix.
- [x] 8. Verified — see Evidence below.
- [x] 9. Gateway decision recorded — see Gateway review below.

## Evidence

```
bun run test          → 12 files, 53 tests passed
tsc --noEmit          → 1 error, identical to base commit e9facd7
                        (src/hooks/useComplaintForm.ts:644, 'location_id' — PRE-EXISTING,
                        proven in a detached worktree at e9facd7; 0 errors added, 0 removed)
vp build              → built in 4.78s
```

Fresh-bundle scan (`dist/`), all counts 0:

| Check                                                            | Count |
| ---------------------------------------------------------------- | ----- |
| `sk-ant-api03-…` / `sk-proj-…` / `AIza…` / `sk-[A-Za-z0-9]{32,}` | 0     |
| `VITE_ANTHROPIC_API_KEY` / `VITE_OPENAI_API_KEY`                 | 0     |
| `api.anthropic.com`                                              | 0     |
| `dangerouslyAllowBrowser`                                        | 0     |
| `ModelExhaustedError` (dead `modelSelector`)                     | 0     |
| `ai-proxy` (the new path)                                        | 1     |

The `api.anthropic.com` and `dangerouslyAllowBrowser` counts are the load-bearing ones:
they hold regardless of whether a key happened to be set at build time, and show the
browser can no longer reach Anthropic at all.

**Whole-repo residual-key sweep** (not just `dist/`, and including `node_modules`, where
the Vite transform cache lives): `sk-ant-api03-`, `sk-proj-` and `AIza` each match exactly
one file — `PLAN.md` — and the match is the 14-character documentation prefix in this
document, not a 108-character key. No copy of the leaked key remains anywhere on disk.

**Edge Function verification.** `supabase/functions/**` is excluded from `tsc` (which
includes only `src`) and from `vp lint`, so `ai-proxy` has no coverage from the project's
own gates, and the unit tests mock the transport rather than exercising it. Deno is not
installed and the Supabase CLI's `serve`/`deploy` both need Docker, so it was typechecked
instead against a Deno-globals shim plus the real `@supabase/supabase-js` types
(`tsc --strict`, clean). That validates the auth flow, the narrowing and the fetch call,
but **not** live Deno runtime behaviour — the function is still unproven against a real
request. Run `supabase functions serve ai-proxy` once Docker is available.

Auth gating confirmed: `src/App.tsx:325` renders `LoginPage` when there is no user, so
both `aiService` call sites (`importService.ts:27`, `DraftPacketAnalysisPage.tsx:45,68`)
only ever run with a session — they will not 401 against the new JWT gate.

The relay depends on exactly three variables: `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` (both already used by all five existing functions) and the
new `ANTHROPIC_API_KEY` secret. It deliberately avoids `SUPABASE_ANON_KEY`, which nothing
else in this repo reads and whose absence would have silently 401'd every AI request.

**Known baseline (not introduced here):** `bun run build` runs `tsc && vp build`, so the
pre-existing `useComplaintForm.ts` type error blocks the packaged build script. The
bundle above was produced by invoking `vp build` directly. That type error is unrelated
to this work and is left for a separate change.

## Gateway review

Four parallel reviews of the `ai-gateway` GitHub topic, judged against this stack
(all-TypeScript, zero Python, two low-traffic apps, Railway + Doppler):

| Option             | Verdict            | Deciding factor                                                                                                                                                                                 |
| ------------------ | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Portkey-AI/gateway | WORKABLE           | No commits to `main` for 3+ months (last 2026-05-25); open Anthropic-cache / Vertex-thinking bugs; SSRF #1596 open since April; `bin`-only package, so it is a separate service, not a library. |
| maximhq/bifrost    | AVOID              | npm launcher downloads the Go binary with no checksum/signature check; silent Anthropic caching / extended-thinking regressions; needs a persistent volume + encryption-key lifecycle.          |
| BerriAI/litellm    | AVOID (this stack) | Python + Postgres + Redis nobody here debugs at 3am; ~450 commits/week with cross-minor regressions in the Anthropic caching path; `LITELLM_SALT_KEY` cannot be rotated once models are added.  |
| No gateway         | **CHOSEN**         | The thin `ai-proxy` Edge Function above needs no new infrastructure and reuses Supabase, already a dependency.                                                                                  |

**Decision: do not self-host a gateway.** At two low-traffic apps it adds a Railway
service, a bill, and a proxy with its own unpatched bugs sitting in front of the
provider keys — to supply cost dashboards and rate limiting that neither app needs yet.

Revisit if: centralized budget enforcement across many services is needed, or a
compliance mandate requires a single self-owned egress point for LLM calls. At that
point evaluate **Vercel AI Gateway** first (managed, no server to run, zero token
markup, free tier) before self-hosting anything.

For `candera-payload`, which already depends on the Vercel `ai` package, use the AI
SDK's `createProviderRegistry` for in-process multi-provider fallback. No gateway, no
new service.

## Decisions / notes

- Deploying the Edge Function and setting `ANTHROPIC_API_KEY` as a Supabase secret is
  a separate step needing the rotated key; it is out of scope until task 1 is done.
- No `.env*` files exist in this repo today, so the key baked into the May build came
  from a since-removed file or the shell environment.
