import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadViewTransition() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ViewTransitionModule } from './src/inject/dom/modules/ViewTransition.ts';
				export { triggerDocumentOpen } from '../Client';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/modules\/Proxy$/ }, () => ({
						path: 'proxy-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/Client$/ }, () => ({
						path: 'client-stub',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /^\.\.\/deferred$/ }, () => ({
						path: 'deferred-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /^proxy-stub$/, namespace: 'stub' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
					build.onLoad({ filter: /^client-stub$/, namespace: 'stub' }, () => ({
						contents: `
							const openListeners = new Map();
							export function addDocumentOpenListener(global, fn) {
								if (!openListeners.has(global)) openListeners.set(global, []);
								openListeners.get(global).push(fn);
							}
							export function triggerDocumentOpen(global) {
								for (const fn of openListeners.get(global) ?? []) fn();
							}
							export default class DocumentClient {}
						`,
						loader: 'js',
					}));
					build.onLoad(
						{ filter: /^deferred-stub$/, namespace: 'stub' },
						() => ({
							contents: `
							export const deferred = (name) => (deps) => {
								globalThis.__vtDeferredBuilds = (globalThis.__vtDeferredBuilds ?? 0) + 1;
								globalThis.__vtLastDeps = deps;
								return (target, that, args) => ({ name, target, that, args });
							};
						`,
							loader: 'js',
						}),
					);
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeClient({
	hasStart = true,
	hasSkip = true,
	hasPageSwap = true,
	inFrame = true,
	throwTop = false,
} = {}) {
	const skipped = [];
	const swapListeners = [];
	const nativeStart = function startViewTransition(cb) {
		return { cb };
	};
	class FakeDocument {}
	Object.defineProperty(FakeDocument.prototype, 'defaultView', {
		get() {
			return global;
		},
	});
	Object.defineProperty(FakeDocument.prototype, 'documentElement', {
		get() {
			return { tag: 'html' };
		},
	});
	Object.defineProperty(FakeDocument.prototype, 'body', {
		get() {
			return { tag: 'body' };
		},
	});
	if (hasStart) {
		FakeDocument.prototype.startViewTransition = nativeStart;
	}
	class FakeViewTransition {}
	if (hasSkip) {
		FakeViewTransition.prototype.skipTransition = function () {
			skipped.push(this);
		};
	}
	class FakeCSSStyleDeclaration {}
	FakeCSSStyleDeclaration.prototype.getPropertyValue = () => 'auto';
	class FakePageSwapEvent {}
	Object.defineProperty(FakePageSwapEvent.prototype, 'viewTransition', {
		get() {
			if (this._synthetic) throw new TypeError('Illegal invocation');
			return this._transition ?? null;
		},
	});

	const global = {
		Document: FakeDocument,
		ViewTransition: hasSkip ? FakeViewTransition : undefined,
		CSSStyleDeclaration: FakeCSSStyleDeclaration,
		PageSwapEvent: hasPageSwap ? FakePageSwapEvent : undefined,
		Promise,
		getComputedStyle: () => ({}),
		addEventListener(type, fn, capture) {
			if (type === 'pageswap' && capture) swapListeners.push(fn);
		},
	};
	Object.defineProperty(global, 'top', {
		get() {
			if (throwTop) throw new Error('cross-origin');
			return inFrame ? {} : global;
		},
	});

	const proxyModule = {
		wrapFunction(target, handler) {
			return function (...args) {
				return handler(target, this, args);
			};
		},
	};
	const client = {
		global,
		getModule: () => proxyModule,
	};
	return { client, global, skipped, swapListeners, nativeStart };
}

test('ViewTransitionModule skips cleanly when APIs are missing and lazily instantiates deferred call once', async () => {
	const { ViewTransitionModule } = await loadViewTransition();
	globalThis.__vtDeferredBuilds = 0;

	const noStart = makeClient({ hasStart: false });
	new ViewTransitionModule(noStart.client).apply();
	assert.equal(
		noStart.global.Document.prototype.startViewTransition,
		undefined,
	);
	assert.equal(noStart.swapListeners.length, 0);

	const noSkip = makeClient({ hasSkip: false });
	new ViewTransitionModule(noSkip.client).apply();
	assert.equal(
		noSkip.global.Document.prototype.startViewTransition,
		noSkip.nativeStart,
	);
	assert.equal(noSkip.swapListeners.length, 0);

	// Top-level document wraps startViewTransition without installing pageswap listener.
	const top = makeClient({ inFrame: false });
	new ViewTransitionModule(top.client).apply();
	assert.equal(top.swapListeners.length, 0);
	assert.equal(globalThis.__vtDeferredBuilds, 0);

	const doc = new top.global.Document();
	const r1 = doc.startViewTransition(() => {});
	const r2 = doc.startViewTransition(() => {});
	assert.equal(globalThis.__vtDeferredBuilds, 1);
	assert.equal(r1.name, 'viewTransitionCall');
	assert.equal(r2.that, doc);
	assert.equal(globalThis.__vtLastDeps.inFrame(top.global), false);
});

test('ViewTransitionModule installs pageswap skipper in frames and handles synthetic events and document.open', async () => {
	const { ViewTransitionModule, triggerDocumentOpen } =
		await loadViewTransition();

	const frame = makeClient({ inFrame: true });
	new ViewTransitionModule(frame.client).apply();
	assert.equal(frame.swapListeners.length, 1);

	const tr = { id: 't1' };
	frame.swapListeners[0]({ _transition: tr });
	assert.deepEqual(frame.skipped, [tr]);

	// null transition and synthetic non-PageSwapEvent are safely ignored.
	frame.swapListeners[0]({ _transition: null });
	frame.swapListeners[0]({ _synthetic: true });
	assert.deepEqual(frame.skipped, [tr]);

	// document.open() re-registers the capturing pageswap listener.
	triggerDocumentOpen(frame.global);
	assert.equal(frame.swapListeners.length, 2);

	// Throwing top getter is treated as framed.
	const crossOriginTop = makeClient({ throwTop: true });
	new ViewTransitionModule(crossOriginTop.client).apply();
	assert.equal(crossOriginTop.swapListeners.length, 1);
	const doc = new crossOriginTop.global.Document();
	doc.startViewTransition(() => {});
	assert.equal(globalThis.__vtLastDeps.inFrame(crossOriginTop.global), true);
});
