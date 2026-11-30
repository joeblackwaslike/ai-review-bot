import type { Page } from "./types.js";

interface PaginateOptions {
	offset?: number;
	limit?: number;
	defaultLimit: number;
	maxLimit: number;
	totalExact?: boolean;
	notes?: string[];
}

/** Slice `all` into one page, clamping `limit` to `maxLimit` and reporting the effective values. */
export function paginate<T>(all: T[], opts: PaginateOptions): Page<T> {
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
	const items = all.slice(offset, offset + limit);
	const end = offset + items.length;
	return {
		total: all.length,
		offset,
		limit,
		returned: items.length,
		next_offset: end < all.length ? end : null,
		items,
		total_exact: opts.totalExact ?? true,
		notes,
	};
}
