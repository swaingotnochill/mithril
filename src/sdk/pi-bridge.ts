/**
 * Pi SDK bridge — connects Mithril agents to pi's agent runtime.
 *
 * Architecture:
 * - ONE Gondolin VM with the workspace mounted at /workspace
 * - When QEMU is available, tools route through the VM via an extension factory
 *   that overrides the built-in read/write/edit/bash tools (the pi-gondolin pattern)
 * - When QEMU is NOT available, tools operate on the host filesystem (dev fallback)
 * - Sequential writes enforced by Sandbox's WriteLockCoordinator (app-level, always on)
 * - RO enforcement for validators done at TOOL level (no edit/write tool names)
 * - Each agent gets its own pi AgentSession with role-appropriate tools
 */

import path from "node:path";
import { getModel, type Model, type ThinkingLevel } from "@earendil-works/pi-ai";
import {
	AuthStorage,
	ModelRegistry,
	SessionManager,
	SettingsManager,
	DefaultResourceLoader,
	createAgentSession,
	createReadTool,
	createWriteTool,
	createEditTool,
	createBashTool,
	type AgentSession,
	type CreateAgentSessionResult,
	type ExtensionFactory,
	type ReadOperations,
	type WriteOperations,
	type EditOperations,
	type BashOperations,
} from "@earendil-works/pi-coding-agent";
import { VM } from "@earendil-works/gondolin";
import type { AgentRole } from "../types.js";
import type { Sandbox } from "../sandbox/sandbox.js";

// ============================================================================
// Shared singletons
// ============================================================================

let _authStorage: AuthStorage | undefined;
let _modelRegistry: ModelRegistry | undefined;

function getAuthStorage(): AuthStorage {
	if (!_authStorage) _authStorage = AuthStorage.create();
	return _authStorage;
}

function getModelRegistry(): ModelRegistry {
	if (!_modelRegistry) _modelRegistry = ModelRegistry.create(getAuthStorage());
	return _modelRegistry;
}

// ============================================================================
// Model resolution
// ============================================================================

export interface ResolvedModel {
	model: Model<any>;
	displayName: string;
}

/**
 * Resolve a model from "provider/model-id" format.
 * e.g. "zai/glm-5-turbo", "openrouter/google/gemini-2.0-flash-001"
 */
export function resolveModel(modelSpec: string): ResolvedModel {
	const slashIdx = modelSpec.indexOf("/");
	if (slashIdx > 0) {
		const provider = modelSpec.slice(0, slashIdx);
		const modelId = modelSpec.slice(slashIdx + 1);

		const model = getModel(provider as any, modelId as any);
		if (model) return { model, displayName: modelSpec };

		const found = getModelRegistry().find(provider, modelId);
		if (found) return { model: found, displayName: modelSpec };
	}

	throw new Error(
		`Could not resolve model "${modelSpec}". Use format provider/model-id (e.g. "zai/glm-5-turbo").`,
	);
}

/** Get available models (those with valid API keys). */
export async function getAvailableModels(): Promise<ResolvedModel[]> {
	const models = await getModelRegistry().getAvailable();
	return models.map((m: any) => ({ model: m, displayName: `${m.provider}/${m.id}` }));
}

// ============================================================================
// Gondolin-backed tool operations
// ============================================================================

const GUEST_WORKSPACE = "/workspace";

/** Convert a host path to a guest path inside the VM. */
function toGuestPath(hostCwd: string, hostPath: string): string {
	const rel = path.relative(hostCwd, hostPath);
	if (rel === "") return GUEST_WORKSPACE;
	if (rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new Error(`path escapes workspace: ${hostPath}`);
	}
	const posixRel = rel.split(path.sep).join(path.posix.sep);
	return path.posix.join(GUEST_WORKSPACE, posixRel);
}

/** POSIX shell quoting */
function shQuote(value: string): string {
	return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** Create read operations that go through the Gondolin VM. */
function createGondolinReadOps(vm: VM, hostCwd: string): ReadOperations {
	return {
		readFile: async (p) => {
			const guestPath = toGuestPath(hostCwd, p);
			const r = await vm.exec(["/bin/cat", guestPath]);
			if (!r.ok) throw new Error(`cat failed (${r.exitCode}): ${r.stderr}`);
			return r.stdoutBuffer;
		},
		access: async (p) => {
			const guestPath = toGuestPath(hostCwd, p);
			const r = await vm.exec(["/bin/sh", "-lc", `test -r ${shQuote(guestPath)}`]);
			if (!r.ok) throw new Error(`not readable: ${p}`);
		},
		detectImageMimeType: async (p) => {
			const guestPath = toGuestPath(hostCwd, p);
			try {
				const r = await vm.exec(["/bin/sh", "-lc", `file --mime-type -b ${shQuote(guestPath)}`]);
				if (!r.ok) return null;
				const m = r.stdout.trim();
				return ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(m) ? m : null;
			} catch { return null; }
		},
	};
}

/** Create write operations that go through the Gondolin VM. */
function createGondolinWriteOps(vm: VM, hostCwd: string): WriteOperations {
	return {
		writeFile: async (p, content) => {
			const guestPath = toGuestPath(hostCwd, p);
			const dir = path.posix.dirname(guestPath);
			const b64 = Buffer.from(content, "utf8").toString("base64");
			const script = [
				`set -eu`,
				`mkdir -p ${shQuote(dir)}`,
				`echo ${shQuote(b64)} | base64 -d > ${shQuote(guestPath)}`,
			].join("\n");
			const r = await vm.exec(["/bin/sh", "-lc", script]);
			if (!r.ok) throw new Error(`write failed (${r.exitCode}): ${r.stderr}`);
		},
		mkdir: async (dir) => {
			const guestDir = toGuestPath(hostCwd, dir);
			const r = await vm.exec(["/bin/mkdir", "-p", guestDir]);
			if (!r.ok) throw new Error(`mkdir failed (${r.exitCode}): ${r.stderr}`);
		},
	};
}

/** Create edit operations (read + write) that go through the Gondolin VM. */
function createGondolinEditOps(vm: VM, hostCwd: string): EditOperations {
	const readOps = createGondolinReadOps(vm, hostCwd);
	const writeOps = createGondolinWriteOps(vm, hostCwd);
	return {
		readFile: readOps.readFile,
		access: readOps.access,
		writeFile: writeOps.writeFile,
	};
}

/** Create bash operations that go through the Gondolin VM. */
function createGondolinBashOps(vm: VM, hostCwd: string): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			const guestCwd = toGuestPath(hostCwd, cwd);
			const ac = new AbortController();
			const onAbort = () => ac.abort();
			signal?.addEventListener("abort", onAbort, { once: true });

			let timedOut = false;
			const timer = timeout && timeout > 0
				? setTimeout(() => { timedOut = true; ac.abort(); }, timeout * 1000)
				: undefined;

			try {
				const sanitizedEnv: Record<string, string> | undefined = env
					? Object.fromEntries(
						Object.entries(env).filter(([, v]) => typeof v === "string") as [string, string][],
					)
					: undefined;

				const proc = vm.exec(["/bin/bash", "-lc", command], {
					cwd: guestCwd,
					signal: ac.signal,
					env: sanitizedEnv,
					stdout: "pipe",
					stderr: "pipe",
				});

				for await (const chunk of proc.output()) {
					onData(chunk.data);
				}

				const r = await proc;
				return { exitCode: r.exitCode };
			} catch (err) {
				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${timeout}`);
				throw err;
			} finally {
				if (timer) clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
			}
		},
	};
}

// ============================================================================
// Gondolin extension factory
// ============================================================================

/**
 * Create a pi extension factory that overrides built-in tools with
 * Gondolin-backed versions. This is the proper pi way to do it —
 * the extension registers tool overrides that route all file I/O
 * and shell execution through the Gondolin VM.
 *
 * Follows the same pattern as gondolin/host/examples/pi-gondolin.ts
 */
export function createGondolinExtensionFactory(
	vm: VM,
	hostCwd: string,
): ExtensionFactory {
	return (pi) => {
		const localCwd = hostCwd;

		// Override read tool to route through Gondolin VM
		const localRead = createReadTool(localCwd);
		pi.registerTool({
			...localRead,
			async execute(id, params, signal, onUpdate, ctx) {
				const tool = createReadTool(localCwd, {
					operations: createGondolinReadOps(vm, localCwd),
				});
				return tool.execute(id, params, signal, onUpdate);
			},
		});

		// Override write tool to route through Gondolin VM
		const localWrite = createWriteTool(localCwd);
		pi.registerTool({
			...localWrite,
			async execute(id, params, signal, onUpdate, ctx) {
				const tool = createWriteTool(localCwd, {
					operations: createGondolinWriteOps(vm, localCwd),
				});
				return tool.execute(id, params, signal, onUpdate);
			},
		});

		// Override edit tool to route through Gondolin VM
		const localEdit = createEditTool(localCwd);
		pi.registerTool({
			...localEdit,
			async execute(id, params, signal, onUpdate, ctx) {
				const tool = createEditTool(localCwd, {
					operations: createGondolinEditOps(vm, localCwd),
				});
				return tool.execute(id, params, signal, onUpdate);
			},
		});

		// Override bash tool to route through Gondolin VM
		const localBash = createBashTool(localCwd);
		pi.registerTool({
			...localBash,
			async execute(id, params, signal, onUpdate, ctx) {
				const tool = createBashTool(localCwd, {
					operations: createGondolinBashOps(vm, localCwd),
				});
				return tool.execute(id, params, signal, onUpdate);
			},
		});

		// Rewrite CWD in system prompt so the model sees /workspace
		pi.on("before_agent_start", async (event) => {
			const modified = event.systemPrompt.replace(
				`Current working directory: ${localCwd}`,
				`Current working directory: ${GUEST_WORKSPACE} (Gondolin VM, mounted from host: ${localCwd})`,
			);
			return { systemPrompt: modified };
		});
	};
}

// ============================================================================
// Role → tool mapping
// ============================================================================

/**
 * Get pi tool name strings for a role.
 *
 * Workers: full coding tools (read + write + edit + bash)
 * Validators: read-only tools (NO edit/write — RO at tool level)
 * Advisor: investigation only (no bash, no edits)
 * Orchestrator: research + bash, no file edits
 *
 * When the Gondolin extension is active, these tool names get their
 * execution routed through the VM automatically.
 */
function getToolNamesForRole(role: AgentRole): string[] {
	switch (role) {
		case "worker":
			return ["read", "write", "edit", "bash", "grep", "find", "ls"];
		case "scrutiny_validator":
		case "user_testing_validator":
		case "orchestrator":
			return ["read", "bash", "grep", "find", "ls"];
		case "advisor":
			return ["read", "grep", "find", "ls"];
	}
}

// ============================================================================
// Session factory
// ============================================================================

export interface CreateSessionOptions {
	cwd: string;
	role: AgentRole;
	model: Model<any>;
	systemPrompt: string;
	thinkingLevel?: ThinkingLevel;
	sandbox: Sandbox;
	signal?: AbortSignal;
}

/**
 * Create a pi AgentSession wired for a specific Mithril agent role.
 *
 * - If Gondolin VM is available (QEMU installed), an extension factory
 *   overrides read/write/edit/bash tools to route through the VM.
 * - If VM is not available, tools operate on host filesystem (dev mode).
 * - Lock coordination (sequential writes, parallel reads) is always enforced
 *   at the Sandbox level regardless of VM availability.
 */
export async function createMithrilSession(
	options: CreateSessionOptions,
): Promise<{ session: AgentSession; result: CreateAgentSessionResult }> {
	const { cwd, role, model, systemPrompt, thinkingLevel, sandbox } = options;

	const authStorage = getAuthStorage();
	const modelRegistry = getModelRegistry();
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false }, // We manage context ourselves
		retry: { enabled: true, maxRetries: 2 },
	});

	// Try to get the Gondolin VM. If QEMU is not installed, we fall back
	// to host-filesystem tools. The lock coordination still works either way.
	let vm: VM | null = null;
	if (!sandbox.isFallbackMode) {
		try {
			vm = await sandbox.getVM();
		} catch {
			// QEMU not available — tools will operate on host filesystem
			// Lock coordination still enforces sequential writes
			console.warn(
				"[mithril] Gondolin VM unavailable (QEMU not installed). " +
				"Tools will operate directly on host filesystem. " +
				"Install QEMU for full sandbox isolation.",
			);
			vm = null;
		}
	}

	// Build extension factories — if VM is available, add the Gondolin override
	const extensionFactories: ExtensionFactory[] = [];
	if (vm) {
		extensionFactories.push(createGondolinExtensionFactory(vm, sandbox.hostCwd));
	}

	// System prompt injected via DefaultResourceLoader
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: "",
		noExtensions: extensionFactories.length === 0, // Only skip if no extensions
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories,
		systemPromptOverride: () => systemPrompt,
	});
	await loader.reload();

	const toolNames = getToolNamesForRole(role);

	const result = await createAgentSession({
		cwd,
		model,
		thinkingLevel: thinkingLevel ?? "medium",
		authStorage,
		modelRegistry,
		tools: toolNames,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(),
		settingsManager,
	});

	return { session: result.session, result };
}

// ============================================================================
// Prompt execution
// ============================================================================

export interface PromptResult {
	output: string;
	tokensUsed: number;
	cost: number;
}

/**
 * Send a prompt to a pi AgentSession and collect the full response.
 */
export async function executePrompt(
	session: AgentSession,
	text: string,
	options?: {
		onDelta?: (delta: string) => void;
		onToolCall?: (toolName: string) => void;
		onToolResult?: (toolName: string, isError: boolean) => void;
		signal?: AbortSignal;
	},
): Promise<PromptResult> {
	let output = "";

	const unsubscribe = session.subscribe((event) => {
		switch (event.type) {
			case "message_update":
				if (event.assistantMessageEvent.type === "text_delta") {
					output += event.assistantMessageEvent.delta;
					options?.onDelta?.(event.assistantMessageEvent.delta);
				}
				break;
			case "tool_execution_start":
				options?.onToolCall?.(event.toolName);
				break;
			case "tool_execution_end":
				options?.onToolResult?.(event.toolName, event.isError);
				break;
		}
	});

	try {
		await session.prompt(text);

		// Extract usage from agent state
		const messages = session.agent.state.messages;
		let tokensUsed = 0;
		let cost = 0;

		for (const msg of messages) {
			if (msg.role === "assistant" && msg.usage) {
				tokensUsed += msg.usage.totalTokens ?? 0;
				cost += msg.usage.cost?.total ?? 0;
			}
		}

		return { output, tokensUsed, cost };
	} finally {
		unsubscribe();
	}
}
