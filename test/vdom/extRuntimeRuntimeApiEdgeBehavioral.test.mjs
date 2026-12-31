import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { useNatives } from './src/extensions/runtime/natives.ts';
				export { runtimeApi } from './src/extensions/runtime/api.ts';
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
	userAgent:
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0.0.0',
	randomUUID: () => '00000000-0000-4000-8000-000000000001',
	callback: (fn) => fn,
	console: globalThis.console,
});

function makeCtx({ kind = 'page', id = 'a'.repeat(32) } = {}) {
	const calls = [];
	const events = new Map();
	const peers = new Map();
	const ctx = {
		calls,
		kind,
		invalidated: false,
		lastError: undefined,
		lastErrorChecked: false,
		peers,
		ext: {
			id,
			name: 'RuntimeExt',
			manifest: { name: 'RuntimeExt', version: '1.0', manifest_version: 3 },
		},
		presence: () => ({
			ctx: 'self',
			kind,
			tabId: -1,
			frameId: -1,
			url: `https://${id}.invalid/popup.html`,
			m: false,
			c: false,
		}),
		sync: (fn) => fn,
		method:
			(fn, { voidResult = false } = {}) =>
			async (...args) => {
				const value = await fn(...args);
				return voidResult ? undefined : value;
			},
		event: (name) => {
			if (!events.has(name)) events.set(name, { api: { name }, dispatch() {} });
			return events.get(name);
		},
		hub: async (name, ...args) => {
			calls.push({ name, args });
			return undefined;
		},
	};
	return ctx;
}

test('runtimeApi non-content exposes getContexts, platform/update helpers, cloned manifest, and cross-extension guard', async () => {
	const extId = 'a'.repeat(32);
	const otherId = 'b'.repeat(32);
	const ctx = makeCtx({ kind: 'popup', id: extId });
	ctx.peers.set('bg', {
		ctx: 'bg',
		kind: 'background',
		tabId: -1,
		frameId: -1,
		url: `https://${extId}.invalid/sw.html`,
	});
	ctx.peers.set('tab', {
		ctx: 'tab',
		kind: 'tab',
		tabId: 12,
		frameId: 0,
		url: `https://${extId}.invalid/options.html`,
	});
	ctx.peers.set('cs', {
		ctx: 'cs',
		kind: 'content',
		tabId: 12,
		frameId: 0,
		url: 'https://example.com/',
	});

	const rt = mod.runtimeApi(ctx);
	assert.equal(
		rt.getURL('popup.html'),
		`chrome-extension://${extId}/popup.html`,
	);
	const m = rt.getManifest();
	assert.deepEqual(m, ctx.ext.manifest);
	assert.notEqual(m, ctx.ext.manifest);

	assert.equal(rt.OnInstalledReason.INSTALL, 'install');
	assert.equal(rt.onInstalled.name, 'runtime.onInstalled');
	assert.equal(await rt.getBackgroundPage(), null);
	assert.deepEqual(await rt.requestUpdateCheck(), { status: 'no_update' });
	assert.equal(await rt.setUninstallURL('https://example.com/bye'), undefined);
	assert.equal(await rt.restartAfterDelay(10), undefined);
	assert.equal(await rt.openOptionsPage(), undefined);
	rt.reload();
	assert.deepEqual(ctx.calls, [
		{ name: 'openOptions', args: [] },
		{ name: 'reload', args: [] },
	]);

	const info = await rt.getPlatformInfo();
	assert.equal(info.os, 'linux');

	const allContexts = await rt.getContexts();
	assert.deepEqual(
		allContexts.map((c) => [c.contextId, c.contextType, c.windowId]),
		[
			['self', 'POPUP', -1],
			['bg', 'BACKGROUND', -1],
			['tab', 'TAB', 1],
		],
	);
	const onlyTabs = await rt.getContexts({ contextTypes: ['TAB'] });
	assert.deepEqual(
		onlyTabs.map((c) => c.contextId),
		['tab'],
	);

	await assert.rejects(
		() => rt.sendMessage(otherId, { hi: true }),
		/Messaging another extension is not supported by STomp\./,
	);
});

test('runtimeApi marks lastErrorChecked on read and hides content id when invalidated', () => {
	const extId = 'a'.repeat(32);
	const ctx = makeCtx({ kind: 'content', id: extId });
	const rt = mod.runtimeApi(ctx);

	assert.equal('getContexts' in rt, false);
	assert.equal('onInstalled' in rt, false);
	assert.equal(rt.id, extId);
	ctx.invalidated = true;
	assert.equal(rt.id, undefined);

	ctx.lastError = { message: 'boom' };
	assert.equal(ctx.lastErrorChecked, false);
	assert.deepEqual(rt.lastError, { message: 'boom' });
	assert.equal(ctx.lastErrorChecked, true);
});
