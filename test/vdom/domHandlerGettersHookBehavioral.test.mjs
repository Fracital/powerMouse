import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadHandlerGetters() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { hookHandlerName } from './src/inject/dom/handlerGetters.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
		plugins: [
			{
				name: 'stub-hg-deps',
				setup(build) {
					const stubs = new Map([
						['../modules/Proxy', `export default class ProxyModule {}`],
						[
							'./Client',
							`export const nativeGetAttribute = function (name) { return this._attrs?.get(name) ?? null; };`,
						],
						[
							'./cloneNode',
							`export const nativeNodeType = function () { return this.nodeType ?? 0; };`,
						],
					]);
					build.onResolve({ filter: /.*/ }, (args) =>
						stubs.has(args.path)
							? { path: `stub:${args.path}`, namespace: 'stub' }
							: null,
					);
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs.get(args.path.slice('stub:'.length)),
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('hookHandlerName checks marked inline handler attributes against codeRuns on elements and body/window', async () => {
	const { hookHandlerName } = await loadHandlerGetters();

	class FakeElement {
		constructor(attrs = new Map(), fn = null) {
			this.nodeType = 1;
			this._attrs = attrs;
			this._onclick = fn;
			this._onload = fn;
		}
		get onclick() {
			return this._onclick;
		}
	}
	class FakeHTMLElement extends FakeElement {}
	class FakeSVGElement extends FakeElement {}
	class FakeMediaElement extends FakeElement {}
	class FakeBodyElement extends FakeHTMLElement {
		get onload() {
			return this._onload;
		}
	}

	const bodyFn = () => 'body-load';
	const body = new FakeBodyElement(
		new Map([['onload', '/*bodyKey*/load()']]),
		bodyFn,
	);
	const win = {
		Element: FakeElement,
		HTMLElement: FakeHTMLElement,
		SVGElement: FakeSVGElement,
		HTMLMediaElement: FakeMediaElement,
		HTMLBodyElement: FakeBodyElement,
		document: { body },
		get onload() {
			return bodyFn;
		},
	};

	const checks = [];
	let blockKey = '';
	const client = {
		handlerRead: false,
		global: win,
		getModule: () => ({
			wrapFunction: (orig, handler) =>
				function (...args) {
					return handler(orig, this, args);
				},
		}),
		codeRuns(target, key) {
			assert.equal(this.handlerRead, true, 'handlerRead flag must be set');
			checks.push([target, key]);
			return key === blockKey;
		},
	};

	hookHandlerName(client, 'onclick');
	hookHandlerName(client, 'onload');

	const clickFn = () => 'click';
	const allowedEl = new FakeHTMLElement(
		new Map([['onclick', '/*k1*/go()']]),
		clickFn,
	);
	assert.equal(allowedEl.onclick, clickFn);
	assert.equal(client.handlerRead, false);
	assert.deepEqual(checks[0], [allowedEl, 'k1']);

	// Refused handler reads as null.
	blockKey = 'k1';
	assert.equal(allowedEl.onclick, null);
	assert.equal(client.handlerRead, false);

	// Unmarked handler attribute skips codeRuns.
	const plainEl = new FakeHTMLElement(new Map([['onclick', 'go()']]), clickFn);
	const beforeCount = checks.length;
	assert.equal(plainEl.onclick, clickFn);
	assert.equal(checks.length, beforeCount);

	// Window/body onload handler judges against window global.
	blockKey = 'bodyKey';
	assert.equal(win.onload, null);
	assert.deepEqual(checks.at(-1), [win, 'bodyKey']);
});
