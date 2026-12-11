import type { Page } from "./types.js";

interface PaginateOptions {
	offset?: number | undefined;
	limit?: number | undefined;
	defaultLimit: number;
	maxLimit: number;
	totalExact?: boolean | undefined;
	notes?: string[] | undefined;
}

/** Build one page of a list of `total` items, fetching only the requested range, clamping `limit` to `maxLimit` and reporting the effective values. */
export function paginateWindow<T>(
	total: number,
	fetch: (start: number, end: number) => T[],
	opts: PaginateOptions,
): Page<T> {
	const rawOffset = opts.offset;
	const rawLimit = opts.limit;
	const offset =
		rawOffset !== undefined && Number.isFinite(rawOffset)
			? Math.max(0, Math.floor(rawOffset))
			: 0;
	const requested =
		rawLimit !== undefined && Number.isFinite(rawLimit)
			? Math.floor(rawLimit)
			: opts.defaultLimit;
	const limit = Math.min(Math.max(1, requested), opts.maxLimit);
	const notes = [...(opts.notes ?? [])];
	if (limit !== requested) notes.push(`limit clamped to ${limit}`);
	const items = fetch(Math.min(offset, total), Math.min(offset + limit, total));
	const end = offset + items.length;
	return {
		total,
		offset,
		limit,
		returned: items.length,
		next_offset: end < total ? end : null,
		items,
		total_exact: opts.totalExact ?? true,
		notes,
	};
}

/** Slice `all` into one page, clamping `limit` to `maxLimit` and reporting the effective values. */
export function paginate<T>(all: T[], opts: PaginateOptions): Page<T> {
	return paginateWindow(
		all.length,
		(start, end) => all.slice(start, end),
		opts,
	);
}
