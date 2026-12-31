import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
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
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();
mod.useNatives({ TypeError, setTimeout });

test('ChromeEvent addRules, getRules, and removeRules assign defaults, filter by id, and clear', async () => {
	const ev = new mod.ChromeEvent({}, 'declarativeContent.onPageChanged');

	const added = await new Promise((resolve) => {
		ev.api.addRules(
			[{ id: 'r1', priority: 250 }, { priority: Number.NaN }],
			resolve,
		);
	});
	assert.equal(added.length, 2);
	assert.equal(added[0].id, 'r1');
	assert.equal(added[0].priority, 250);
	assert.equal(added[1].id, '_1_');
	assert.equal(added[1].priority, 100);

	const filtered = await new Promise((resolve) => {
		ev.api.getRules(['r1'], resolve);
	});
	assert.deepEqual(
		filtered.map((r) => r.id),
		['r1'],
	);

	await new Promise((resolve) => ev.api.removeRules(['r1'], resolve));
	const afterOne = await new Promise((resolve) => ev.api.getRules(resolve));
	assert.deepEqual(
		afterOne.map((r) => r.id),
		['_1_'],
	);

	await new Promise((resolve) => ev.api.removeRules(resolve));
	const afterAll = await new Promise((resolve) => ev.api.getRules(resolve));
	assert.deepEqual(afterAll, []);
});

test('ChromeEvent addListener validates functions and tracks changed callback', () => {
	let changes = 0;
	const ev = new mod.ChromeEvent({}, 'runtime.onMessage', () => {
		changes++;
	});
	assert.throws(() => ev.api.addListener('nope'), /needs a function/);

	const fn = () => {};
	ev.api.addListener(fn);
	ev.api.addListener(fn);
	assert.equal(changes, 1);
	assert.equal(ev.api.hasListener(fn), true);
	assert.equal(ev.api.hasListeners(), true);

	ev.api.removeListener(fn);
	assert.equal(changes, 2);
	assert.equal(ev.api.hasListeners(), false);
});
