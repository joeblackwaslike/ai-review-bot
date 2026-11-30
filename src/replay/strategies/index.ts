import { registerStrategy, strategyNames } from "../strategy.js";
import { strategyA } from "./a.js";
import { strategyAdm } from "./a-dm.js";
import { strategyA0 } from "./a0.js";
import { strategyF0 } from "./f0.js";
import { strategyF1 } from "./f1.js";
import { strategyToolLoop } from "./tool-loop.js";

export function registerBuiltinStrategies(): void {
	for (const s of [
		strategyA,
		strategyAdm,
		strategyA0,
		strategyF0,
		strategyF1,
		strategyToolLoop,
	])
		if (!strategyNames().includes(s.name)) registerStrategy(s);
}
