import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) =>
	JSON.parse(readFileSync(path, "utf8")) as { engines?: { node?: string } };

function minimum(range: string | undefined): number[] {
	const match = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(range ?? "");
	if (!match) throw new Error(`cannot read a minimum from ${range}`);
	return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

const atLeast = (a: number[], b: number[]) => {
	for (let i = 0; i < 3; i++) {
		if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	}
	return true;
};

describe("node engines", () => {
	it("is no lower than what @vercel/sandbox requires", () => {
		const repo = minimum(read("package.json").engines?.node);
		const sdk = minimum(
			read("node_modules/@vercel/sandbox/package.json").engines?.node,
		);

		expect(atLeast(repo, sdk)).toBe(true);
	});

	it("is met by the Node major the CI setup action installs", () => {
		const setup = readFileSync(".github/actions/setup/action.yml", "utf8");
		const major = Number(/node-version:\s*"?(\d+)/.exec(setup)?.[1]);

		expect(major).toBeGreaterThanOrEqual(
			minimum(read("package.json").engines?.node)[0] ?? 0,
		);
	});
});
