import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadReadbackModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ReadbackModule } from './src/inject/dom/modules/Readback.ts';
				export { blobLoads } from './src/inject/dom/blobLoads';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'readback-stubs',
				setup(build) {
					const stubs = [
						[/prewrite$/, 'prewrite'],
						[/scriptRoutes$/, 'scriptRoutes'],
						[/inject\/Module$/, 'Module'],
						[/modules\/MixedContent$/, 'MixedContent'],
						[/modules\/Proxy$/, 'Proxy'],
						[/modules\/Unroute$/, 'Unroute'],
						[/ownCollections$/, 'ownCollections'],
						[/blobLoads$/, 'blobLoads'],
						[/Client$/, 'Client'],
						[/namespaces$/, 'namespaces'],
						[/responseDocuments$/, 'responseDocuments'],
						[/DOMContentHooks$/, 'DOMContentHooks'],
						[/DOMHooks$/, 'DOMHooks'],
						[/MutationObserver$/, 'MutationObserver'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							prewrite: `export function scriptPreamble(s) { return 'document.currentScript.textContent = ' + JSON.stringify(s); }`,
							scriptRoutes: `export function parsedSpeculationRules() { return null; }`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							MixedContent: `export default class MixedContentModule {}`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `
								export function unrouteURL(_c, u) {
									if (u.startsWith('https://proxy.example/r/binary/')) return u.slice('https://proxy.example/r/binary/'.length);
									if (u.startsWith('https://proxy.example/r/')) return u.slice('https://proxy.example/r/'.length);
									return null;
								}
							`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							blobLoads: `export const blobLoads = new Map();`,
							Client: `export default class DocumentClient {}`,
							namespaces: `
								export const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
								export const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
							`,
							responseDocuments: `export function responseURLOf() { return null; }`,
							DOMContentHooks: `
								export const nativeDocumentFragment = {};
								export const nativeHTMLScriptElement = {};
							`,
							DOMHooks: `
								export const nativeElement = {};
								export const nativeNode = {};
								export function nativeGetter() { return () => ''; }
							`,
							MutationObserver: `export function hiddenMutation(fn) { return fn(); }`,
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
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args);
		},
};

test('ReadbackModule applyURLs spoofs documentURI, origin, allowlist, and unroutes/upgrades URL getters', async () => {
	const { ReadbackModule, blobLoads } = await loadReadbackModule();
	blobLoads.clear();

	class FakeFeaturePolicy {
		constructor(list) {
			this._list = list;
		}
		getAllowlistForFeature() {
			return this._list.slice();
		}
	}
	const docPolicy = new FakeFeaturePolicy([
		'https://proxy.example',
		'https://other.example',
	]);
	const framePolicy = new FakeFeaturePolicy(['https://proxy.example']);

	class FakeDocument {
		get documentURI() {
			return 'https://proxy.example/r/https://a.example/doc';
		}
		get featurePolicy() {
			return docPolicy;
		}
	}
	class FakeHashChangeEvent {
		constructor(oldURL, newURL) {
			this._old = oldURL;
			this._new = newURL;
		}
		get oldURL() {
			return this._old;
		}
		get newURL() {
			return this._new;
		}
	}
	class FakeNavigationDestination {
		constructor(url) {
			this._url = url;
		}
		get url() {
			return this._url;
		}
	}
	class FakeImage {
		constructor(currentSrc) {
			this._currentSrc = currentSrc;
		}
		get currentSrc() {
			return this._currentSrc;
		}
	}

	const global = {
		Document: FakeDocument,
		document: new FakeDocument(),
		FeaturePolicy: FakeFeaturePolicy,
		HashChangeEvent: FakeHashChangeEvent,
		NavigationDestination: FakeNavigationDestination,
		HTMLImageElement: FakeImage,
		location: {
			origin: 'https://proxy.example',
			href: 'https://proxy.example/inline:1',
		},
	};
	Object.defineProperty(global, 'origin', {
		configurable: true,
		get: () => 'https://proxy.example',
	});

	const mixedContent = {
		verdict: (url) =>
			url.protocol === 'http:'
				? {
						action: 'upgrade',
						url: new URL(url.href.replace('http:', 'https:')),
					}
				: null,
	};
	const client = {
		global,
		origin: 'https://a.example',
		locationHref: 'https://a.example/page',
		documentURL: (_doc, _native, fallback) => fallback(),
		refusedURI: (v) =>
			v === 'refused://frame' ? { url: 'https://blocked.example/' } : null,
		parentClient: () => null,
		getModule: (cls) =>
			cls.name === 'ProxyModule'
				? proxyModule
				: cls.name === 'MixedContentModule'
					? mixedContent
					: undefined,
	};

	const mod = new ReadbackModule(client);
	mod.applyURLs();

	// documentURI and window.origin report the page's origin & locationHref
	assert.equal(global.document.documentURI, 'https://a.example/page');
	assert.equal(global.origin, 'https://a.example');

	// FeaturePolicy allowlist swaps proxy origin only on document.featurePolicy
	assert.deepEqual(docPolicy.getAllowlistForFeature('camera'), [
		'https://a.example',
		'https://other.example',
	]);
	assert.deepEqual(framePolicy.getAllowlistForFeature('camera'), [
		'https://proxy.example',
	]);

	// HashChangeEvent unroutes URLs
	const hc = new FakeHashChangeEvent(
		'https://proxy.example/r/https://a.example/#1',
		'https://proxy.example/r/https://a.example/#2',
	);
	assert.equal(hc.oldURL, 'https://a.example/#1');
	assert.equal(hc.newURL, 'https://a.example/#2');

	// NavigationDestination unwraps refused URIs
	assert.equal(
		new FakeNavigationDestination('refused://frame').url,
		'https://blocked.example/',
	);

	// Image currentSrc checks blobLoads and upgrades mixed-content binary loads
	blobLoads.set('blob:proxy/1', 'https://a.example/blob.png');
	assert.equal(
		new FakeImage('blob:proxy/1').currentSrc,
		'https://a.example/blob.png',
	);
	assert.equal(
		new FakeImage('https://proxy.example/r/binary/http://a.example/i.png')
			.currentSrc,
		'https://a.example/i.png',
	);
});
