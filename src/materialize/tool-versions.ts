export interface ToolVersions {
	readonly baseDigest: string;
	readonly debianSnapshot: string;
	readonly git: { readonly version: string; readonly sha256: string };
	readonly ripgrep: string;
	readonly coreutils: string;
	readonly procps: string;
	readonly utilLinux: string;
	readonly uv: string;
	readonly uvSha256: string;
	readonly node: string;
	readonly nodeSha256: string;
	readonly pnpm: string;
	readonly python: {
		readonly "3.11": string;
		readonly "3.12": string;
		readonly "3.13": string;
	};
	readonly serena: string;
	readonly pyright: string;
	readonly typescript: string;
	readonly typescriptLanguageServer: string;
}

/** Pinned versions of the tools the runner image provides (spec section 4). */
export const TOOL_VERSIONS: ToolVersions = {
	baseDigest:
		"sha256:f15486ca8bf38bda35713e6e166384d121a23f0215947793e49d595ccc04362b",
	debianSnapshot: "20261130T210532Z",
	git: {
		version: "2.56.1",
		sha256: "f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f",
	},
	ripgrep: "14.1.1-1+b4",
	coreutils: "9.7-3",
	procps: "2:4.0.4-9",
	utilLinux: "2.41.5-0+deb13u1",
	uv: "0.13.12",
	uvSha256: "0bc2e0afabc7791518b20545e54bc5dec8c401b4063ce4b5060133a73210f8ee",
	node: "26.14.0",
	nodeSha256:
		"9d71dc178e15eb59247e7acfc863b1ad501d0c8feffbec81ff775d43cfb0e8f1",
	pnpm: "12.25.1",
	python: { "3.11": "3.11.18", "3.12": "3.12.16", "3.13": "3.13.18" },
	serena: "2.1.0",
	pyright: "1.1.403",
	typescript: "5.9.3",
	typescriptLanguageServer: "5.1.3",
};
