import { describe, expect, it } from "vitest";
import {
	declarationPattern,
	declaredName,
	languageOf,
	lexicalDeclarations,
} from "./lexical-symbols.js";

describe("inherited property names", () => {
	it.each([
		"toString",
		"constructor",
		"__proto__",
		"hasOwnProperty",
	])("treats %s as an unknown language and extension", (name) => {
		expect(lexicalDeclarations(name)).toBeUndefined();
		expect(languageOf(`x.${name}`)).toBeUndefined();
		expect(declarationPattern(name, "f")).toBeUndefined();
		expect(declaredName("function f() {}", name)).toBe("function f() {}");
	});
});
