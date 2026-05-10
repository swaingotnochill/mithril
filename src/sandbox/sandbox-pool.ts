/**
 * Gondolin VM pool with strict write exclusivity.
 *
 * INVARIANT: At most ONE agent holds write access at any time.
 * Multiple agents CAN hold read access concurrently.
 *
 * Write acquires are queued and granted in FIFO order.
 * Read acquires are always immediate as long as no write is pending
 * (a pending write still blocks new readers to prevent starvation).
 */

import { RealFSProvider, ReadonlyProvider, VM, type VMOptions } from "@earendil-works/gondolin";
import type { AgentRole } from "../types.js";

/**
 * Lock coordinator for sequential-writes / parallel-reads.
 *
 * Exported for testing. Use via SandboxPool in production.
 */
export class WriteLockCoordinator {
	/** Currently active RW holder, if any. */
	private writeHolder: string | null = null;
	/** Count of active RO holders. */
	private readCount = 0;
	/** FIFO queue of waiters. */
	private waitQueue: { id: string; mode: "rw" | "ro"; resolve: () => void }[] = [];

	/** Try to acquire immediately. Returns true if granted. */
	tryAcquire(id: string, mode: "rw" | "ro"): boolean {
		if (!this.canGrantImmediate(mode)) return false;
		this.trackGrant(id, mode);
		return true;
	}

	/** Acquire, queuing if necessary. Resolves when granted. */
	acquire(id: string, mode: "rw" | "ro"): Promise<void> {
		if (this.canGrantImmediate(mode)) {
			this.trackGrant(id, mode);
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			this.waitQueue.push({ id, mode, resolve });
		});
	}

	/** Release a held lock. Grants the next queued waiter if possible. */
	release(id: string): void {
		if (this.writeHolder === id) {
			this.writeHolder = null;
		} else {
			this.readCount = Math.max(0, this.readCount - 1);
		}
		this.processQueue();
	}

	getWriteHolder(): string | null { return this.writeHolder; }
	getReadCount(): number { return this.readCount; }
	getQueueLength(): number { return this.waitQueue.length; }

	private canGrantImmediate(mode: "rw" | "ro"): boolean {
		if (mode === "rw") {
			// RW requires: no active writer, no active readers, and no writer
			// ahead in the queue (the queue is checked externally by processQueue)
			return this.writeHolder === null && this.readCount === 0;
		}
		// RO requires: no active writer and no writer ahead in the queue
		return this.writeHolder === null && !this.hasQueuedWriter();
	}

	private hasQueuedWriter(): boolean {
		return this.waitQueue.some((w) => w.mode === "rw");
	}

	private trackGrant(id: string, mode: "rw" | "ro"): void {
		if (mode === "rw") {
			this.writeHolder = id;
		} else {
			this.readCount++;
		}
	}

	private processQueue(): void {
		while (this.waitQueue.length > 0) {
			const next = this.waitQueue[0];

			// For RW: must be first in queue with no active holders
			// For RO: must have no active writer and no writer ahead in queue
			if (next.mode === "rw") {
				if (this.writeHolder !== null || this.readCount > 0) break;
				// Check if there's a writer ahead of this one
				const writerAhead = this.waitQueue.indexOf(next) > 0 &&
					this.waitQueue.slice(0, this.waitQueue.indexOf(next)).some((w) => w.mode === "rw");
				if (writerAhead) break;
			} else {
				// RO: no active writer, no writer ahead in queue
				if (this.writeHolder !== null) break;
				const writerAhead = this.waitQueue.slice(0, this.waitQueue.indexOf(next)).some((w) => w.mode === "rw");
				if (writerAhead) break;
			}

			this.waitQueue.shift();
			this.trackGrant(next.id, next.mode);
			next.resolve();
		}
	}
}

// ============================================================================

const WORKSPACE_MOUNT = "/workspace";

export interface SandboxPoolOptions {
	cwd: string;
	image?: string;
	maxVms?: number;
}

interface ManagedVM {
	vm: VM;
	role: AgentRole;
	agentId: string;
	mountMode: "rw" | "ro";
	inUse: boolean;
}

type Waiter = { agentId: string; mode: "rw" | "ro"; resolve: (vm: VM) => void };

/**
 * Gondolin VM pool with sequential-writes / parallel-reads enforcement.
 *
 * - At most one RW mount exists at a time.
 * - Multiple RO mounts can coexist.
 * - New RO acquires are allowed while RW is held ONLY if no RW waiter is queued
 *   (prevents write starvation from continuous readers).
 * - RW acquires block until all current RO holders release AND no prior RW waiter exists.
 */
export class SandboxPool {
	private vms = new Map<string, ManagedVM>();
	private cwd: string;
	private image: string;
	private maxVms: number;

	private lock = new WriteLockCoordinator();

	constructor(options: SandboxPoolOptions) {
		this.cwd = options.cwd;
		this.image = options.image ?? "alpine-base:latest";
		this.maxVms = options.maxVms ?? 5;
	}

	/**
	 * Acquire a sandbox.
	 *
	 * - "rw": Blocks until no other RW or RO holders exist, then grants exclusive write.
	 * - "ro": Returns immediately if no RW is held and no RW is queued.
	 *          Blocks if an RW is held or an RW waiter is ahead in queue.
	 */
	async acquire(agentId: string, role: AgentRole, mode: "rw" | "ro"): Promise<VM> {
		// Reuse existing VM for this agent if still active
		const existing = this.vms.get(agentId);
		if (existing?.inUse) return existing.vm;

		// Try immediate lock grant
		if (this.lock.tryAcquire(agentId, mode)) {
			return this.grant(agentId, role, mode);
		}

		// Must wait for lock
		await this.lock.acquire(agentId, mode);
		return this.grant(agentId, role, mode);
	}

	/**
	 * Release a sandbox. Frees the RW lock or decrements the RO count.
	 * Grants the next queued waiter if possible.
	 */
	async release(agentId: string): Promise<void> {
		const managed = this.vms.get(agentId);
		if (!managed) return;

		managed.inUse = false;

		if (managed.mountMode === "rw") {
			this.lock.release(agentId);
		} else {
			this.lock.release(agentId);
		}
	}

	/**
	 * Shut down all VMs.
	 */
	async dispose(): Promise<void> {
		for (const [, managed] of this.vms) {
			await managed.vm.close().catch(() => undefined);
		}
		this.vms.clear();
		this.lock = new WriteLockCoordinator(); // reset
	}

	// ============================================================================
	// Internal
	// ============================================================================

	// Lock coordination is delegated to WriteLockCoordinator
	// SandboxPool manages VM lifecycle (creation, reuse, eviction)

	private async grant(agentId: string, role: AgentRole, mode: "rw" | "ro"): Promise<VM> {
		// Try to reuse an idle VM with the same mount mode
		for (const [id, managed] of this.vms) {
			if (!managed.inUse && managed.mountMode === mode) {
				managed.inUse = true;
				managed.agentId = agentId;
				managed.role = role;
				this.vms.delete(id);
				this.vms.set(agentId, managed);
				return managed.vm;
				return managed.vm;
			}
		}

		// Evict idle VMs if at capacity
		if (this.vms.size >= this.maxVms) {
			for (const [id, managed] of this.vms) {
				if (!managed.inUse) {
					await managed.vm.close().catch(() => undefined);
					this.vms.delete(id);
					break;
				}
			}
		}

		// Create new VM — RO mounts use ReadonlyProvider wrapper
		const realProvider = new RealFSProvider(this.cwd);
		const mountProvider = mode === "ro" ? new ReadonlyProvider(realProvider) : realProvider;

		const vfs: VMOptions["vfs"] = {
			mounts: {
				[WORKSPACE_MOUNT]: mountProvider,
			},
		};

		const vm = await VM.create({ vfs });
		this.vms.set(agentId, { vm, role, agentId, mountMode: mode, inUse: true });
		return vm;
	}

	// Lock tracking is handled by WriteLockCoordinator
	// This just tracks the VM reference
}
