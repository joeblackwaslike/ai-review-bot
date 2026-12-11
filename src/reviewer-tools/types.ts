export type Ref = "base" | "head";

export interface Page<T> {
	total: number;
	offset: number;
	limit: number;
	returned: number;
	next_offset: number | null;
	items: T[];
	total_exact: boolean;
	notes: string[];
}

export type ToolErrorCode =
	| "not_found"
	| "directory"
	| "submodule"
	| "binary"
	| "lfs_pointer"
	| "too_large"
	| "bad_path"
	| "excluded"
	| "bad_args"
	| "ambiguous"
	| "calls_exhausted"
	| "timeout"
	| "tool_failed"
	| "warming_up";

export interface ToolError {
	error: ToolErrorCode;
	message: string;
	detail?: string;
}

export type BlobResult =
	| { kind: "text"; text: string; bytes: number }
	| {
			kind: "directory" | "submodule" | "binary" | "lfs_pointer" | "missing";
	  }
	| { kind: "too_large"; bytes: number };

export interface BlobReader {
	read(ref: Ref, path: string, signal?: AbortSignal): Promise<BlobResult>;
}

export interface Workspace {
	headRoot: string;
	baseRoot(): Promise<string | "warming_up">;
	renamedFrom(path: string): string | undefined;
	excluded(path: string): boolean;
	skippedPaths: string[];
	trusted: boolean;
	degraded?: string[];
}

export interface Declaration {
	name: string;
	path: string;
	line: number;
	end: number | null;
	kind: string;
}

export interface Site {
	path: string;
	line: number;
	context: string;
}

export interface SymbolBackend {
	available(): "ready" | "unavailable" | "starting";
	symbols(path: string): Promise<Declaration[]>;
	find(
		name: string,
		opts: { path?: string | undefined },
	): Promise<Declaration[]>;
	references(decl: Declaration): Promise<Site[]>;
}
