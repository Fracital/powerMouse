import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMutationObserverModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					default as MutationObserverModule,
					markerPrefix,
					useMarker,
					hiddenSuffix,
					hiddenAllow,
					isHiddenValue,
					attributeName,
					propertyAttribute,
					pageWrite,
					hookWrite,
					hiddenMutation,
				} from './src/inject/dom/modules/MutationObserver.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		banner: {
			js: `
				class FakeDoc { get contentType() { return this._contentType ?? 'text/html'; } }
				class FakeNode {}
				Object.defineProperties(FakeNode.prototype, {
					parentNode: { configurable: true, get() { return this._parentNode ?? null; } },
					ownerDocument: { configurable: true, get() { return this._ownerDocument ?? null; } },
				});
				class FakeElement extends FakeNode {
					getAttribute(k) { return this._attrs?.[k] ?? null; }
				}
				Object.defineProperty(FakeElement.prototype, 'namespaceURI', {
					configurable: true,
					get() { return this._ns ?? 'http://www.w3.org/1999/xhtml'; },
				});
				class FakeMutationRecord {}
				for (const k of ['type', 'target', 'addedNodes', 'removedNodes', 'attributeName', 'oldValue']) {
					Object.defineProperty(FakeMutationRecord.prototype, k, {
						configurable: true,
						get() { return this['_' + k] ?? null; },
					});
				}
				globalThis.Document = FakeDoc;
				globalThis.Node = FakeNode;
				globalThis.Element = FakeElement;
				globalThis.MutationRecord = FakeMutationRecord;
			`,
		},
		plugins: [
			{
				name: 'mo-stubs',
				setup(build) {
					const stubs = [
						[/extensions\/types$/, 'extTypes'],
						[/helperNames$/, 'helperNames'],
						[/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/Unroute$/, 'Unroute'],
						[/ownCollections$/, 'ownCollections'],
						[/namespaces$/, 'namespaces'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							extTypes: `export const RUNTIME_GLOBAL = '__extRuntime';`,
							helperNames: `export function attributeMarker(a) { return a + ':'; }`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `export function unrouteCSS(_c, v) { return 'unrouted:' + v; }`,
							ownCollections: `
								export class LazySet extends Set {}
								export class LazyWeakMap extends WeakMap {}
								export class LazyWeakSet extends WeakSet {}
							`,
							namespaces: `export const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const proxyModule = {
	wrapFunction(native, wrap, construct) {
		if (!construct) {
			return function (...args) {
				return wrap(native, this, args);
			};
		}
		function Wrapped(...args) {
			return wrap(native, this, args, new.target);
		}
		Wrapped.prototype = native.prototype;
		return Wrapped;
	},
};

test('MutationObserverModule helpers, filter expansion, pageWrite coalescing, hookWrite/hiddenMutation suppression', async () => {
	const mo = await loadMutationObserverModule();

	// Marker and hidden value helpers
	assert.equal(mo.markerPrefix(), 's_o:');
	assert.equal(mo.isHiddenValue('text/html' + mo.hiddenSuffix()), true);
	assert.equal(mo.isHiddenValue(mo.hiddenAllow(true)), true);
	assert.equal(mo.isHiddenValue(mo.hiddenAllow(false)), true);
	assert.equal(mo.isHiddenValue('text/plain'), false);
	assert.equal(mo.propertyAttribute('httpEquiv'), 'http-equiv');
	assert.equal(mo.propertyAttribute('htmlFor'), 'for');
	assert.equal(mo.propertyAttribute('className'), 'class');
	assert.equal(mo.propertyAttribute('dataTest'), 'datatest');

	const htmlDoc = new globalThis.Document();
	htmlDoc._contentType = 'text/html';
	const htmlEl = new globalThis.Element();
	htmlEl._ownerDocument = htmlDoc;
	htmlEl._ns = 'http://www.w3.org/1999/xhtml';
	htmlEl._attrs = { 's_o:href': 'https://old.example/' };
	assert.equal(mo.attributeName(htmlEl, 'HREF'), 'href');

	const svgEl = new globalThis.Element();
	svgEl._ownerDocument = htmlDoc;
	svgEl._ns = 'http://www.w3.org/2000/svg';
	assert.equal(mo.attributeName(svgEl, 'viewBox'), 'viewBox');

	// Fake native MutationObserver wired into a queue we can push records onto
	const allObservers = [];
	const observedOptions = [];
	class FakeNativeMO {
		constructor(cb) {
			this._cb = cb;
			this._queue = [];
			allObservers.push(this);
		}
		observe(_target, opts) {
			observedOptions.push(opts);
		}
		disconnect() {
			this._queue = [];
		}
		takeRecords() {
			const q = this._queue;
			this._queue = [];
			return q;
		}
	}
	class FakeText {
		constructor(data) {
			this._data = data;
		}
	}
	class FakeCharacterData {}
	Object.defineProperty(FakeCharacterData.prototype, 'data', {
		configurable: true,
		set(v) {
			this._data = v;
		},
	});
	const g = {
		MutationObserver: FakeNativeMO,
		WebKitMutationObserver: FakeNativeMO,
		Text: FakeText,
		CharacterData: FakeCharacterData,
		queueMicrotask,
	};
	const client = {
		global: g,
		getModule: (Mod) => (Mod.name === 'ProxyModule' ? proxyModule : null),
	};

	new mo.MutationObserverModule(client).apply();
	assert.equal(g.WebKitMutationObserver, g.MutationObserver);

	const received = [];
	const obs = new g.MutationObserver((recs) => received.push(...recs));
	obs.observe(htmlEl, {
		attributeFilter: ['href'],
		attributeOldValue: true,
		subtree: true,
	});
	assert.deepEqual(observedOptions.at(-1).attributeFilter, [
		'href',
		's_o:href',
	]);

	const makeAttrRec = (target, name, oldValue) => {
		const r = new globalThis.MutationRecord();
		r._type = 'attributes';
		r._target = target;
		r._attributeName = name;
		r._oldValue = oldValue;
		return r;
	};
	const nativeObs = allObservers.at(-1);

	// pageWrite collapses href + s_o:href into one record with marker's oldValue
	mo.pageWrite(htmlEl, 'href', () => {
		nativeObs._queue.push(
			makeAttrRec(htmlEl, 'href', 'https://proxy.example/stomp/html/old'),
		);
		nativeObs._queue.push(
			makeAttrRec(htmlEl, 's_o:href', 'https://orig-before.example/'),
		);
	});
	await new Promise((r) => queueMicrotask(r));
	assert.equal(received.length, 1);
	assert.equal(received[0].attributeName, 'href');
	assert.equal(received[0].oldValue, 'https://orig-before.example/');

	// hookWrite hides internal attribute writes completely
	received.length = 0;
	mo.hookWrite(
		htmlEl,
		() => ['href'],
		() => {
			nativeObs._queue.push(makeAttrRec(htmlEl, 'href', 'x'));
		},
	);
	await new Promise((r) => queueMicrotask(r));
	assert.equal(received.length, 0);

	// hiddenMutation drops records created inside callback
	mo.hiddenMutation(() => {
		nativeObs._queue.push(makeAttrRec(htmlEl, 'class', 'a'));
	});
	assert.equal(obs.takeRecords().length, 0);

	// disconnect clears queued records
	nativeObs._queue.push(makeAttrRec(htmlEl, 'href', 'z'));
	obs.disconnect();
	assert.equal(obs.takeRecords().length, 0);
});
