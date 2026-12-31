import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadAlarmsApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { alarmsApi } from './src/extensions/runtime/api.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('alarmsApi sanitizes non-finite inputs, replaces existing alarms, fires onAlarm, and clears', async () => {
	const { alarmsApi, useNatives } = await loadAlarmsApi();
	useNatives({ Promise, JSON, setTimeout, clearTimeout });
	const fired = [];
	const ctx = {
		method: (fn) => fn,
		event: (name) => ({
			api: { name },
			dispatch: (args) => fired.push([name, ...args]),
		}),
	};
	const alarms = alarmsApi(ctx);

	// Non-finite periodInMinutes is dropped; default name is ''.
	alarms.create({ when: Date.now() + 60_000, periodInMinutes: NaN });
	assert.equal(alarms.get('').periodInMinutes, undefined);
	assert.equal(alarms.getAll().length, 1);

	// Replacing an existing alarm clears the old one.
	alarms.create('tick', { delayInMinutes: 10, periodInMinutes: 5 });
	assert.equal(alarms.get('tick').periodInMinutes, 5);
	alarms.create('tick', { when: Date.now() + 1 });
	assert.equal(alarms.get('tick').periodInMinutes, undefined);

	await new Promise((r) => setTimeout(r, 20));
	assert.equal(fired.length, 1);
	assert.equal(fired[0][0], 'alarms.onAlarm');
	assert.equal(fired[0][1].name, 'tick');
	// One-shot alarm is removed after firing.
	assert.equal(alarms.get('tick'), undefined);

	assert.equal(alarms.clear('missing'), false);
	assert.equal(alarms.clear(''), true);
	alarms.create('a', { delayInMinutes: 10 });
	alarms.create('b', { delayInMinutes: 10 });
	alarms.clearAll();
	assert.equal(alarms.getAll().length, 0);
});
