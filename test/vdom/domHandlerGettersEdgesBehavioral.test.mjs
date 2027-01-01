import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadHandlerGetters() {
	const stubPlugin = {
		name: 'handler-getters-stubs',
		setup(build) {
			build.onResolve({ filter: /^\.\.\/modules\/Proxy$/ }, () => ({
				path: 'proxy-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^proxy-stub$/, namespace: 'stub' }, () => ({
				contents: 'export default class ProxyModule {}',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/Client$/ }, () => ({
				path: 'client-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^client-stub$/, namespace: 'stub' }, () => ({
				contents:
					'export function nativeGetAttribute(name) { return this.attrs?.[name] ?? null; }',
				loader: 'js',
			}));
			build.onResolve({ filter: /^\.\/cloneNode$/ }, () => ({
				path: 'clone-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /^clone-stub$/, namespace: 'stub' }, () => ({
				contents:
					'export function nativeNodeType() { return this.nodeType ?? 0; }',
				loader: 'js',
			}));
		},
	};
	const entry = path.join(ROOT, 'src/inject/dom/handlerGetters.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { hookHandlerName } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins: [stubPlugin],
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/dom/handlerGetters.ts checks codeRuns on marked handlers and skips unmarked or null ones', async () => {
	const { hookHandlerName } = await loadHandlerGetters();

	const clickHandler = () => 'clicked';
	const loadHandler = () => 'loaded';
	const bodyEl = {
		nodeType: 1,
		attrs: { onload: '/*bodyKey*/fn()' },
	};
	const elProto = {};
	Object.defineProperty(elProto, 'onclick', {
		configurable: true,
		get() {
			return this._click ?? null;
		},
	});
	const fakeGlobal = {
		document: { body: bodyEl },
		Element: { prototype: elProto },
		HTMLElement: { prototype: {} },
		SVGElement: { prototype: {} },
		HTMLMediaElement: { prototype: {} },
		HTMLBodyElement: { prototype: {} },
	};
	Object.defineProperty(fakeGlobal, 'onload', {
		configurable: true,
		get() {
			return loadHandler;
		},
	});
	Object.defineProperty(fakeGlobal, 'onclick', {
		configurable: true,
		get() {
			return clickHandler;
		},
	});

	const proxyModule = {
		wrapFunction(fn, handler) {
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};

	const seen = [];
	let refuse = false;
	const client = {
		global: fakeGlobal,
		handlerRead: false,
		getModule: () => proxyModule,
		codeRuns: (owner, key) => {
			assert.equal(client.handlerRead, true);
			seen.push([owner, key]);
			return refuse;
		},
	};

	hookHandlerName(client, 'onclick');
	hookHandlerName(client, 'onload');

	// Non-body-window handler on global is NOT hooked
	assert.equal(fakeGlobal.onclick, clickHandler);
	assert.equal(seen.length, 0);

	// Body-window handler on global checks body's marked attribute with owner=global
	assert.equal(fakeGlobal.onload, loadHandler);
	assert.equal(client.handlerRead, false);
	assert.deepEqual(seen, [[fakeGlobal, 'bodyKey']]);

	// Refused handler returns null and resets handlerRead
	refuse = true;
	assert.equal(fakeGlobal.onload, null);
	assert.equal(client.handlerRead, false);

	// Element handler with null native value skips codeRuns
	seen.length = 0;
	const plainEl = Object.create(elProto);
	plainEl.nodeType = 1;
	plainEl._click = null;
	plainEl.attrs = { onclick: '/*elKey*/x()' };
	assert.equal(plainEl.onclick, null);
	assert.equal(seen.length, 0);

	// Element handler without /*key*/ marker returns native handler directly
	plainEl._click = clickHandler;
	plainEl.attrs = { onclick: 'plain()' };
	assert.equal(plainEl.onclick, clickHandler);
	assert.equal(seen.length, 0);

	// Element handler with /*key*/ marker checks codeRuns with owner=element
	refuse = false;
	plainEl.attrs = { onclick: '/*elKey*/x()' };
	assert.equal(plainEl.onclick, clickHandler);
	assert.deepEqual(seen, [[plainEl, 'elKey']]);

	// Refused element handler returns null
	refuse = true;
	assert.equal(plainEl.onclick, null);
	assert.equal(client.handlerRead, false);
});
