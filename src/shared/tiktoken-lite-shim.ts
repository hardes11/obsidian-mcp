import { Tiktoken } from "js-tiktoken/lite";
import o200k_base from "js-tiktoken/ranks/o200k_base";
import cl100k_base from "js-tiktoken/ranks/cl100k_base";

export function getEncoding(encoding: string): Tiktoken {
	if (encoding === "o200k_base") return new Tiktoken(o200k_base);
	if (encoding === "cl100k_base") return new Tiktoken(cl100k_base);
	throw new Error(`Unsupported tiktoken encoding: ${encoding}`);
}
