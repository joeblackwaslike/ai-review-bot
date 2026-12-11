const MAX_EXPANSIONS = 512;
const MAX_WORK = 20_000;

function closingBrace(glob: string, open: number): number {
	let depth = 0;
	for (let i = open; i < glob.length; i++) {
		const c = glob.charAt(i);
		if (c === "\\") i++;
		else if (c === "{") depth++;
		else if (c === "}" && --depth === 0) return i;
	}
	return -1;
}

function splitTopLevel(body: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < body.length; i++) {
		const c = body.charAt(i);
		if (c === "\\") i++;
		else if (c === "{") depth++;
		else if (c === "}") depth--;
		else if (c === "," && depth === 0) {
			parts.push(body.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(body.slice(start));
	return parts;
}

interface Budget {
	work: number;
}

function expandBraces(glob: string, budget: Budget): string[] | undefined {
	budget.work += glob.length;
	if (budget.work > MAX_WORK) return undefined;
	let results = [""];
	let i = 0;
	while (i < glob.length) {
		const c = glob.charAt(i);
		if (c === "\\" && i + 1 < glob.length) {
			const escaped = glob.slice(i, i + 2);
			results = results.map((result) => result + escaped);
			i += 2;
			continue;
		}
		const close = c === "{" ? closingBrace(glob, i) : -1;
		if (close > i) {
			const options: string[] = [];
			for (const part of splitTopLevel(glob.slice(i + 1, close))) {
				const expanded = expandBraces(part, budget);
				if (expanded === undefined) return undefined;
				options.push(...expanded);
				if (options.length > MAX_EXPANSIONS) return undefined;
			}
			if (results.length * options.length > MAX_EXPANSIONS) return undefined;
			results = results.flatMap((prefix) =>
				options.map((option) => prefix + option),
			);
			i = close + 1;
			continue;
		}
		results = results.map((result) => result + c);
		i++;
	}
	return results;
}

type Token = ((c: string) => boolean) | null;

function parseClass(
	pattern: string,
	open: number,
): { test: (c: string) => boolean; end: number } | undefined {
	let i = open + 1;
	const negate = pattern.charAt(i) === "!" || pattern.charAt(i) === "^";
	if (negate) i++;
	const members: string[] = [];
	const ranges: [string, string][] = [];
	let first = true;
	while (i < pattern.length && (pattern.charAt(i) !== "]" || first)) {
		first = false;
		let c = pattern.charAt(i);
		if (c === "\\" && i + 1 < pattern.length) c = pattern.charAt(++i);
		const dash = pattern.charAt(i + 1);
		const hi = pattern.charAt(i + 2);
		if (dash === "-" && hi !== "" && hi !== "]") {
			const end = hi === "\\" ? pattern.charAt(i + 3) : hi;
			ranges.push([c, end]);
			i += hi === "\\" ? 4 : 3;
		} else {
			members.push(c);
			i++;
		}
	}
	if (i >= pattern.length) return undefined;
	const inClass = (c: string) =>
		members.includes(c) || ranges.some(([lo, hi]) => c >= lo && c <= hi);
	return { test: (c) => inClass(c) !== negate, end: i };
}

function tokenize(pattern: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	while (i < pattern.length) {
		const c = pattern.charAt(i);
		if (c === "*") {
			tokens.push(null);
			i++;
		} else if (c === "?") {
			tokens.push((t) => t !== "");
			i++;
		} else if (c === "[") {
			const parsed = parseClass(pattern, i);
			if (parsed === undefined) {
				tokens.push((t) => t === "[");
				i++;
			} else {
				tokens.push(parsed.test);
				i = parsed.end + 1;
			}
		} else {
			const literal =
				c === "\\" && i + 1 < pattern.length ? pattern.charAt(++i) : c;
			tokens.push((t) => t === literal);
			i++;
		}
	}
	return tokens;
}

function segmentMatches(pattern: Token[], text: string): boolean {
	let p = 0;
	let t = 0;
	let star = -1;
	let mark = 0;
	while (t < text.length) {
		const token = pattern[p];
		if (p < pattern.length && token === null) {
			star = p++;
			mark = t;
		} else if (token?.(text.charAt(t))) {
			p++;
			t++;
		} else if (star >= 0) {
			p = star + 1;
			t = ++mark;
		} else {
			return false;
		}
	}
	while (pattern[p] === null) p++;
	return p === pattern.length;
}

type PatternSegment = Token[] | "**";

function segmentsMatch(pattern: PatternSegment[], path: string[]): boolean {
	const m = pattern.length;
	const n = path.length;
	const only = pattern[0];
	if (m === 1 && n === 1 && only !== "**" && only !== undefined)
		return segmentMatches(only, path[0] as string);
	let below = Array.from({ length: n + 1 }, (_, j) => j === n);
	for (let i = m - 1; i >= 0; i--) {
		const segment = pattern[i] as PatternSegment;
		const current: boolean[] = new Array<boolean>(n + 1).fill(false);
		if (segment === "**") {
			const last = i === m - 1;
			for (let j = n; j >= 0; j--) {
				current[j] = last
					? j < n
					: (below[j] as boolean) || (j < n && (current[j + 1] as boolean));
			}
		} else {
			for (let j = n - 1; j >= 0; j--) {
				current[j] =
					(below[j + 1] as boolean) &&
					segmentMatches(segment, path[j] as string);
			}
		}
		below = current;
	}
	return below[0] as boolean;
}

export type CompiledGlob =
	| { matches: (path: string) => boolean; alternatives: number }
	| { overflow: true };

/** Expand a glob's braces once and return a matcher for repo-relative paths, or an overflow result when it expands to more than 512 alternatives. Gitignore-style: no `/` matches the basename at any depth, otherwise anchored at the root. Supports `*`, `**` as a whole segment, `?`, `[abc]`/`[a-z]`/`[!x]` classes, `\\` escapes and nested `{a,b}`; matching takes time proportional to pattern length times path length. */
export function compileGlob(glob: string): CompiledGlob {
	const anchored = glob.includes("/");
	const alternatives = expandBraces(anchored ? glob.replace(/^\//, "") : glob, {
		work: 0,
	});
	if (alternatives === undefined) return { overflow: true };
	const patterns = alternatives.map((alternative) =>
		alternative
			.split("/")
			.map((segment) => (segment === "**" ? "**" : tokenize(segment))),
	);
	return {
		alternatives: patterns.length,
		matches: (path) => {
			const subject = anchored ? path : (path.split("/").pop() ?? path);
			const segments = subject.split("/");
			return patterns.some((pattern) => segmentsMatch(pattern, segments));
		},
	};
}

/** Match one path against one glob; false when the glob overflows. Compile once with `compileGlob` to test many paths. */
export function globMatches(path: string, glob: string): boolean {
	const compiled = compileGlob(glob);
	return "matches" in compiled && compiled.matches(path);
}
