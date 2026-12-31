import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadNavigateOther() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { mayNavigate, navigationRefused, navigateOther } from './src/inject/dom/navigateOther.ts';
				export { actState } from './src/inject/dom/activation';
				export { ctxState } from './src/inject/dom/modules/Context';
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
				name: 'navigate-other-stubs',
				setup(build) {
					build.onResolve({ filter: /isolation$/ }, () => ({
						path: 'isolation',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /partition$/ }, () => ({
						path: 'partition',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /rewriteHTML$/ }, () => ({
						path: 'rewriteHTML',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /routeURL$/ }, () => ({
						path: 'routeURL',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /StompURL$/ }, () => ({
						path: 'StompURL',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /transport\/messages$/ }, () => ({
						path: 'messages',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /nativeErrors$/ }, () => ({
						path: 'nativeErrors',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /rewriter$/ }, () => ({
						path: 'rewriter',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /activation$/ }, () => ({
						path: 'activation',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /deferred$/ }, () => ({
						path: 'deferred',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /longEntryNatives$/ }, () => ({
						path: 'longEntryNatives',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /modules\/Context$/ }, () => ({
						path: 'Context',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /siteWindows$/ }, () => ({
						path: 'siteWindows',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						if (args.path === 'isolation') {
							return {
								loader: 'js',
								contents: `export const ISOLATION_PROBE = '/__probe';`,
							};
						}
						if (args.path === 'partition') {
							return {
								loader: 'js',
								contents: `export function siteOf(url) { return url.hostname; }`,
							};
						}
						if (args.path === 'rewriteHTML') {
							return {
								loader: 'js',
								contents: `export function routeHTML(url) { return 'routed:' + url.href; }`,
							};
						}
						if (args.path === 'routeURL') {
							return {
								loader: 'js',
								contents: `export function injectDocumentJS() { return '/inject.js'; }`,
							};
						}
						if (args.path === 'StompURL') {
							return {
								loader: 'js',
								contents: `export default class StompURL { constructor(dest) { this.href = dest.href; } }`,
							};
						}
						if (args.path === 'messages') {
							return {
								loader: 'js',
								contents: `export const INITIATOR_ROUTE = '__initiator';`,
							};
						}
						if (args.path === 'nativeErrors') {
							return {
								loader: 'js',
								contents: `export const withStack = (err) => err;`,
							};
						}
						if (args.path === 'rewriter') {
							return {
								loader: 'js',
								contents: `export function getPublicSuffix(host) { const p = host.split('.'); return p.length > 1 ? p.at(-1) : ''; }`,
							};
						}
						if (args.path === 'activation') {
							return {
								loader: 'js',
								contents: `
									export const actState = { mask: 0 };
									export function activationState() { return actState.mask; }
								`,
							};
						}
						if (args.path === 'deferred') {
							return {
								loader: 'js',
								contents: `export function deferred() { throw new Error('unexpected deferred'); }`,
							};
						}
						if (args.path === 'longEntryNatives') {
							return {
								loader: 'js',
								contents: `export const nativeContentType = null; export const nativeQuery = null;`,
							};
						}
						if (args.path === 'Context') {
							return {
								loader: 'js',
								contents: `
									export const ctxState = { blank: false, errors: [] };
									export function initialBlank() { return ctxState.blank; }
									export function nativeConsoleError(msg) { ctxState.errors.push(msg); }
									export const nativeOpener = null;
								`,
							};
						}
						if (args.path === 'siteWindows') {
							return {
								loader: 'js',
								contents: `
									export function foreignWindow() { return false; }
									export function siteWindows() {
										return {
											nativeParentOf: (w) => w && w._parent,
											siteTop: () => null,
										};
									}
								`,
							};
						}
						return { loader: 'js', contents: '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

function makeClient(overrides = {}) {
	const top = { _parent: null };
	top._parent = top;
	const realm = {
		DOMException: FakeDOMException,
		location: { href: 'https://a.example/doc' },
		console: {},
		setTimeout,
	};
	const client = {
		global: realm,
		proxiedTop: top,
		openedWindows: new WeakSet(),
		parentDescriptor: {
			get() {
				return this._parent;
			},
		},
		sites: null,
		sandboxFlags: null,
		sandboxedOpaque: false,
		origin: 'https://a.example',
		topOrigin: 'https://b.example',
		url: new URL('https://a.example/doc'),
		baseURL: new URL('https://a.example/doc'),
		location: { toString: () => 'https://a.example/doc' },
		names: { globalProxy: '__gp' },
		directory: '/stomp/tab/',
		config: {},
		allows: () => false,
		mayNavigate: () => false,
		encodingParse: (input, base) => new URL(input, base),
		originOf: () => 'https://host.example',
		ownCallback: (fn) => fn,
		parentClientOf: () => null,
		navigatedBlank: () => {},
		nativeFetch: async () => ({ json: async () => true }),
		callIn(fn, that, args) {
			return fn.apply(that, args);
		},
		...overrides,
	};
	client.url = { url: new URL('https://a.example/doc') };
	return client;
}

test('mayNavigate and navigationRefused: descendant, opener, top-navigation flags, and error formatting', async () => {
	const { mayNavigate, navigationRefused, actState } =
		await loadNavigateOther();
	const client = makeClient({
		sandboxFlags: 'allow-scripts',
		allows: (f) => f === 'allow-top-navigation',
	});

	assert.equal(mayNavigate(client, null, false), true);
	const opened = { _parent: null };
	client.openedWindows.add(opened);
	assert.equal(mayNavigate(client, opened, false), true);

	const child = { _parent: client.global };
	assert.equal(mayNavigate(client, child, false), true);

	const sibling = { _parent: client.proxiedTop };
	assert.equal(mayNavigate(client, sibling, false), false);

	// Cross-origin top requires activation or frameTopNavigation
	actState.mask = 0;
	assert.equal(mayNavigate(client, client.proxiedTop, false), false);
	assert.equal(mayNavigate(client, client.proxiedTop, true), true);
	actState.mask = 1;
	assert.equal(mayNavigate(client, client.proxiedTop, false), true);

	const setErr = navigationRefused(client, 'href', false, 'https://b.example/');
	assert.equal(setErr.name, 'SecurityError');
	assert.match(setErr.message, /Failed to set a named property 'href'/);
	const callErr = navigationRefused(
		client,
		'assign',
		true,
		'https://b.example/',
	);
	assert.match(callErr.message, /Failed to execute 'assign'/);
});

test('navigateOther: refuses cross-origin javascript: and unpermitted sandboxed top navigation', async () => {
	const { navigateOther, ctxState } = await loadNavigateOther();
	ctxState.errors.length = 0;
	const client = makeClient();
	const target = { _parent: client.proxiedTop };
	const targetClient = makeClient({
		proxiedTop: client.proxiedTop,
		origin: 'https://b.example',
	});
	const nav = {
		client,
		clientOf: (w) =>
			w === target || w === client.proxiedTop ? targetClient : undefined,
		reaches: () => false,
		voucher: () => null,
	};

	assert.throws(
		() => navigateOther(nav, target, 'javascript:alert(1)', 'href'),
		(err) => err.name === 'SecurityError',
	);
	assert.match(ctxState.errors.at(-1), /javascript: url/);

	client.sandboxFlags = 'allow-scripts';
	assert.throws(
		() => navigateOther(nav, client.proxiedTop, 'https://b.example/', 'assign'),
		(err) => err.name === 'SecurityError',
	);
	assert.match(ctxState.errors.at(-1), /sandboxed/);
});

test('navigateOther: fragment nav runs sync, cross-origin nav announces initiator, and blank target routes directly', async () => {
	const { navigateOther, actState, ctxState } = await loadNavigateOther();
	actState.mask = 1;
	ctxState.blank = false;

	const fetchCalls = [];
	const client = makeClient({
		nativeFetch: async (url, init) => {
			fetchCalls.push({ url, body: JSON.parse(init.body) });
			return { json: async () => true };
		},
	});

	const calls = [];
	const standIn = {
		replace(url) {
			calls.push(['replace', url]);
		},
		set href(url) {
			calls.push(['href', url]);
		},
	};
	const target = {
		_parent: client.global,
		location: {
			__gp: standIn,
			replace(url) {
				calls.push(['raw-replace', url]);
			},
		},
	};
	const targetClient = makeClient({
		proxiedTop: client.proxiedTop,
		origin: 'https://b.example',
		location: { toString: () => 'https://a.example/page' },
	});
	targetClient.url = { url: new URL('https://b.example/other') };

	const nav = {
		client,
		clientOf: (w) => (w === target ? targetClient : undefined),
		reaches: (w) => w === target,
		voucher: () => client,
	};

	// Fragment navigation on target's current URL is synchronous, no INITIATOR_ROUTE fetch
	navigateOther(nav, target, 'https://a.example/page#sec', 'href');
	assert.deepEqual(calls, [['href', 'https://a.example/page#sec']]);
	assert.equal(fetchCalls.length, 0);

	// Cross-origin http(s) navigation posts INITIATOR_ROUTE then calls standIn.replace
	navigateOther(nav, target, 'https://b.example/next', 'replace');
	await new Promise((r) => setTimeout(r, 25));
	assert.equal(fetchCalls.length, 1);
	assert.match(fetchCalls[0].url, /__initiator$/);
	assert.deepEqual(fetchCalls[0].body, {
		url: 'https://b.example/next',
		activated: false,
		opaque: false,
	});
	assert.deepEqual(calls.at(-1), ['replace', 'https://b.example/next']);

	// Uninjected blank target (no clientOf) uses routeHTML and location.replace
	const blankTarget = {
		location: {
			replace(url) {
				calls.push(['blank-replace', url]);
			},
		},
	};
	client.mayNavigate = () => true;
	navigateOther(nav, blankTarget, 'https://c.example/go', 'replace');
	assert.deepEqual(calls.at(-1), [
		'blank-replace',
		'routed:https://c.example/go',
	]);
});
