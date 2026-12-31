import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { storageApi, declarativeContentApi } from './src/extensions/runtime/api.ts';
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
	defineProperty: Object.defineProperty,
	getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
	setPrototypeOf: Object.setPrototypeOf,
	structuredClone: globalThis.structuredClone.bind(globalThis),
	setTimeout: globalThis.setTimeout.bind(globalThis),
	clearTimeout: globalThis.clearTimeout.bind(globalThis),
	randomUUID: () => '00000000-0000-4000-8000-000000000001',
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeCtx() {
	const calls = [];
	const handlers = new Map();
	const events = new Map();
	const listenerErrors = [];
	return {
		calls,
		handlers,
		listenerErrors,
		ext: {
			id: 'a'.repeat(32),
			name: 'StorageDeclExt',
			manifest: { manifest_version: 3 },
		},
		method:
			(fn, { voidResult = false } = {}) =>
			async (...args) => {
				const value = await fn(...args);
				return voidResult ? undefined : value;
			},
		event: (name) => {
			if (!events.has(name)) {
				const listeners = [];
				events.set(name, {
					listeners,
					api: {
						addListener(fn) {
							listeners.push(fn);
						},
					},
					dispatch(args) {
						return listeners.map((fn) => fn(...args));
					},
				});
			}
			return events.get(name);
		},
		on(type, fn) {
			if (!handlers.has(type)) handlers.set(type, []);
			handlers.get(type).push(fn);
		},
		worker: async (area, name, ...args) => {
			calls.push({ kind: 'worker', area, name, args });
			if (name === 'get') return { k: 1 };
			if (name === 'getKeys') return ['k'];
			if (name === 'getBytesInUse') return 42;
			return 'ignored';
		},
		hub: async (name, ...args) => {
			calls.push({ kind: 'hub', name, args });
			if (
				args[0] === 'get' &&
				Array.isArray(args[1]) &&
				args[1][0] === 'fail'
			) {
				throw new Error('rules boom');
			}
			return [{ id: 'r1' }];
		},
		listenerError(err) {
			listenerErrors.push(err);
		},
	};
}

test('storageApi exposes quotas, forwards worker ops with voidResult, and dispatches cloned change events', async () => {
	const ctx = makeCtx();
	const storage = mod.storageApi(ctx);

	assert.equal(storage.local.QUOTA_BYTES, 10_485_760);
	assert.equal(storage.sync.MAX_ITEMS, 512);
	assert.equal(storage.AccessLevel.TRUSTED_CONTEXTS, 'TRUSTED_CONTEXTS');

	assert.deepEqual(await storage.local.get(), { k: 1 });
	assert.deepEqual(await storage.local.getKeys(), ['k']);
	assert.equal(await storage.local.getBytesInUse(), 42);
	assert.equal(await storage.local.set({ a: 2 }), undefined);
	assert.equal(await storage.local.remove('a'), undefined);
	assert.equal(await storage.local.clear(), undefined);
	assert.equal(
		await storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }),
		undefined,
	);

	assert.deepEqual(ctx.calls, [
		{ kind: 'worker', area: 'storage', name: 'get', args: ['local', null] },
		{ kind: 'worker', area: 'storage', name: 'getKeys', args: ['local'] },
		{
			kind: 'worker',
			area: 'storage',
			name: 'getBytesInUse',
			args: ['local', null],
		},
		{ kind: 'worker', area: 'storage', name: 'set', args: ['local', { a: 2 }] },
		{ kind: 'worker', area: 'storage', name: 'remove', args: ['local', 'a'] },
		{ kind: 'worker', area: 'storage', name: 'clear', args: ['local'] },
		{
			kind: 'worker',
			area: 'storage',
			name: 'setAccessLevel',
			args: ['session', { accessLevel: 'TRUSTED_CONTEXTS' }],
		},
	]);

	const seenGlobal = [];
	const seenSync = [];
	storage.onChanged.addListener((changes, area) =>
		seenGlobal.push({ changes, area }),
	);
	storage.sync.onChanged.addListener((changes) => seenSync.push(changes));

	const payload = { x: { newValue: [1, 2] } };
	for (const fn of ctx.handlers.get('storage'))
		fn({ area: 'sync', changes: payload });
	assert.deepEqual(seenGlobal, [{ changes: payload, area: 'sync' }]);
	assert.deepEqual(seenSync, [payload]);
	assert.notEqual(seenGlobal[0].changes, payload);
	assert.notEqual(seenSync[0], payload);
});

test('declarativeContentApi constructs rule objects, forwards add/remove/getRules, and reports hub errors', async () => {
	const ctx = makeCtx();
	const dc = mod.declarativeContentApi(ctx);

	const matcher = new dc.PageStateMatcher({
		pageUrl: { hostEquals: 'example.com' },
	});
	const show = new dc.ShowAction();
	assert.equal(matcher.instanceType, 'declarativeContent.PageStateMatcher');
	assert.equal(show.instanceType, 'declarativeContent.ShowAction');
	assert.equal(
		new dc.ShowPageAction().instanceType,
		'declarativeContent.ShowPageAction',
	);
	assert.equal(new dc.SetIcon().instanceType, 'declarativeContent.SetIcon');
	assert.equal(
		new dc.RequestContentScript().instanceType,
		'declarativeContent.RequestContentScript',
	);

	const added = await new Promise((resolve) => {
		dc.onPageChanged.addRules(
			[{ conditions: [matcher], actions: [show] }],
			resolve,
		);
	});
	assert.deepEqual(added, [{ id: 'r1' }]);

	await new Promise((resolve) => dc.onPageChanged.removeRules(resolve));
	await new Promise((resolve) => dc.onPageChanged.removeRules(['r1'], resolve));
	await new Promise((resolve) => dc.onPageChanged.getRules(resolve));
	await new Promise((resolve) => dc.onPageChanged.getRules(['r1'], resolve));

	dc.onPageChanged.getRules(['fail']);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(ctx.listenerErrors.length, 1);
	assert.equal(ctx.listenerErrors[0].message, 'rules boom');

	assert.equal(ctx.calls[1].args[0], 'remove');
	assert.equal(ctx.calls[1].args[1], null);
	assert.deepEqual(ctx.calls[2].args, ['remove', ['r1']]);
	assert.deepEqual(ctx.calls[3].args, ['get', null]);
	assert.deepEqual(ctx.calls[4].args, ['get', ['r1']]);
});
