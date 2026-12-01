const MAX_EXPANSIONS = 512;
const MAX_WORK = 20_000;

function closingBrace(glob: string, open: number): number {
	let depth = 0;
	for (let i = open; i < glob.length; i++) {
		const c = glob.charAt(i);
		if (c === "{") depth++;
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
		if (c === "{") depth++;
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

function segmentMatches(pattern: string, text: string): boolean {
	let p = 0;
	let t = 0;
	let star = -1;
	let mark = 0;
	while (t < text.length) {
		const pc = pattern.charAt(p);
		if (p < pattern.length && pc === "*") {
			star = p++;
			mark = t;
		} else if (p < pattern.length && (pc === "?" || pc === text.charAt(t))) {
			p++;
			t++;
		} else if (star >= 0) {
			p = star + 1;
			t = ++mark;
		} else {
			return false;
		}
	}
	while (pattern.charAt(p) === "*") p++;
	return p === pattern.length;
}

function segmentsMatch(pattern: string[], path: string[]): boolean {
	const m = pattern.length;
	const n = path.length;
	let below = Array.from({ length: n + 1 }, (_, j) => j === n);
	for (let i = m - 1; i >= 0; i--) {
		const segment = pattern[i] as string;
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
	| { matches: (path: string) => boolean }
	| { overflow: true };

/** Expand a glob's braces once and return a matcher for repo-relative paths, or an overflow result when it expands to more than 512 alternatives. Gitignore-style: no `/` matches the basename at any depth, otherwise anchored at the root. Supports `*`, `**` as a whole segment, `?` and nested `{a,b}`; matching takes time proportional to pattern length times path length. */
export function compileGlob(glob: string): CompiledGlob {
	const anchored = glob.includes("/");
	const alternatives = expandBraces(anchored ? glob.replace(/^\//, "") : glob, {
		work: 0,
	});
	if (alternatives === undefined) return { overflow: true };
	const patterns = alternatives.map((alternative) => alternative.split("/"));
	return {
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
