import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { countTokens } from "tokenizer-core";
import { getEncoding } from "../src/shared/tiktoken-lite-shim";

describe("tiktoken-lite-shim", () => {
	it("matches full js-tiktoken counts for o200k_base and cl100k_base", async () => {
		const sample = "Persistent agent memory and Graph-RAG retrieval over Markdown vaults.";
		const gpt4o = await countTokens(sample, "gpt-4o", "/tmp");
		const gpt4 = await countTokens(sample, "gpt-4", "/tmp");
		const claude = await countTokens(sample, "claude", "/tmp");

		assert.equal(gpt4o.source, "exact");
		assert.equal(gpt4o.tokens, getEncoding("o200k_base").encode(sample).length);
		assert.equal(gpt4.source, "exact");
		assert.equal(gpt4.tokens, getEncoding("cl100k_base").encode(sample).length);
		assert.equal(claude.source, "approx");
		assert.ok(claude.tokens > gpt4o.tokens);
	});

	it("rejects unused legacy encodings cleanly", () => {
		assert.throws(() => getEncoding("gpt2"), /Unsupported tiktoken encoding/);
	});
});
