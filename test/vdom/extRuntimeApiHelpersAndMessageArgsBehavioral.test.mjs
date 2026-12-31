import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadApi() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { runtimeApi, buildChrome } from './src/extensions/runtime/api.ts';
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

test('runtimeApi platformInfo parses OS and arch; stubNamespace supports nested events, settings, and callbacks', async () => {
	const { runtimeApi, buildChrome, useNatives } = await loadApi();
	const scheduled = [];
	const nativesState = {
		Promise,
		JSON,
		Error,
		TypeError,
		Reflect,
		defineProperty: Object.defineProperty,
		ownKeys: Reflect.ownKeys,
		userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
		setTimeout: (fn) => {
			scheduled.push(fn);
			return scheduled.length;
		},
		clearTimeout,
	};
	useNatives(nativesState);

	const extId = 'a'.repeat(32);
	const makeCtx = (permissions = []) => ({
		id: 'ctx-1',
		kind: 'background',
		ext: {
			id: extId,
			name: 'Ext',
			manifest: { manifest_version: 3 },
			permissions,
		},
		events: new Map(),
		peers: new Map(),
		sync: (fn) => fn,
		method(run, opts = {}) {
			return (...args) =>
				Promise.resolve()
					.then(() => run(...args))
					.then((v) => (opts.voidResult ? undefined : v));
		},
		event: (name) => ({ api: { name }, dispatch: () => {} }),
		on: () => {},
		hub: async () => undefined,
		worker: async () => undefined,
		presence: () => ({
			ctx: 'bg',
			kind: 'background',
			tabId: -1,
			frameId: -1,
			url: `https://${extId}.invalid/sw.js`,
		}),
	});

	const rt = runtimeApi(makeCtx());
	assert.deepEqual(await rt.getPlatformInfo(), {
		os: 'win',
		arch: 'x86-64',
		nacl_arch: 'x86-64',
	});

	useNatives({
		...nativesState,
		userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)',
	});
	assert.equal((await rt.getPlatformInfo()).os, 'mac');

	useNatives({
		...nativesState,
		userAgent: 'Mozilla/5.0 (X11; CrOS aarch64 15604)',
	});
	assert.deepEqual(await rt.getPlatformInfo(), {
		os: 'cros',
		arch: 'arm64',
		nacl_arch: 'arm64',
	});

	useNatives({
		...nativesState,
		userAgent: 'Mozilla/5.0 (Linux; Android 14; armv8l)',
	});
	assert.deepEqual(await rt.getPlatformInfo(), {
		os: 'android',
		arch: 'arm64',
		nacl_arch: 'arm64',
	});

	useNatives({
		...nativesState,
		userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
	});
	assert.equal((await rt.getPlatformInfo()).os, 'linux');

	// stubNamespace for an unimplemented permission.
	const chrome = buildChrome(makeCtx(['bookmarks']));
	assert.equal(chrome.bookmarks.then, undefined);
	assert.equal(chrome.bookmarks[Symbol.iterator], undefined);
	assert.equal(chrome.bookmarks.onCreated.name, 'bookmarks.onCreated');
	assert.deepEqual(await chrome.bookmarks.getAll(), []);
	assert.equal(await chrome.bookmarks.getTree(), undefined);

	// Callback mode schedules callback asynchronously via setTimeout.
	let cbValue;
	const ret = chrome.bookmarks.getAll((val) => {
		cbValue = val;
	});
	assert.equal(ret, undefined);
	assert.equal(scheduled.length, 1);
	scheduled.shift()();
	assert.deepEqual(cbValue, []);
});
