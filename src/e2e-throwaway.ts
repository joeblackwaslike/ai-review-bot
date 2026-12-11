import { newRunId } from "./sandbox/run-id.js";

export function labelRuns(count: number): string[] {
	const labels: string[] = [];
	for (let i = 0; i <= count; i++) {
		labels.push(`run-${i}-${newRunId().slice(0, 8)}`);
	}
	return labels;
}

export function firstLabel(labels: string[]): string {
	return labels[0].toUpperCase();
}
// second commit
