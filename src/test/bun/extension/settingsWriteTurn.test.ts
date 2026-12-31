/** The servers-setting write turn: the ordering a second writer's derivation observes. */

import { expect, test } from "bun:test";
import type { ServersSettingStore } from "../../../extension/settingsWriteTurn";
import { settingValueOf, writeServersSettingFrom } from "../../../extension/settingsWriteTurn";

function memoryStore(initial: unknown): { store: ServersSettingStore; writes: unknown[] } {
	const writes: unknown[] = [];
	let value = initial;
	return {
		writes,
		store: {
			readServersSetting: () => value,
			writeServersSetting: async (write) => {
				value = settingValueOf(write);
				writes.push(value);
			},
		},
	};
}

test("a second writer's derivation runs after the first's write landed and sees it", async () => {
	const { store, writes } = memoryStore([]);
	let releaseFirst: () => void = () => undefined;
	const held = new Promise<void>((resolve) => {
		releaseFirst = resolve;
	});
	const slow: ServersSettingStore = {
		...store,
		writeServersSetting: async (write) => {
			await held;
			await store.writeServersSetting(write);
		},
	};
	const first = writeServersSettingFrom(slow, (fresh) => [...fresh, "first"]);
	const second = writeServersSettingFrom(store, (fresh) => [...fresh, "second"]);
	releaseFirst();
	await Promise.all([first, second]);
	expect(writes).toEqual([["first"], ["first", "second"]]);
});
