const MAX_EXPANSIONS = 64;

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

function expandBraces(glob: string): string[] {
	let results = [""];
	let i = 0;
	while (i < glob.length) {
		const c = glob.charAt(i);
		const close = c === "{" ? closingBrace(glob, i) : -1;
		if (close > i) {
			const options = splitTopLevel(glob.slice(i + 1, close)).flatMap(
				expandBraces,
			);
			if (results.length * options.length <= MAX_EXPANSIONS) {
				results = results.flatMap((prefix) =>
					options.map((option) => prefix + option),
				);
				i = close + 1;
				continue;
			}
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

/** Gitignore-style glob match on a repo-relative path: no `/` matches the basename at any depth, otherwise anchored at the root. Supports `*`, `**` as a whole segment, `?` and nested `{a,b}`; runs in time proportional to pattern length times path length. */
export function globMatches(path: string, glob: string): boolean {
	const anchored = glob.includes("/");
	const subject = anchored ? path : (path.split("/").pop() ?? path);
	const pathSegments = subject.split("/");
	return expandBraces(anchored ? glob.replace(/^\//, "") : glob).some(
		(alternative) => segmentsMatch(alternative.split("/"), pathSegments),
	);
}
