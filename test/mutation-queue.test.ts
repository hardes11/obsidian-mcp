import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { withMutationLock } from "../src/shared/mutation-queue";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("withMutationLock", () => {
	it("executes mutations sequentially in FIFO order and recovers from failures", async () => {
		const events: string[] = [];

		const t1 = withMutationLock(async () => {
			events.push("start-1");
			await sleep(25);
			events.push("end-1");
			return 1;
		});

		const t2 = withMutationLock(async () => {
			events.push("start-2");
			throw new Error("boom");
		});

		const t3 = withMutationLock(async () => {
			events.push("start-3");
			await sleep(5);
			events.push("end-3");
			return 3;
		});

		assert.equal(await t1, 1);
		await assert.rejects(t2, /boom/);
		assert.equal(await t3, 3);
		assert.deepEqual(events, ["start-1", "end-1", "start-2", "start-3", "end-3"]);
	});
});
