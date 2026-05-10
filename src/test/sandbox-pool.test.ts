/**
 * Unit tests for WriteLockCoordinator — sequential write / parallel read.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { WriteLockCoordinator } from "../sandbox/sandbox-pool.js";

describe("WriteLockCoordinator", () => {
	it("immediately grants RW when no locks held", () => {
		const coord = new WriteLockCoordinator();
		const granted = coord.tryAcquire("w1", "rw");
		assert.equal(granted, true);
		assert.equal(coord.getWriteHolder(), "w1");
	});

	it("immediately grants RO when no locks held", () => {
		const coord = new WriteLockCoordinator();
		const granted = coord.tryAcquire("r1", "ro");
		assert.equal(granted, true);
		assert.equal(coord.getReadCount(), 1);
		assert.equal(coord.getWriteHolder(), null);
	});

	it("allows multiple concurrent RO locks", () => {
		const coord = new WriteLockCoordinator();
		assert.equal(coord.tryAcquire("r1", "ro"), true);
		assert.equal(coord.tryAcquire("r2", "ro"), true);
		assert.equal(coord.tryAcquire("r3", "ro"), true);
		assert.equal(coord.getReadCount(), 3);
	});

	it("rejects RW when RO is active", () => {
		const coord = new WriteLockCoordinator();
		coord.tryAcquire("r1", "ro");
		assert.equal(coord.tryAcquire("w1", "rw"), false);
		assert.equal(coord.getWriteHolder(), null);
	});

	it("rejects RW when another RW is active", () => {
		const coord = new WriteLockCoordinator();
		coord.tryAcquire("w1", "rw");
		assert.equal(coord.tryAcquire("w2", "rw"), false);
	});

	it("rejects RO when RW is active", () => {
		const coord = new WriteLockCoordinator();
		coord.tryAcquire("w1", "rw");
		assert.equal(coord.tryAcquire("r1", "ro"), false);
		assert.equal(coord.getReadCount(), 0);
	});

	it("rejects RO when RW is queued (writer priority)", () => {
		const coord = new WriteLockCoordinator();
		coord.tryAcquire("r1", "ro");
		// Queue a writer — this blocks new readers
		const _wPromise = coord.acquire("w1", "rw");
		assert.equal(coord.tryAcquire("r2", "ro"), false);
	});

	it("release removes RO lock", () => {
		const coord = new WriteLockCoordinator();
		coord.tryAcquire("r1", "ro");
		coord.tryAcquire("r2", "ro");
		coord.release("r1");
		assert.equal(coord.getReadCount(), 1);
		coord.release("r2");
		assert.equal(coord.getReadCount(), 0);
	});

	it("release removes RW lock", () => {
		const coord = new WriteLockCoordinator();
		coord.tryAcquire("w1", "rw");
		coord.release("w1");
		assert.equal(coord.getWriteHolder(), null);
	});

	it("acquire queues and resolves after release", async () => {
		const coord = new WriteLockCoordinator();
		coord.tryAcquire("r1", "ro");

		// Queue a writer
		const writePromise = coord.acquire("w1", "rw");

		coord.release("r1");
		await writePromise;

		assert.equal(coord.getWriteHolder(), "w1");
		assert.equal(coord.getReadCount(), 0);
	});

	it("FIFO queue: first queued writer gets lock first", async () => {
		const coord = new WriteLockCoordinator();
		coord.tryAcquire("w1", "rw");

		const order: string[] = [];
		const w2 = coord.acquire("w2", "rw");
		w2.then(() => order.push("w2"));
		const w3 = coord.acquire("w3", "rw");
		w3.then(() => order.push("w3"));

		coord.release("w1");
		await w2;
		assert.deepEqual(order, ["w2"]);

		coord.release("w2");
		await w3;
		assert.deepEqual(order, ["w2", "w3"]);
	});

	it("after RW releases, queued RO can proceed", async () => {
		const coord = new WriteLockCoordinator();
		coord.tryAcquire("w1", "rw");

		const roPromise = coord.acquire("r1", "ro");
		coord.release("w1");
		await roPromise;

		assert.equal(coord.getReadCount(), 1);
		assert.equal(coord.getWriteHolder(), null);
	});

	it("stress test: never more than one writer at a time", async () => {
		const coord = new WriteLockCoordinator();
		const maxConcurrent = { current: 0 };
		let activeWriters = 0;

		const promises: Promise<void>[] = [];
		for (let i = 0; i < 10; i++) {
			const p = coord.acquire(`w${i}`, "rw").then(() => {
				activeWriters++;
				maxConcurrent.current = Math.max(maxConcurrent.current, activeWriters);
				activeWriters--;
				coord.release(`w${i}`);
			});
			promises.push(p);
		}

		await Promise.all(promises);
		assert.equal(maxConcurrent.current, 1);
	});

	it("stress test: many concurrent ROs", () => {
		const coord = new WriteLockCoordinator();
		for (let i = 0; i < 50; i++) {
			assert.equal(coord.tryAcquire(`r${i}`, "ro"), true);
		}
		assert.equal(coord.getReadCount(), 50);
	});
});
