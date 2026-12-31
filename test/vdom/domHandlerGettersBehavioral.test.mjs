import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleHandlerGetters() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/handlerGetters.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/modules\/Proxy$/ }, () => ({
						path: 'stub-proxy',
						namespace: 'stub-proxy',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-proxy' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/Client$/ }, () => ({
						path: 'stub-client',
						namespace: 'stub-client',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-client' }, () => ({
						contents: `
							export function nativeGetAttribute(name) {
								return this._attrs?.[name] ?? null;
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/cloneNode$/ }, () => ({
						path: 'stub-clonenode',
						namespace: 'stub-clonenode',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-clonenode' }, () => ({
						contents: `
							export function nativeNodeType() {
								return this._nodeType;
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeRealm() {
	const g = {
		Element: { prototype: {} },
		HTMLElement: { prototype: {} },
		SVGElement: { prototype: {} },
		HTMLMediaElement: { prototype: {} },
		HTMLBodyElement: { prototype: {} },
		document: { body: null },
	};
	return g;
}

function makeClient(g, { withProxy = true, codeRuns = () => false } = {}) {
	const proxyModule = withProxy
		? {
				wrapFunction(target, handler) {
					return function () {
						return handler(target, this);
					};
				},
			}
		: null;
	return {
		global: g,
		handlerRead: false,
		getModule() {
			return proxyModule;
		},
		codeRuns,
	};
}

test('hookHandlerName returns early when ProxyModule is unavailable', async () => {
	const { hookHandlerName } = await bundleHandlerGetters();
	const g = makeRealm();
	const origGet = () => () => {};
	Object.defineProperty(g.HTMLElement.prototype, 'onclick', {
		configurable: true,
		get: origGet,
	});

	hookHandlerName(makeClient(g, { withProxy: false }), 'onclick');
	assert.equal(
		Object.getOwnPropertyDescriptor(g.HTMLElement.prototype, 'onclick').get,
		origGet,
	);
});

test('hookHandlerName judges marked attribute handlers and resets handlerRead in finally', async () => {
	const { hookHandlerName } = await bundleHandlerGetters();
	const g = makeRealm();
	const fn = () => 'ran';
	let nativeVal = fn;

	Object.defineProperty(g.HTMLElement.prototype, 'onclick', {
		configurable: true,
		get() {
			return nativeVal;
		},
	});

	const calls = [];
	let refuse = false;
	const client = makeClient(g, {
		codeRuns(target, key) {
			calls.push({ target, key, during: client.handlerRead });
			if (key === 'boom') throw new Error('policy error');
			return refuse;
		},
	});
	hookHandlerName(client, 'onclick');

	const el = Object.create(g.HTMLElement.prototype);
	el._nodeType = 1;
	el._attrs = { onclick: '/*k1*/run()' };

	// Allowed -> returns native handler
	assert.equal(el.onclick, fn);
	assert.equal(client.handlerRead, false);
	assert.deepEqual(calls, [{ target: el, key: 'k1', during: true }]);

	// Refused -> returns null
	refuse = true;
	assert.equal(el.onclick, null);
	assert.equal(client.handlerRead, false);

	// Unmarked attribute -> returns native handler without calling codeRuns
	el._attrs = { onclick: 'run()' };
	assert.equal(el.onclick, fn);
	assert.equal(calls.length, 2);

	// Native null short-circuits
	nativeVal = null;
	el._attrs = { onclick: '/*k2*/run()' };
	assert.equal(el.onclick, null);
	assert.equal(calls.length, 2);

	// Exception still resets handlerRead
	nativeVal = fn;
	el._attrs = { onclick: '/*boom*/run()' };
	assert.throws(() => el.onclick, /policy error/);
	assert.equal(client.handlerRead, false);
});

test('hookHandlerName gates window handlers on isBodyWindow or own body descriptor', async () => {
	const { hookHandlerName } = await bundleHandlerGetters();
	const g = makeRealm();
	const bodyFn = () => 'body';
	const winClickGet = () => bodyFn;
	const winLoadGet = () => bodyFn;
	const winCustomGet = () => bodyFn;
	const bodyCustomGet = () => bodyFn;

	Object.defineProperty(g, 'onclick', {
		configurable: true,
		get: winClickGet,
	});
	Object.defineProperty(g, 'onload', {
		configurable: true,
		get: winLoadGet,
	});
	Object.defineProperty(g, 'oncustom', {
		configurable: true,
		get: winCustomGet,
	});
	Object.defineProperty(g.HTMLBodyElement.prototype, 'oncustom', {
		configurable: true,
		get: bodyCustomGet,
	});

	g.document.body = {
		_nodeType: 1,
		_attrs: {
			onload: '/*wl*/init()',
			oncustom: '/*wc*/custom()',
		},
	};

	const seen = [];
	const client = makeClient(g, {
		codeRuns(target, key) {
			seen.push({ isWindow: target === g, key });
			return key === 'wl';
		},
	});

	hookHandlerName(client, 'onclick');
	hookHandlerName(client, 'onload');
	hookHandlerName(client, 'oncustom');

	// onclick on global stays unhooked (not in isBodyWindow and not on body prototype)
	assert.equal(Object.getOwnPropertyDescriptor(g, 'onclick').get, winClickGet);

	// onload on global is hooked, reads body attribute, passes window to codeRuns, refuses
	assert.equal(g.onload, null);
	// oncustom on global is hooked because body prototype has own oncustom descriptor
	assert.equal(g.oncustom, bodyFn);
	// body prototype oncustom also passes window to codeRuns
	const bodyInstance = Object.create(g.HTMLBodyElement.prototype);
	bodyInstance._nodeType = 1;
	bodyInstance._attrs = { oncustom: '/*bc*/custom()' };
	assert.equal(bodyInstance.oncustom, bodyFn);

	assert.deepEqual(seen, [
		{ isWindow: true, key: 'wl' },
		{ isWindow: true, key: 'wc' },
		{ isWindow: true, key: 'bc' },
	]);
});

test('hookHandlerName skips non-configurable getters and ignores non-element receivers', async () => {
	const { hookHandlerName } = await bundleHandlerGetters();
	const g = makeRealm();
	const lockedGet = () => () => {};
	Object.defineProperty(g.HTMLElement.prototype, 'onabort', {
		configurable: false,
		get: lockedGet,
	});
	const fn = () => 'ok';
	Object.defineProperty(g.Element.prototype, 'onwheel', {
		configurable: true,
		get: () => fn,
	});

	let called = false;
	const client = makeClient(g, {
		codeRuns() {
			called = true;
			return true;
		},
	});
	hookHandlerName(client, 'onabort');
	hookHandlerName(client, 'onwheel');

	assert.equal(
		Object.getOwnPropertyDescriptor(g.HTMLElement.prototype, 'onabort').get,
		lockedGet,
	);

	const textNode = Object.create(g.Element.prototype);
	textNode._nodeType = 3;
	textNode._attrs = { onwheel: '/*w1*/x()' };
	assert.equal(textNode.onwheel, fn);
	assert.equal(called, false);
});
