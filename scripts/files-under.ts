import { readdir } from "node:fs/promises";
import { join } from "node:path";

interface Entry {
	name: string;
	isDirectory(): boolean;
}

const byName = (a: Entry, b: Entry): number =>
	a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** Every file under `dir`, in one order whatever order the filesystem enumerates, so anything derived from the list (a content hash) is stable. */
export async function filesUnder(
	dir: string,
	read: (dir: string) => Promise<Entry[]> = (d) =>
		readdir(d, { withFileTypes: true }),
): Promise<string[]> {
	const entries = (await read(dir)).sort(byName);
	const nested = await Promise.all(
		entries.map((e) =>
			e.isDirectory()
				? filesUnder(join(dir, e.name), read)
				: [join(dir, e.name)],
		),
	);
	return nested.flat();
}
