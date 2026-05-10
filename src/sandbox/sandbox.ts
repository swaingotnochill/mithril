/**
 * Sandbox — single Gondolin VM for the workspace.
 *
 * Architecture:
 * - ONE Gondolin VM with the workspace mounted RW at /workspace
 * - Sequential writes enforced at the APPLICATION level via WriteLockCoordinator
 *   (only one agent holds the write lock at a time)
 * - Parallel reads allowed (multiple agents can read concurrently)
 * - RO enforcement for validators done at the TOOL level (they don't get
 *   edit/write tools), not by creating separate VMs with RO mounts
 *
 * Why one VM, not one per agent:
 * - We have a single writer at a time anyway (sequential writes)
 * - Multiple VMs = wasted resources for a constraint we already enforce
 * - The VM provides HOST isolation, not inter-agent isolation
 * - Inter-agent write conflicts are prevented by WriteLockCoordinator
 */

import { RealFSProvider, VM, type VMOptions } from "@earendil-works/gondolin";
import type { AgentRole } from "../types.js";

const GUEST_WORKSPACE = "/workspace";

export interface SandboxOptions {
	cwd: string;
	image?: string;
	/** If true, skip Gondolin VM and use host filesystem directly. */
	noVm?: boolean;
}

/**
 * Single Gondolin VM shared across all agents in a mission.
 *
 * Lifecycle:
 * 1. Created at mission start
 * 2. All agents use the same VM for tool execution
 * 3. Write exclusivity enforced by WriteLockCoordinator (not by VM mounts)
 * 4. Destroyed at mission end
 *
 * Fallback: if QEMU is not installed, tools operate directly on the host
 * filesystem. This is for DEVELOPMENT ONLY — production must have QEMU.
 * The lock coordination still works regardless of QEMU availability.
 */
export class Sandbox {
	private vm: VM | null = null;
	private vmStarting: Promise<VM> | null = null;
	private readonly cwd: string;
	private readonly image: string;
	private readonly noVm: boolean;

	/** Is the Gondolin VM available? */
	get isVmAvailable(): boolean {
		return this.vm !== null || this.vmStarting !== null;
	}

	/** Are we in fallback mode (no VM)? */
	get isFallbackMode(): boolean {
		return this.noVm;
	}

	/** Write lock coordinator — ensures sequential writes */
	private writeHolder: string | null = null;
	private readCount = 0;
	private waitQueue: { id: string; mode: "rw" | "ro"; resolve: () => void }[] = [];

	constructor(options: SandboxOptions) {
		this.cwd = options.cwd;
		this.image = options.image ?? "alpine-base:latest";
		this.noVm = options.noVm ?? false;
	}

	/**
	 * Get or create the Gondolin VM.
	 * Lazy initialization — VM starts only when first needed.
	 */
	async getVM(): Promise<VM> {
		if (this.noVm) throw new Error("VM not available (fallback mode)");
		if (this.vm) return this.vm;
		if (this.vmStarting) return this.vmStarting;

		this.vmStarting = (async () => {
			const provider = new RealFSProvider(this.cwd);

			const vfs: VMOptions["vfs"] = {
				mounts: {
					[GUEST_WORKSPACE]: provider,
				},
			};

			const created = await VM.create({ vfs });
			this.vm = created;
			return created;
		})();

		return this.vmStarting;
	}

	/** The guest path where the workspace is mounted. */
	get guestWorkspace(): string {
		return GUEST_WORKSPACE;
	}

	/** The host cwd that's mounted into the VM. */
	get hostCwd(): string {
		return this.cwd;
	}

	// ============================================================================
	// Write Lock Coordination (sequential writes, parallel reads)
	// ============================================================================

	/**
	 * Acquire write lock. Blocks until no other writer or readers are active.
	 * Only ONE agent can hold the write lock at a time.
	 */
	async acquireWrite(agentId: string): Promise<void> {
		if (this.writeHolder === null && this.readCount === 0 && !this.hasQueuedWriter()) {
			this.writeHolder = agentId;
			return;
		}

		return new Promise<void>((resolve) => {
			this.waitQueue.push({ id: agentId, mode: "rw", resolve });
		});
	}

	/**
	 * Acquire read lock. Returns immediately if no writer is active
	 * and no writer is queued (prevents write starvation).
	 */
	async acquireRead(agentId: string): Promise<void> {
		if (this.writeHolder === null && !this.hasQueuedWriter()) {
			this.readCount++;
			return;
		}

		return new Promise<void>((resolve) => {
			this.waitQueue.push({ id: agentId, mode: "ro", resolve });
		});
	}

	/**
	 * Release a lock (write or read).
	 * Grants the next queued waiter if possible.
	 */
	release(agentId: string): void {
		if (this.writeHolder === agentId) {
			this.writeHolder = null;
		} else {
			this.readCount = Math.max(0, this.readCount - 1);
		}
		this.processQueue();
	}

	/** Who currently holds the write lock? */
	getWriteHolder(): string | null {
		return this.writeHolder;
	}

	/** How many active readers? */
	getReadCount(): number {
		return this.readCount;
	}

	/** How many agents waiting in queue? */
	getQueueLength(): number {
		return this.waitQueue.length;
	}

	/**
	 * Check if an agent can perform a given mount mode.
	 * Workers need "rw", validators need "ro".
	 * Enforced by the lock coordinator, not by the VM.
	 */
	canAccess(agentId: string, mode: "rw" | "ro"): boolean {
		if (mode === "rw") {
			return this.writeHolder === agentId;
		}
		// RO: allowed if no writer is active, or if this agent is just reading
		return this.writeHolder === null;
	}

	// ============================================================================
	// Lifecycle
	// ============================================================================

	async dispose(): Promise<void> {
		if (this.vm) {
			await this.vm.close().catch(() => undefined);
			this.vm = null;
			this.vmStarting = null;
		}
		this.writeHolder = null;
		this.readCount = 0;
		this.waitQueue = [];
	}

	// ============================================================================
	// Internal
	// ============================================================================

	private hasQueuedWriter(): boolean {
		return this.waitQueue.some((w) => w.mode === "rw");
	}

	private processQueue(): void {
		while (this.waitQueue.length > 0) {
			const next = this.waitQueue[0];

			if (next.mode === "rw") {
				// RW needs: no active writer, no active readers
				if (this.writeHolder !== null || this.readCount > 0) break;
				// Check no writer ahead in queue
				const idx = this.waitQueue.indexOf(next);
				const writerAhead = idx > 0 && this.waitQueue.slice(0, idx).some((w) => w.mode === "rw");
				if (writerAhead) break;

				this.waitQueue.shift();
				this.writeHolder = next.id;
				next.resolve();
			} else {
				// RO needs: no active writer, no writer ahead in queue
				if (this.writeHolder !== null) break;
				const idx = this.waitQueue.indexOf(next);
				const writerAhead = idx > 0 && this.waitQueue.slice(0, idx).some((w) => w.mode === "rw");
				if (writerAhead) break;

				this.waitQueue.shift();
				this.readCount++;
				next.resolve();
			}
		}
	}
}
