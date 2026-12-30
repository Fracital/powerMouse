import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { permissionMessages } from './src/extensions/permissionMessages.ts';
				export { messageOf, copy, urlFiltersMatch, ChromeEvent } from './src/extensions/runtime/context.ts';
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
	TypeError: globalThis.TypeError,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	callback: (fn) => fn,
	console: globalThis.console,
});

test('permissionMessages produces readable warnings for host and API permissions', () => {
	const msgs = mod.permissionMessages(
		{
			manifest_version: 3,
			permissions: ['tabs', 'storage'],
			host_permissions: ['<all_urls>'],
		},
		(host) => host,
	);
	assert.ok(Array.isArray(msgs));
	assert.ok(msgs.length > 0);
	assert.ok(msgs.every((m) => typeof m.message === 'string'));

	assert.deepEqual(
		mod.permissionMessages({ manifest_version: 3 }, (host) => host),
		[],
	);
});

test('runtime context messageOf, copy, and urlFiltersMatch handle edge cases', () => {
	assert.equal(mod.messageOf(new Error('boom')), 'boom');
	assert.equal(mod.messageOf('raw string'), 'raw string');
	assert.equal(mod.messageOf(42), '42');

	assert.deepEqual(mod.copy({ a: [1, 2] }), { a: [1, 2] });
	assert.equal(mod.copy(undefined), undefined);

	assert.equal(mod.urlFiltersMatch(undefined, 'https://example.com/a'), true);
	assert.equal(
		mod.urlFiltersMatch(
			[{ hostEquals: 'example.com', pathPrefix: '/app' }],
			'https://example.com/app/home',
		),
		true,
	);
	assert.equal(
		mod.urlFiltersMatch(
			[{ hostEquals: 'example.com', pathPrefix: '/app' }],
			'https://example.com/other',
		),
		false,
	);
	assert.equal(
		mod.urlFiltersMatch([{ hostEquals: 'example.com' }], 'not-a-url'),
		false,
	);
});

test('ChromeEvent api supports addListener, hasListener, removeListener, and addRules priority', async () => {
	const ev = new mod.ChromeEvent({}, 'runtime.onTest');
	const seen = [];
	const fn = (v) => seen.push(v);
	ev.api.addListener(fn);
	assert.equal(ev.api.hasListener(fn), true);
	ev.dispatch(['hello']);
	assert.deepEqual(seen, ['hello']);
	ev.api.removeListener(fn);
	assert.equal(ev.api.hasListener(fn), false);

	const added = await new Promise((resolve) => {
		ev.api.addRules(
			[{ id: 'r1', priority: Number.NaN, conditions: [], actions: [] }],
			resolve,
		);
	});
	assert.equal(added.length, 1);
	assert.equal(Number.isFinite(added[0].priority), true);
});
