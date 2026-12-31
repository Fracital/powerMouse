import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleObjectLoads() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { objectLoads } from './src/inject/dom/objectLoads.ts';
				export { fetchCalls, __setFetch } from './src/inject/dom/loadGrants';
				export { __setModifyHTML } from './src/inject/dom/deferred';
				export { default as MixedContentModule } from './src/inject/modules/MixedContent';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-objectloads-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/\.\.\/rewriteHTML$/ }, () => ({
						path: 'stub-rh',
						namespace: 'stub-rh',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-rh' }, () => ({
						contents: `
							export const isXMLDocumentMime = (m) => m === 'image/svg+xml' || m === 'text/xml';
							export const routeHTML = (r) => 'routed-html:' + r.url.href;
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\.\/\.\.\/routeURL$/ }, () => ({
						path: 'stub-ru',
						namespace: 'stub-ru',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-ru' }, () => ({
						contents: `
							export const ROUTE_PROTOCOLS = ['http:', 'https:'];
							export const proxyBlobURL = (u) => u;
							export const routeXHR = (r) => 'xhr:' + r.url.href;
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /modules\/MixedContent$/ }, () => ({
						path: 'stub-mc',
						namespace: 'stub-mc',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-mc' }, () => ({
						contents: `export default class MixedContentModule {}`,
						loader: 'js',
					}));
					build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
						path: 'stub-proxy',
						namespace: 'stub-proxy',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-proxy' }, () => ({
						contents: `export function usePrototype(el, _p, fn) { return fn(el); }`,
						loader: 'js',
					}));
					build.onResolve({ filter: /modules\/Unroute$/ }, () => ({
						path: 'stub-unroute',
						namespace: 'stub-unroute',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-unroute' }, () => ({
						contents: `export const scopePrefix = () => 'https://proxy.test/stomp/k1/';`,
						loader: 'js',
					}));
					build.onResolve({ filter: /deferred$/ }, () => ({
						path: 'stub-def',
						namespace: 'stub-def',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-def' }, () => ({
						contents: `
							let _modifyHTML = (html) => 'MOD:' + html;
							export function __setModifyHTML(fn) { _modifyHTML = fn; }
							export function deferred(name) {
								if (name === 'modifyHTML') return _modifyHTML;
								throw new Error('no part ' + name);
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /loadGrants$/ }, () => ({
						path: 'stub-lg',
						namespace: 'stub-lg',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-lg' }, () => ({
						contents: `
							export const fetchCalls = [];
							let _impl = () => Promise.reject(new Error('no fetch'));
							export function __setFetch(fn) { _impl = fn; }
							export function loadFetch(client, url, load) {
								fetchCalls.push({ url, load });
								return _impl(client, url, load);
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /DOMHooks$/ }, () => ({
						path: 'stub-dh',
						namespace: 'stub-dh',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-dh' }, () => ({
						contents: `
							export class CustomElement {}
							export const nativeElement = {
								getAttribute(name) { return this._attrs[name] ?? null; },
							};
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /MutationObserver$/ }, () => ({
						path: 'stub-mo',
						namespace: 'stub-mo',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-mo' }, () => ({
						contents: `
							const SUFFIX = ';__hidden';
							export const hiddenSuffix = () => SUFFIX;
							export const isHiddenValue = (v) => typeof v === 'string' && v.endsWith(SUFFIX);
							export const unseenWrite = () => {};
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeElement(localName, attrs = {}, ownerDocument, connected = false) {
	const og = {};
	const el = {
		localName,
		ownerDocument,
		_attrs: { ...attrs },
		_connected: connected,
		attributeTab: new Map(),
		getAttribute(n) {
			return Object.prototype.hasOwnProperty.call(this._attrs, n)
				? this._attrs[n]
				: null;
		},
		setAttribute(n, v) {
			this._attrs[n] = v;
		},
		removeAttribute(n) {
			delete this._attrs[n];
		},
		getAttributeOG(n) {
			return Object.prototype.hasOwnProperty.call(og, n) ? og[n] : null;
		},
		setAttributeOG(n, v) {
			og[n] = v;
		},
		removeAttributeOG(n) {
			delete og[n];
		},
	};
	return el;
}

function makeCtx({
	loadRefusal = () => null,
	pageRefusals = () => [],
	mixed = null,
} = {}) {
	const mainDoc = { tag: 'main-doc' };
	const revoked = [];
	let blobs = 0;
	class FakeObjectEl {}
	const realm = {
		document: mainDoc,
		HTMLObjectElement: FakeObjectEl,
		URL: {
			createObjectURL: () => `blob:https://proxy.test/${++blobs}`,
			revokeObjectURL: (u) => revoked.push(u),
		},
	};
	const moduleClient = {
		baseURL: {},
		childRoute: false,
		config: {},
		scriptNonce: undefined,
		loadRefusal,
		pageRefusals,
		nativeFetch: () => Promise.reject(new Error('blob fetch')),
		getModule: () => mixed,
	};
	return {
		mainDoc,
		revoked,
		ctx: {
			moduleClient,
			realm,
			NativeBlob: Blob,
			pageURL: (value) => ({ url: new URL(value, 'https://app.test/') }),
			objectWindow: () => null,
			connected() {
				return this._connected;
			},
			toBase64: (bin) => Buffer.from(bin, 'latin1').toString('base64'),
		},
	};
}

test('objectLoads handles inert docs, CSP refusal, non-http schemes, and mixed-content block', async () => {
	const { objectLoads } = await bundleObjectLoads();
	const reported = [];
	const { mainDoc, ctx } = makeCtx({
		loadRefusal: (_d, url) =>
			url.href.includes('csp-blocked') ? 'https://refused.invalid/' : null,
		mixed: {
			verdict: (url) =>
				url.protocol === 'http:'
					? { action: 'block', notices: [{ url: url.href }] }
					: null,
			report: (notices) => reported.push(notices),
		},
	});
	const ol = objectLoads(ctx);

	// Inert document strips attribute and hides image type for untyped PNG
	const inert = makeElement(
		'object',
		{ data: 'https://app.test/pic.png' },
		{ tag: 'inert-doc' },
	);
	ol.load(inert, 'data');
	assert.equal(inert.getAttribute('data'), null);
	assert.equal(inert.getAttribute('type'), 'image/png;__hidden');

	// CSP refusal sets refusal URL directly
	const refused = makeElement(
		'embed',
		{ src: 'https://app.test/csp-blocked' },
		mainDoc,
	);
	ol.load(refused, 'src');
	assert.equal(refused.getAttribute('src'), 'https://refused.invalid/');

	// data: scheme passes straight to routeHTML
	const dataEl = makeElement('object', { data: 'data:text/plain,hi' }, mainDoc);
	ol.load(dataEl, 'data');
	assert.equal(dataEl.getAttribute('data'), 'routed-html:data:text/plain,hi');

	// Mixed content block reports once and assigns blob:null/failed for embed
	const mixedEmbed = makeElement(
		'embed',
		{ src: 'http://insecure.test/a.swf' },
		mainDoc,
	);
	ol.load(mixedEmbed, 'src');
	assert.equal(mixedEmbed.getAttribute('src'), 'blob:null/failed');
	// Simulate insertion hook re-running with the page's original attribute value
	mixedEmbed._attrs.src = 'http://insecure.test/a.swf';
	ol.load(mixedEmbed, 'src');
	assert.equal(reported.length, 1);
	assert.equal(mixedEmbed.getAttribute('src'), 'blob:null/failed');
});

test('objectLoads copies HTML via deferred modifyHTML and converts untyped image to data URL', async () => {
	const mod = await bundleObjectLoads();
	const { mainDoc, ctx } = makeCtx();
	const ol = mod.objectLoads(ctx);

	mod.__setFetch(() =>
		Promise.resolve({
			ok: true,
			status: 200,
			headers: { get: () => 'text/html; charset=utf-8' },
			text: () => Promise.resolve('<p>hello</p>'),
		}),
	);

	const htmlObj = makeElement(
		'object',
		{ data: 'https://app.test/embed.html' },
		mainDoc,
	);
	ol.load(htmlObj, 'data');
	assert.equal(htmlObj.getAttribute('data'), 'about:blank#');
	assert.equal(ol.unsettled(htmlObj), true);

	await new Promise((r) => setTimeout(r, 15));
	assert.equal(ol.unsettled(htmlObj), false);
	assert.match(htmlObj.getAttribute('data'), /^blob:https:\/\/proxy\.test\//);

	// Re-running load for same URL does not re-fetch
	const countBefore = mod.fetchCalls.length;
	ol.load(htmlObj, 'data');
	assert.equal(mod.fetchCalls.length, countBefore);

	// Untyped PNG image returns data:image/png;base64,... and releases hidden type
	const pngBytes = new Uint8Array([137, 80, 78, 71]);
	mod.__setFetch(() =>
		Promise.resolve({
			ok: true,
			status: 200,
			headers: { get: () => 'image/png' },
			blob: () => Promise.resolve(new Blob([pngBytes], { type: 'image/png' })),
		}),
	);
	const imgObj = makeElement(
		'object',
		{ data: 'https://app.test/photo.png' },
		mainDoc,
	);
	ol.load(imgObj, 'data');
	assert.equal(imgObj.getAttribute('type'), 'image/png;__hidden');
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(imgObj.getAttribute('type'), null);
	assert.equal(
		imgObj.getAttribute('data'),
		`data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`,
	);
});
