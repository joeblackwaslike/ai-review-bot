function translate(glob: string): string {
	let out = "";
	let braceDepth = 0;
	for (let i = 0; i < glob.length; i++) {
		const c = glob.charAt(i);
		if (c === "*") {
			if (glob.charAt(i + 1) === "*") {
				const slash = glob.charAt(i + 2) === "/";
				out += slash ? "(?:.*/)?" : ".*";
				i += slash ? 2 : 1;
			} else {
				out += "[^/]*";
			}
		} else if (c === "?") {
			out += "[^/]";
		} else if (c === "{" && braceDepth === 0 && glob.indexOf("}", i) > i) {
			braceDepth = 1;
			out += "(?:";
		} else if (c === "}" && braceDepth === 1) {
			braceDepth = 0;
			out += ")";
		} else if (c === "," && braceDepth === 1) {
			out += "|";
		} else {
			out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return out;
}

/** Gitignore-style glob match on a repo-relative path: no `/` matches the basename at any depth, otherwise anchored at the root. Supports `*`, `**`, `?` and one level of `{a,b}`. */
export function globMatches(path: string, glob: string): boolean {
	const anchored = glob.includes("/");
	const pattern = translate(anchored ? glob.replace(/^\//, "") : glob);
	const subject = anchored ? path : (path.split("/").pop() ?? path);
	return new RegExp(`^${pattern}$`).test(subject);
}
