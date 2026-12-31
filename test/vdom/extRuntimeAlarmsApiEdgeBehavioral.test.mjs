import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadAlarms() {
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

test('alarmsApi clamps delays, replaces timers, reschedules periodic alarms, and clears alarms', async () => {
	const { alarmsApi, useNatives } = await loadAlarms();
	let nextTimer = 1;
	const timers = new Map();
	const cleared = [];
	const dispatched = [];

	useNatives({
		Promise,
		JSON,
		Error,
		Reflect,
		setTimeout: (fn, delay) => {
			const id = nextTimer++;
			timers.set(id, { fn, delay });
			return id;
		},
		clearTimeout: (id) => {
			cleared.push(id);
			timers.delete(id);
		},
	});

	const ctx = {
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: () => ({
			api: {},
			dispatch: (args) => dispatched.push(args[0]),
		}),
	};

	const alarms = alarmsApi(ctx);

	// Unnamed alarm with NaN delayInMinutes and non-positive period clamps delay to 0 and drops period.
	assert.equal(
		await alarms.create({ delayInMinutes: NaN, periodInMinutes: -5 }),
		undefined,
	);
	const unnamed = await alarms.get();
	assert.equal(unnamed.name, '');
	assert.equal('periodInMinutes' in unnamed, false);
	assert.equal(timers.get(1).delay, 0);

	// Huge when clamps timeout delay to 0x7fffffff and clears prior timer of same name.
	await alarms.create('', { when: Date.now() + 9e15 });
	assert.deepEqual(cleared, [1]);
	assert.equal(timers.get(2).delay, 0x7fffffff);

	// Firing one-shot removes it.
	timers.get(2).fn();
	assert.equal(dispatched.length, 1);
	assert.equal(await alarms.get(''), undefined);

	// Periodic alarm reschedules itself on fire.
	await alarms.create('tick', { periodInMinutes: 2 });
	const firstTick = await alarms.get('tick');
	assert.equal(firstTick.periodInMinutes, 2);
	const beforeCount = timers.size;
	timers.get(3).fn();
	assert.equal(dispatched[1].name, 'tick');
	assert.equal(timers.size, beforeCount + 1);
	assert.equal(timers.get(4).delay, 120_000);

	assert.equal((await alarms.getAll()).length, 1);
	assert.equal(await alarms.clear('missing'), false);
	await alarms.clearAll();
	assert.equal((await alarms.getAll()).length, 0);
});
