# Mithril

A multi-agent coding harness built on [pi](https://pi.dev), [Gondolin](https://github.com/earendil-works/gondolin), and learnings from [Factory's Missions architecture](https://www.factory.ai/news/missions-architecture) and [Cognition's multi-agent research](https://cognition.ai/blog/multi-agents-working).

## Core Observation

> Agents are highly reactive to their context. Their trajectory is append-only, so reasoning at any point is a function of every past thought, observation, and action. They perform best when every previous step urges them toward the next optimal step.

Two failure modes:
1. **Context dilution** — irrelevant context accumulates, signal-to-noise drops
2. **Self-evaluation bias** — an implementer is worse at evaluating its own work than a fresh reviewer

## Architecture

```
Human Request
     │
     ▼
┌──────────────────────────┐
│  1. RESEARCH PHASE        │
│  Orchestrator investigates│
│  codebase, clarifies reqs │
└────────────┬─────────────┘
             │ research.md
             ▼
      ┌──────────────┐
      │ Human reviews │ ← GATE 1
      └──────┬───────┘
             │
             ▼
┌──────────────────────────┐
│  2. PLANNING PHASE        │
│  Verification contract    │
│  BEFORE features          │
│  Feature decomposition    │
└────────────┬─────────────┘
             │ planning.md + contract
             ▼
      ┌──────────────┐
      │ Human reviews │ ← GATE 2
      └──────┬───────┘
             │
             ▼
┌─────────────────────────────────────────────┐
│  3. IMPLEMENTATION LOOP (per milestone)      │
│                                              │
│  ┌──────────┐  SEQUENTIAL WRITE              │
│  │  Worker   │  (one writer at a time)       │
│  │  (sandbox)│  fresh context per feature    │
│  └────┬─────┘                               │
│       │ can ESCALATE to smart friend ──────┐ │
│       │                                    │ │
│       ▼                                    ▼ │
│  ┌──────────────────┐  ┌─────────────────┐ │ │
│  │ Scrutiny Validator│  │User-Test Valid. │ │ │
│  │ (code review,    │  │(E2E, black-box) │ │ │
│  │  diff, static)   │  │                 │ │ │
│  │  READ-ONLY       │  │  READ-ONLY      │ │ │
│  │  ──parallel────  │  │  ──parallel─── │ │ │
│  └────────┬─────────┘  └────────┬────────┘ │
│           └──────────┬──────────┘           │
│                      ▼                      │
│              Pass? → next milestone         │
│              Fail? → fix features → loop    │
└─────────────────────────────────────────────┘
             │
             ▼
      ┌──────────────┐
      │ Human reviews │ ← GATE 3 (final)
      └──────────────┘
```

## 7 Design Principles

### 1. Verification contract before implementation

The orchestrator writes acceptance criteria *before* any code exists. Prevents implementation-driven testing bias — the same agent that writes code naturally writes tests that confirm its own assumptions.

```yaml
verification_contract:
  milestone_id: "feature/user-authentication"
  assertions:
    - type: behavior
      description: "Successful login returns a token"
      expected_output: "200 response with non-empty token"
    - type: static_analysis
      required: "typecheck passes"
```

### 2. Two validator types, both with clean context

- **Scrutiny Validator** — reviews code changes: type checks, lint, static analysis, edge cases, architectural consistency
- **User-Testing Validator** — tests behavior as a black box: app starts, E2E flows, contract assertions pass

Both start fresh. Using a **different model/provider** for validation than implementation reduces correlated mistakes ("Droid Whispering").

### 3. Structured handoff between agents

Workers produce structured handoffs when done:

```
handoff:
  completed: ["Implemented login endpoint", "Added token generation"]
  not_completed: ["Password reset not implemented"]
  commands_executed: ["npm test", "npm run typecheck"]
  issues_found: ["Existing auth middleware has duplicate logic"]
  procedure_compliance:
    committed_changes: true
    tests_passed_locally: true
    tests_written_first: true
    stayed_in_scope: true
```

This is how the system avoids context loss across long runs — the handoff carries the signal, not the full chat history.

### 4. Sequential writes, parallel reads

- **One writer at a time** — workers acquire an exclusive write lock on the workspace
- **Multiple readers concurrently** — validators acquire RO locks and can run in parallel
- The sandbox pool enforces this with a FIFO write queue and read count tracking

### 5. Compressed context transfer

Agents share only:
- **[DECISION]** what was decided and why
- **[FINDING]** important discoveries
- **[FAILED]** what was tried and didn't work → what to do instead

This is how humans hand off work. You don't re-read the entire chat log. You get: "Here's what we decided, here's where we are, and here's what we already tried that didn't work."

### 6. Smart friend escalation

Workers can call `ESCALATE: <question>` when they hit their limits. A smarter agent (frontier model) reviews the compressed context (decisions + failures) and provides guidance. The advisor looks beyond the question and suggests things the worker didn't think to ask.

### 7. Prompt-driven orchestration

The orchestration logic is defined in prompts + skills, not a hardcoded state machine. Small prompt changes change execution strategy. The orchestrator is a pi agent with specific tools — not a workflow engine.

## Communication Architecture

**No agent talks directly to another.** The orchestrator is the communication bridge.

```
Worker ──handoff──→ Orchestrator ──compressed context──→ Validator
Validator ──report──→ Orchestrator ──fix feature──→ Worker
Worker ──ESCALATE──→ Orchestrator ──compressed context──→ Advisor
Advisor ──guidance──→ Orchestrator ──filtered guidance──→ Worker
Any ──blocked──→ Orchestrator ──handoff──→ Human
```

Context compression happens at every handoff point. Each agent sees only what's relevant to its role:
- **Workers**: feature spec + relevant assertions + decisions + dead ends
- **Scrutiny validators**: feature spec + changed files + contract + dead ends (NOT worker's reasoning)
- **User-testing validators**: behavioral assertions + milestone features + dead ends (NOT code)
- **Advisor**: escalation question + decisions + failures + contract

## File Layout

```
mithril/src/
├── index.ts                       # Public API: runMission(), runVerify(), runSmartFriend()
├── types.ts                       # All type definitions
│
├── orchestrator/
│   └── orchestrator.ts            # Core loop: research → plan → implement → validate → fix
│
├── agents/
│   └── agent-slot.ts              # Lifecycle: pi session + Gondolin VM + handoff parsing
│
├── sandbox/
│   └── sandbox-pool.ts            # Gondolin VM pool: sequential writes, parallel reads
│
├── handoff/
│   ├── structured-handoff.ts      # Parse/generate worker handoff documents
│   └── human-gate.ts             # Human approval: research, plan, blocked, final
│
├── communication/
│   ├── context-transfer.ts        # Compressed context + system prompts + knowledge distillation
│   ├── message-bus.ts             # Typed inter-agent message passing
│   └── shared-state.ts            # Externalized state: contract, features, knowledge
│
└── cli/
    └── index.ts                   # CLI: mithril mission, mithril verify, mithril smart-friend
```

## How It Maps to pi + Gondolin

| Mithril | pi / Gondolin |
|---------|---------------|
| Agent Slot | `AgentSession` (pi SDK) + `VM` (Gondolin) |
| Worker tools | Sandboxed `read`/`write`/`edit`/`bash` via Gondolin RW mount |
| Scrutiny validator | Read-only Gondolin mount + code inspection tools |
| User-testing validator | Read-only Gondolin mount + browser/E2E tools |
| Smart friend | Separate pi AgentSession with frontier model |
| Structured handoff | Parsed from worker output, injected into orchestrator context |
| Compressed context | Built by `compressForAgent()`, injected as system prompt + user message |
| Human gate | pi extension `tool_call` hook or interactive CLI |
| Shared state files | `.mithril/` directory in workspace |

## Quick Start

```bash
# Full mission
npx mithril mission "Build a Slack clone with workspace auth, channels, and messaging"

# With specific models
npx mithril mission \
  --orchestrator-model opus \
  --worker-model sonnet \
  --validator-model opus \
  "Implement the user dashboard feature"

# Generator-verifier loop
npx mithril verify "Fix the authentication bug in src/auth.ts"

# Smart friend
npx mithril smart-friend --primary sonnet --advisor opus "Refactor the database layer"
```

## Dependencies

- `@earendil-works/pi-coding-agent` — Agent harness, SDK, tool system
- `@earendil-works/pi-agent-core` — Agent loop, state management
- `@earendil-works/pi-ai` — Multi-provider LLM streaming
- `@earendil-works/gondolin` — Micro-VM sandboxes with programmable network/filesystem

## Issues

### 1. Performance — multi-agent runs are too slow

A simple "hello world" mission takes ~3–5 minutes with most time spent on LLM calls. Need to profile and optimize:

- **Hotspot profiling**: Measure where time goes (LLM latency vs VM boot vs lock contention vs distillation overhead). Add timing to every `OrchestratorEvent` so we can build a flame chart.
- **Distillation is expensive**: Every feature completion triggers a distillation LLM call. This doubles the LLM call count. Consider batching distillation (distill once per milestone, not per feature) or making it async/non-blocking.
- **Fresh session per feature**: Each `AgentSlot.prompt()` may create a new `AgentSession` — model loading, auth, system prompt processing. Consider reusing sessions within the same role when context isn't contaminated.
- **Parallel milestone validation**: Currently milestones run sequentially. Independent milestones could validate in parallel if they touch different files.
- **Gondolin VM boot time**: First `VM.create()` is cold. Consider pre-warming the VM at mission start.
- **Streaming output**: Workers stream text but we wait for full completion before distilling. Consider starting distillation as soon as the handoff section appears in the output.

### 2. Interactive — no visibility into what agents are doing

Both CLI and pi extension show minimal status (phase name, milestone name). Users can't see:

- **Which agent is running** and what it's doing right now
- **Live output** from workers/validators (their reasoning, tool calls, progress)
- **Sandbox state** — what files exist, what's been modified
- **Agent queue** — who's waiting for the write lock

Fixes needed:
- **CLI**: Stream worker/validator output in real-time (like `docker build` logs), not just phase transitions
- **pi extension**: Use `ctx.ui.setWidget()` to show a live agent dashboard — which agents exist, their state (running/waiting/done), current tool calls, token usage. Update on every `OrchestratorEvent`.
- **pi extension**: Use `ctx.ui.setWorkingMessage()` during agent turns to show "Worker: implementing feature X..."
- **Both**: Add `--verbose` / `mithril-verbose` flag to show agent reasoning and tool calls

### 3. Steering — no way to steer a running mission

Once a mission starts, it runs autonomously until a human gate or completion. There's no way to:

- **Redirect** the orchestrator mid-mission ("actually, focus on the API first, skip the UI")
- **Cancel a feature** that's going in the wrong direction
- **Inject guidance** to a specific worker
- **Skip a validation round** that's clearly going to fail

The pi extension has the infrastructure (`session.steer()`, `session.followUp()`) but the orchestrator doesn't use it. Design:

- Orchestrator should be a **long-lived pi session** (not ephemeral per-phase)
- User messages in the pi chat get routed to the orchestrator as steering input
- Orchestrator decides how to propagate: cancel current worker, modify the plan, skip to next milestone
- Steering messages should be tagged (e.g., `[STEER] skip validation`, `[STEER] focus on auth`)
- The `mithril_mission` tool should return immediately and let the mission run in background, accepting steering via the pi chat

### 4. Traces — no observability into agent workflows

There's no way to see after a mission:

- **What each agent did** — prompts sent, responses received, tool calls made
- **The decision chain** — why the orchestrator chose to create fix features, why it escalated
- **Context flow** — what compressed context was sent to each agent, what knowledge entries were distilled
- **Time breakdown** — how long each phase/agent/tool call took
- **Token usage per agent** — who's expensive, who's cheap

Fixes needed:
- **Structured trace file**: Write a `.mithril/traces.jsonl` with one entry per `OrchestratorEvent`, including timestamps, durations, token counts, and full context (prompts + responses)
- **Trace viewer**: A command or pi extension that renders the trace as a timeline/DAG showing agent interactions
- **Token accounting**: Per-agent breakdown (orchestrator vs workers vs validators vs distillation)
- **Context audit**: Log the exact compressed context sent to each agent so you can see what they saw
- **`/mithril-trace` command**: Opens the trace viewer in the pi TUI

## License

MIT
