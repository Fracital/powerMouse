import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadChromeEvent() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ChromeEvent } from './src/extensions/runtime/context.ts';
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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('ChromeEvent handles add/remove dedupe, changed hook, accept filter, error containment, and snapshot dispatch', async () => {
	const { ChromeEvent, useNatives } = await loadChromeEvent();
	useNatives({ TypeError, setTimeout });

	const errs = [];
	const ctx = { listenerError: (e) => errs.push(e) };
	let changes = 0;
	const ev = new ChromeEvent(ctx, 'runtime.onMessage', () => {
		changes++;
	});

	assert.deepEqual(ev.dispatch(['x']), []);
	assert.throws(
		() => ev.api.addListener('not-fn'),
		/runtime\.onMessage\.addListener needs a function/,
	);

	// Single listener fast path: accept filter false and thrown error containment.
	const boom = new Error('single-boom');
	const fn1 = (v) => {
		if (v === 'throw') throw boom;
		return `ok:${v}`;
	};
	ev.api.addListener(fn1, { tag: 'a' });
	ev.api.addListener(fn1, { tag: 'b' }); // duplicate ignored
	assert.equal(changes, 1);
	assert.equal(ev.api.hasListener(fn1), true);
	assert.equal(ev.api.hasListeners(), true);
	assert.deepEqual(
		ev.dispatch(['hi'], (opts) => opts?.[0]?.tag === 'nope'),
		[],
	);
	assert.deepEqual(ev.dispatch(['hi']), ['ok:hi']);
	assert.deepEqual(ev.dispatch(['throw']), []);
	assert.deepEqual(errs, [boom]);

	// Multi-listener snapshot: removing self during dispatch still runs second listener.
	const seen = [];
	const selfRemove = () => {
		seen.push('first');
		ev.api.removeListener(selfRemove);
		return 1;
	};
	const second = () => {
		seen.push('second');
		return 2;
	};
	ev.api.removeListener(fn1);
	ev.api.addListener(selfRemove);
	ev.api.addListener(second);
	assert.deepEqual(ev.dispatch([]), [1, 2]);
	assert.deepEqual(seen, ['first', 'second']);
	assert.equal(ev.api.hasListener(selfRemove), false);
});

test('ChromeEvent rules API generates ids, normalizes non-finite priorities, and supports callback shorthand', async () => {
	const { ChromeEvent, useNatives } = await loadChromeEvent();
	useNatives({ TypeError, setTimeout });
	const ev = new ChromeEvent({ listenerError: () => {} }, 'declarative.on');

	const added = await new Promise((resolve) =>
		ev.api.addRules(
			[
				{ priority: Number.NaN, action: 'a' },
				{ id: 'custom', priority: 5, action: 'b' },
			],
			resolve,
		),
	);
	assert.equal(added[0].id, '_1_');
	assert.equal(added[0].priority, 100);
	assert.equal(added[1].id, 'custom');
	assert.equal(added[1].priority, 5);

	const filtered = await new Promise((resolve) =>
		ev.api.getRules(['custom'], resolve),
	);
	assert.deepEqual(
		filtered.map((r) => r.id),
		['custom'],
	);

	// Function as first arg acts as callback for all rules.
	const all = await new Promise((resolve) => ev.api.getRules(resolve));
	assert.equal(all.length, 2);

	await new Promise((resolve) => ev.api.removeRules(['_1_'], resolve));
	assert.equal(
		(await new Promise((resolve) => ev.api.getRules(resolve))).length,
		1,
	);

	await new Promise((resolve) => ev.api.removeRules(resolve));
	assert.equal(
		(await new Promise((resolve) => ev.api.getRules(resolve))).length,
		0,
	);
});
