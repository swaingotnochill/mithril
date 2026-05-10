/**
 * Agent Slot — lifecycle management for a single agent in a multi-agent workflow.
 *
 * Each slot owns:
 * - A pi AgentSession (for LLM interaction, tool calling, state)
 * - Access to the shared Gondolin VM via the Sandbox
 * - Its own system prompt and message history
 * - Structured handoff parsing
 *
 * Key constraints enforced:
 * - Workers: acquire WRITE lock, full coding tools, fresh context per feature
 * - Validators: acquire READ lock, read-only tools, always fresh context
 * - Orchestrator: acquire READ lock, research + bash tools, persistent context
 * - Only one slot holds the write lock at a time (enforced by Sandbox)
 * - All file I/O routes through the shared Gondolin VM (host isolation)
 */

import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type {
	AgentPermissions,
	AgentResult,
	AgentRole,
	AgentSlotState,
	StructuredHandoff,
} from "../types.js";
import { ROLE_PERMISSIONS } from "../types.js";
import { parseHandoff } from "../handoff/structured-handoff.js";
import {
	createMithrilSession,
	executePrompt,
	type PromptResult,
} from "../sdk/pi-bridge.js";
import type { Sandbox } from "../sandbox/sandbox.js";

export interface AgentSlotEvent {
	type: "state_change";
	from: AgentSlotState;
	to: AgentSlotState;
}

export interface AgentSlotOptions {
	id: string;
	role: AgentRole;
	model: Model<any>;
	cwd: string;
	sandbox: Sandbox;
	thinkingLevel?: ThinkingLevel;
	systemPrompt: string;
	signal?: AbortSignal;
}

export class AgentSlot {
	readonly id: string;
	readonly role: AgentRole;
	readonly permissions: AgentPermissions;

	private _state: AgentSlotState = "idle";
	private _model: Model<any>;
	private _cwd: string;
	private _sandbox: Sandbox;
	private _thinkingLevel: ThinkingLevel;
	private _systemPrompt: string;
	private _signal: AbortSignal | undefined;
	private _session: AgentSession | undefined;
	private _lastOutput = "";
	private _lastHandoff: StructuredHandoff | undefined;
	private _totalTokens = 0;
	private _totalCost = 0;
	private _error: string | undefined;
	private _promptCount = 0;
	private _lockMode: "rw" | "ro" | null = null;
	private readonly _listeners = new Set<(event: AgentSlotEvent) => void>();

	constructor(options: AgentSlotOptions) {
		this.id = options.id;
		this.role = options.role;
		this.permissions = { ...ROLE_PERMISSIONS[options.role] };
		this._model = options.model;
		this._cwd = options.cwd;
		this._sandbox = options.sandbox;
		this._thinkingLevel = options.thinkingLevel ?? "medium";
		this._systemPrompt = options.systemPrompt;
		this._signal = options.signal;
	}

	// ============================================================================
	// Accessors
	// ============================================================================

	get state(): AgentSlotState { return this._state; }
	get model(): Model<any> { return this._model; }
	get thinkingLevel(): ThinkingLevel { return this._thinkingLevel; }
	get systemPrompt(): string { return this._systemPrompt; }
	get lastOutput(): string { return this._lastOutput; }
	get lastHandoff(): StructuredHandoff | undefined { return this._lastHandoff; }
	get totalTokens(): number { return this._totalTokens; }
	get totalCost(): number { return this._totalCost; }
	get error(): string | undefined { return this._error; }
	get promptCount(): number { return this._promptCount; }
	get lockMode(): "rw" | "ro" | null { return this._lockMode; }

	// ============================================================================
	// Configuration
	// ============================================================================

	setSystemPrompt(prompt: string): void { this._systemPrompt = prompt; }
	setModel(model: Model<any>): void { this._model = model; }

	/**
	 * Clear accumulated context. Used for workers and validators who need
	 * fresh contexts — "less accumulated context = better reasoning."
	 */
	clearContext(): void {
		this._session?.dispose();
		this._session = undefined;
	}

	// ============================================================================
	// Lock management
	// ============================================================================

	/**
	 * Acquire the appropriate lock for this agent's role.
	 *
	 * Workers → WRITE lock (exclusive, sequential)
	 * Validators/Orchestrator/Advisor → READ lock (concurrent allowed)
	 */
	async acquireLock(): Promise<void> {
		const mode = this.role === "worker" ? "rw" : "ro";
		if (mode === "rw") {
			await this._sandbox.acquireWrite(this.id);
		} else {
			await this._sandbox.acquireRead(this.id);
		}
		this._lockMode = mode;
	}

	/**
	 * Release the lock held by this agent.
	 * Must be called when the agent is done with its work.
	 */
	releaseLock(): void {
		if (this._lockMode) {
			this._sandbox.release(this.id);
			this._lockMode = null;
		}
	}

	// ============================================================================
	// Execution
	// ============================================================================

	/**
	 * Send a prompt to this agent and collect the response.
	 *
	 * IMPORTANT: The caller must acquire the appropriate lock before calling
	 * this method. Workers must hold the write lock; validators must hold
	 * a read lock.
	 */
	async prompt(text: string): Promise<string> {
		if (this._state === "streaming") {
			throw new Error(`Agent ${this.id} is already streaming`);
		}

		this._signal?.throwIfAborted();
		this.setState("starting");

		try {
			// Create session if we don't have one yet (or after clearContext)
			if (!this._session) {
				const { session } = await createMithrilSession({
					cwd: this._cwd,
					role: this.role,
					model: this._model,
					systemPrompt: this._systemPrompt,
					thinkingLevel: this._thinkingLevel,
					sandbox: this._sandbox,
					signal: this._signal,
				});
				this._session = session;
			}

			this.setState("streaming");

			const result: PromptResult = await executePrompt(this._session, text, {
				signal: this._signal,
			});

			this._lastOutput = result.output;
			this._totalTokens += result.tokensUsed;
			this._totalCost += result.cost;
			this._promptCount++;

			// Workers produce structured handoffs at the end of their turn
			if (this.role === "worker" && result.output.includes("handoff:")) {
				this._lastHandoff = parseHandoff(result.output);
			}

			this.setState("done");
			return this._lastOutput;
		} catch (error) {
			this._error = error instanceof Error ? error.message : String(error);
			this.setState("error");
			throw error;
		}
	}

	abort(): void {
		this._session?.abort();
		this.setState("aborted");
	}

	reset(): void {
		this._error = undefined;
		this._lastHandoff = undefined;
		this._lastOutput = "";
		this._promptCount = 0;
		this.setState("idle");
	}

	toResult(): AgentResult {
		return {
			agentId: this.id,
			role: this.role,
			output: this._lastOutput,
			tokensUsed: this._totalTokens,
			cost: this._totalCost,
			error: this._error,
		};
	}

	subscribe(listener: (event: AgentSlotEvent) => void): () => void {
		this._listeners.add(listener);
		return () => this._listeners.delete(listener);
	}

	async dispose(): Promise<void> {
		this.releaseLock();
		this._session?.dispose();
		this._session = undefined;
		this.setState("idle");
	}

	// ============================================================================
	// Internal
	// ============================================================================

	private setState(next: AgentSlotState): void {
		const prev = this._state;
		if (prev === next) return;
		this._state = next;
		for (const listener of this._listeners) {
			listener({ type: "state_change", from: prev, to: next });
		}
	}
}
