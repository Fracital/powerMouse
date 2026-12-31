import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWorlds(worldSourceCode = '') {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { makeWorld, pageSide } from './src/extensions/runtime/worlds.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		plugins: [
			{
				name: 'stub-world-source',
				setup(build) {
					build.onResolve({ filter: /^extensions-world:source$/ }, () => ({
						path: 'extensions-world:source',
						namespace: 'virtual',
					}));
					build.onLoad({ filter: /.*/, namespace: 'virtual' }, () => ({
						contents: `export default ${JSON.stringify(worldSourceCode)};`,
						loader: 'js',
					}));
				},
			},
		],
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

test('pageSide callback preserves name/length and forwards this/args; snapshot is idempotent', async () => {
	const { pageSide, useNatives } = await loadWorlds();
	useNatives({
		Reflect,
		getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
		defineProperty: Object.defineProperty,
		Error,
	});

	class Widget {}
	const fakeGlobal = {
		Object,
		Function,
		Promise,
		Reflect,
		Number: { prototype: {} },
		Error,
		Widget,
	};
	const side = pageSide(fakeGlobal, { localName: () => '' }, () => '');

	function sample(a, b) {
		return this.base + a + b;
	}
	const wrapped = side.natives.callback(sample);
	assert.equal(wrapped.name, 'sample');
	assert.equal(wrapped.length, 2);
	assert.equal(wrapped.call({ base: 10 }, 2, 3), 15);

	side.snapshot();
	const before = side.original(Widget.prototype);
	Widget.prototype.later = () => 1;
	side.snapshot();
	assert.equal(side.original(Widget.prototype), before);
	assert.equal('later' in side.original(Widget.prototype), false);
});

test('makeWorld invokes hidden wrapper, cleans up on null realm or missing factory, and logs only non-EvalError', async () => {
	const { makeWorld, useNatives } = await loadWorlds('');
	const events = [];
	const errors = [];
	let realmToReturn = null;

	useNatives({
		Reflect,
		console: {
			error: (...args) => errors.push(args),
		},
		document: { doc: true },
		documentElement: () => ({ el: true }),
		createElement: (tag) => ({ tag }),
		attachShadow: () => ({ shadow: true }),
		appendChild: (_child) => events.push('append'),
		removeChild: (_child) => events.push('remove'),
		contentWindow: () => realmToReturn,
	});

	let hiddenCalled = 0;
	const hidden = (fn) => {
		hiddenCalled++;
		return fn();
	};

	// Null contentWindow -> returns null and cleans up DOM.
	assert.equal(makeWorld({}, { url: 'https://example.test/' }, hidden), null);
	assert.equal(hiddenCalled, 1);
	assert.equal(events.includes('remove'), true);
	assert.equal(errors.length, 0);

	// Missing factory on realm -> returns null and cleans up.
	events.length = 0;
	realmToReturn = { eval: () => {} };
	assert.equal(makeWorld({}, { url: 'https://example.test/' }, null), null);
	assert.equal(events.includes('remove'), true);
	assert.equal(errors.length, 0);

	// Non-EvalError -> logged to console.error and returns null.
	events.length = 0;
	realmToReturn = {
		eval: () => {
			throw new TypeError('bad world');
		},
	};
	assert.equal(makeWorld({}, { url: 'https://example.test/' }, null), null);
	assert.equal(events.includes('remove'), true);
	assert.equal(errors.length, 1);
});
