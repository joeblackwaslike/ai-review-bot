import type { z } from "zod";

const MAX_REPORTED = 5;

type AnySchema = z.ZodTypeAny;

interface Def {
	type?: string;
	innerType?: AnySchema;
	shape?: Record<string, AnySchema>;
	valueType?: AnySchema;
	in?: AnySchema;
}

function unwrap(schema: AnySchema | undefined): Def | undefined {
	let def = (schema as { def?: Def } | undefined)?.def;
	while (def && (def.innerType || (def.type === "pipe" && def.in))) {
		def = (def.innerType ?? def.in)?.def as Def | undefined;
	}
	return def;
}

function child(schema: AnySchema | undefined, key: string): AnySchema | null {
	const def = unwrap(schema);
	if (def?.type === "object" && def.shape) {
		return Object.hasOwn(def.shape, key) ? (def.shape[key] ?? null) : null;
	}
	if (def?.type === "record" && def.valueType) return def.valueType;
	return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function walk(
	raw: unknown,
	schemas: ReadonlyArray<AnySchema | undefined>,
	path: string[],
	out: string[],
): void {
	if (!isPlainObject(raw)) return;
	for (const [key, value] of Object.entries(raw)) {
		const next = schemas.map((schema) => child(schema, key) ?? undefined);
		if (next.every((schema) => schema === undefined)) {
			out.push([...path, key.replaceAll(".", "_")].join("."));
			continue;
		}
		walk(value, next, [...path, key], out);
	}
}

export function findUnknownKeys(
	raw: unknown,
	repoSchema: AnySchema,
	operatorSchema: AnySchema,
): string[] {
	const out: string[] = [];
	walk(raw, [repoSchema, operatorSchema], [], out);
	return out.sort().slice(0, MAX_REPORTED);
}
