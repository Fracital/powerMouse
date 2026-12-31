import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { ChromeEvent } from './src/extensions/runtime/context.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
mod.useNatives({
	JSON: globalThis.JSON,
	Reflect: globalThis.Reflect,
	Error: globalThis.Error,
	TypeError: globalThis.TypeError,
	Promise: globalThis.Promise,
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	console: globalThis.console,
});

test('ChromeEvent handles dedupe, changed callback, non-function guard, snapshot dispatch, accept filter, and listener errors', () => {
	const errors = [];
	let changed = 0;
	const ev = new mod.ChromeEvent(
		{ listenerError: (err) => errors.push(err) },
		'runtime.onEdge',
		() => {
			changed++;
		},
	);

	assert.throws(() => ev.api.addListener('not-a-fn'), /needs a function/);
	assert.equal(ev.api.hasListeners(), false);

	const soloErr = () => {
		throw new Error('solo boom');
	};
	ev.api.addListener(soloErr);
	ev.api.addListener(soloErr);
	assert.equal(changed, 1);
	assert.equal(ev.api.hasListeners(), true);
	assert.deepEqual(ev.dispatch(['x']), []);
	assert.equal(errors.length, 1);
	assert.equal(errors[0].message, 'solo boom');

	// remove listener then test multi-listener snapshot and accept predicate
	ev.api.removeListener(soloErr);
	assert.equal(changed, 2);
	ev.api.removeListener(soloErr);
	assert.equal(changed, 2);

	const log = [];
	const selfRemover = (v) => {
		log.push(['a', v]);
		ev.api.removeListener(selfRemover);
	};
	const second = (v) => {
		log.push(['b', v]);
		return 'ok-b';
	};
	const throwing = () => {
		throw new Error('multi boom');
	};
	ev.api.addListener(selfRemover, { tag: 'keep' });
	ev.api.addListener(throwing, { tag: 'keep' });
	ev.api.addListener(second, { tag: 'skip' });

	const results = ev.dispatch(['v1'], (opts) => opts?.[0]?.tag === 'keep');
	assert.deepEqual(log, [['a', 'v1']]);
	assert.deepEqual(results, [undefined]);
	assert.equal(errors.length, 2);
	assert.equal(errors[1].message, 'multi boom');
	assert.equal(ev.api.hasListener(selfRemover), false);
});

test('ChromeEvent addRules/getRules/removeRules assign auto-ids and support overloaded callbacks', async () => {
	const ev = new mod.ChromeEvent({ listenerError() {} }, 'declarative.onEdge');

	const added = await new Promise((resolve) => {
		ev.api.addRules(
			[
				{ priority: 5, conditions: [] },
				{ id: 'custom', priority: Number.POSITIVE_INFINITY, conditions: [] },
			],
			resolve,
		);
	});
	assert.deepEqual(
		added.map((r) => [r.id, r.priority]),
		[
			['_1_', 5],
			['custom', 100],
		],
	);

	const all = await new Promise((resolve) => ev.api.getRules(resolve));
	assert.equal(all.length, 2);

	const filtered = await new Promise((resolve) =>
		ev.api.getRules(['custom'], resolve),
	);
	assert.deepEqual(
		filtered.map((r) => r.id),
		['custom'],
	);

	await new Promise((resolve) => ev.api.removeRules(['_1_'], resolve));
	const afterOne = await new Promise((resolve) => ev.api.getRules(resolve));
	assert.deepEqual(
		afterOne.map((r) => r.id),
		['custom'],
	);

	await new Promise((resolve) => ev.api.removeRules(resolve));
	const afterAll = await new Promise((resolve) => ev.api.getRules(resolve));
	assert.deepEqual(afterAll, []);
});
