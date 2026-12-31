import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleCombined() {
	const entry = `
		export {
			publishCore,
			outOfReach,
			isApartAgent,
			ApartAgent,
			APART_ROUTE,
		} from './src/controller/apart.ts';
		export { coreModuleKey } from './src/version.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

test('publishCore defines immutable non-enumerable core module property once', async () => {
	const mod = await bundleCombined();
	const clientName = '$stomp$test_apart_' + Math.random().toString(36).slice(2);
	const key = mod.coreModuleKey(clientName);

	// No-op when client name is undefined.
	mod.publishCore(undefined, {});
	assert.equal(Reflect.getOwnPropertyDescriptor(globalThis, key), undefined);

	const fakeModule = { kind: 'wasm-module' };
	mod.publishCore(clientName, fakeModule);
	const desc = Reflect.getOwnPropertyDescriptor(globalThis, key);
	assert.ok(desc);
	assert.equal(desc.value, fakeModule);
	assert.equal(desc.enumerable, false);
	assert.equal(desc.configurable, false);
	assert.equal(desc.writable, false);

	// Calling again does not replace or throw.
	mod.publishCore(clientName, { kind: 'other' });
	assert.equal(globalThis[key], fakeModule);
});

test('outOfReach and isApartAgent classify frame reachability and agent route', async () => {
	const mod = await bundleCombined();
	const origWindow = globalThis.window;
	const origLocation = globalThis.location;

	try {
		assert.equal(mod.outOfReach(null), false);
		assert.equal(mod.outOfReach(undefined), false);
		assert.equal(mod.outOfReach({ document: {} }), false);

		const crossOrigin = {};
		Object.defineProperty(crossOrigin, 'document', {
			get() {
				throw new Error('SecurityError');
			},
		});
		assert.equal(mod.outOfReach(crossOrigin), true);

		// Top window is never an apart agent.
		const topWin = {};
		topWin.parent = topWin;
		globalThis.window = topWin;
		globalThis.location = { pathname: `/stomp/k1/${mod.APART_ROUTE}/tok_123` };
		assert.equal(mod.isApartAgent(), false);

		// Child frame on matching route is an apart agent.
		globalThis.window = { parent: topWin };
		assert.equal(mod.isApartAgent(), true);

		// Child frame on non-matching route is not.
		globalThis.location = { pathname: '/stomp/k1/other' };
		assert.equal(mod.isApartAgent(), false);
	} finally {
		if (origWindow === undefined) delete globalThis.window;
		else globalThis.window = origWindow;
		if (origLocation === undefined) delete globalThis.location;
		else globalThis.location = origLocation;
	}
});

test('ApartAgent.start fails cleanly when mount is missing or postMessage throws', async () => {
	const mod = await bundleCombined();
	const origDocument = globalThis.document;
	const origLocation = globalThis.location;

	globalThis.location = { origin: 'https://proxy.test' };

	try {
		// No body / documentElement -> resolves null and removes frame.
		let removed = false;
		globalThis.document = {
			createElement: () => ({
				style: {},
				hidden: false,
				tabIndex: 0,
				src: '',
				setAttribute() {},
				addEventListener() {},
				removeEventListener() {},
				remove() {
					removed = true;
				},
			}),
			body: null,
			documentElement: null,
		};
		const res1 = await mod.ApartAgent.start(
			new URL('https://proxy.test/stomp/k1/apart/abc'),
			{ client: '$c', up: 1 },
		);
		assert.equal(res1, null);
		assert.equal(removed, true);

		// postMessage throws on load -> resolves null and cleans up.
		let removed2 = false;
		globalThis.document = {
			createElement: () => {
				const listeners = new Map();
				return {
					style: {},
					hidden: false,
					tabIndex: 0,
					src: '',
					contentWindow: {
						postMessage() {
							throw new Error('detached');
						},
					},
					setAttribute() {},
					addEventListener(type, cb) {
						listeners.set(type, cb);
					},
					removeEventListener(type) {
						listeners.delete(type);
					},
					remove() {
						removed2 = true;
					},
					_fireLoad() {
						listeners.get('load')?.();
					},
				};
			},
			body: {
				append(el) {
					queueMicrotask(() => el._fireLoad());
				},
			},
		};
		const res2 = await mod.ApartAgent.start(
			new URL('https://proxy.test/stomp/k1/apart/def'),
			{ client: '$c', up: 1 },
		);
		assert.equal(res2, null);
		assert.equal(removed2, true);
	} finally {
		if (origDocument === undefined) delete globalThis.document;
		else globalThis.document = origDocument;
		if (origLocation === undefined) delete globalThis.location;
		else globalThis.location = origLocation;
	}
});
