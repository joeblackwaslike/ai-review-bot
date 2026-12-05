import { createFakeKv } from "../feedback/kv.fake.js";
import { createKvRunStore, type RunStore } from "./run-store.js";

export function createMemoryRunStore(): RunStore {
	return createKvRunStore(createFakeKv());
}
