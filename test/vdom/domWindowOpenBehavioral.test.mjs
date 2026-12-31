import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWindowOpen() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { windowOpen } from './src/inject/dom/windowOpen.ts';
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
				name: 'window-open-stubs',
				setup(build) {
					build.onResolve({ filter: /rewriteHTML$/ }, () => ({
						path: 'rewriteHTML',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /StompURL$/ }, () => ({
						path: 'StompURL',
						namespace: 'stub',
					}));
					build.onResolve({ filter: /nativeErrors$/ }, () => ({
						path: 'nativeErrors',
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
					build.onResolve({ filter: /freshContext$/ }, () => ({
						path: 'freshContext',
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
						if (args.path === 'rewriteHTML') {
							return {
								loader: 'js',
								contents: `
									export const routeHTMLCalls = [];
									export function routeHTML(url, base, config, a, nested) {
										routeHTMLCalls.push({ url, base, config, a, nested });
										return 'routed:' + (url.href || url) + ':nested=' + Boolean(nested);
									}
								`,
							};
						}
						if (args.path === 'StompURL') {
							return {
								loader: 'js',
								contents: `
									export default {
										from(dest, base) {
											return { href: dest.href, fromBase: base.href };
										},
									};
								`,
							};
						}
						if (args.path === 'nativeErrors') {
							return {
								loader: 'js',
								contents: `export const withStack = (err) => err;`,
							};
						}
						if (args.path === 'activation') {
							return {
								loader: 'js',
								contents: `
									export const actState = { allow: true, opened: 0 };
									export function mayOpenPopup() { return actState.allow; }
									export function popupOpened() { actState.opened++; }
								`,
							};
						}
						if (args.path === 'deferred') {
							return {
								loader: 'js',
								contents: `
									export const defState = {
										navigateAcross: [],
										jsStarts: undefined,
										openedConsole: [],
										throwJsStarts: false,
										throwOpenedConsole: false,
									};
									export function deferred(name) {
										if (name === 'navigateAcross') {
											return (client, across, info) => {
												defState.navigateAcross.push({ across, info });
											};
										}
										if (name === 'policyChecks') {
											return {
												jsStarts(client, target, href, a, b, isOpen) {
													if (defState.throwJsStarts) throw new Error('boom');
													return defState.jsStarts;
												},
												openedConsole(opened) {
													if (defState.throwOpenedConsole) throw new Error('boom');
													defState.openedConsole.push(opened);
												},
											};
										}
										throw new Error('unexpected deferred: ' + name);
									}
								`,
							};
						}
						if (args.path === 'freshContext') {
							return {
								loader: 'js',
								contents: `
									export function frameWindow(el) { return el && el._win; }
								`,
							};
						}
						if (args.path === 'Context') {
							return {
								loader: 'js',
								contents: `export default class ContextModule {}`,
							};
						}
						if (args.path === 'siteWindows') {
							return {
								loader: 'js',
								contents: `
									export const siteState = { across: null, restrictCalls: 0 };
									export function siteWindows() {
										return {
											targetAcross() { return siteState.across; },
											restrictAcross(client, ctx, across) {
												siteState.restrictCalls++;
												return { restricted: across };
											},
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
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	return mod.windowOpen;
}

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

function makeClient(overrides = {}) {
	const realm = {
		DOMException: FakeDOMException,
		location: { protocol: 'https:' },
	};
	const topClient = { tabPopups: [] };
	const proxiedTop = { __stomp: topClient };
	const client = {
		global: realm,
		names: { client: '__stomp' },
		proxiedTop,
		parent: proxiedTop,
		url: new URL('https://example.com/page'),
		baseHref: 'https://example.com/page',
		config: { openTab: false },
		sandboxFlags: null,
		nestedRoute: 'nested-1',
		sites: null,
		called: false,
		encodingParse(input, base) {
			return new URL(input, base);
		},
		targetWindow() {
			return null;
		},
		mayNavigate() {
			return true;
		},
		namedWindow() {
			return null;
		},
		navigateWindow() {
			return false;
		},
		hasFrameNamed() {
			return false;
		},
		frameNamed() {
			return null;
		},
		allows() {
			return false;
		},
		openInHost() {
			return true;
		},
		navigationRoute(dest) {
			return `nav:${dest.href}`;
		},
		getModule() {
			return {};
		},
		...overrides,
	};
	return { client, topClient, proxiedTop, realm };
}

test('windowOpen: invalid URL throws SyntaxError, blank URL opens and remembers up to 64 popups', async () => {
	const windowOpen = await loadWindowOpen();
	const { client, topClient } = makeClient();
	const openedWin = { id: 'popup' };
	const targetCalls = [];
	const target = function (...args) {
		targetCalls.push(args);
		return openedWin;
	};
	const wrap = windowOpen(client, WeakRef);

	assert.throws(
		() => wrap(target, client.global, ['http://[::1']),
		(err) =>
			err instanceof FakeDOMException &&
			err.name === 'SyntaxError' &&
			err.message.includes('invalid URL'),
	);
	assert.equal(targetCalls.length, 0);

	// Empty URL and undefined name pass through and populate tabPopups
	assert.equal(wrap(target, client.global, ['']), openedWin);
	assert.equal(topClient.tabPopups.length, 1);
	assert.equal(topClient.tabPopups[0].deref(), openedWin);

	// Cap at 64 entries
	for (let i = 0; i < 70; i++) {
		wrap(target, client.global, [undefined, '_blank']);
	}
	assert.equal(topClient.tabPopups.length, 64);
});

test('windowOpen: ancestor keywords, sandbox checks, and named frames', async () => {
	const windowOpen = await loadWindowOpen();
	const targetCalls = [];
	const target = function (...args) {
		targetCalls.push(args);
		return { ok: true };
	};

	// Sandboxed frame denied _parent navigation returns null
	const denied = makeClient({
		sandboxFlags: 'allow-scripts',
		mayNavigate: () => false,
	});
	const wrapDenied = windowOpen(denied.client, WeakRef);
	assert.equal(
		wrapDenied(target, denied.realm, ['https://other.example/x', '_parent']),
		null,
	);
	assert.equal(targetCalls.length, 0);

	// Sandboxed frame allowed _top navigation delegates via aimed.client.callIn
	const callInArgs = [];
	const aimedClient = {
		nestedRoute: 'top-nested',
		navigationRoute: (dest) => `top-nav:${dest.href}`,
		callIn(fn, win, args) {
			callInArgs.push({ fn, win, args });
			return 'aimed-result';
		},
	};
	const allowed = makeClient({
		sandboxFlags: 'allow-scripts allow-top-navigation',
		mayNavigate: () => true,
		proxiedTop: { __stomp: aimedClient },
	});
	const wrapAllowed = windowOpen(allowed.client, WeakRef);
	assert.equal(
		wrapAllowed(target, allowed.realm, [
			'https://other.example/top',
			'_top',
			'noopener',
		]),
		'aimed-result',
	);
	assert.equal(callInArgs.length, 1);
	assert.deepEqual(callInArgs[0].args, [
		'top-nav:https://other.example/top',
		'_self',
		'noopener',
	]);

	// Top-level page rewrites _top to _self and routes via frameNamed freshTo
	const freshCalls = [];
	const frameClient = {
		freshTo(dest, a, b) {
			freshCalls.push({ dest: dest.href, a, b });
		},
	};
	const topLevel = makeClient({
		hasFrameNamed: (n) => n === 'sub',
		frameNamed: (n) =>
			n === 'sub' ? { _win: { __stomp: frameClient } } : null,
	});
	topLevel.proxiedTop = topLevel.realm;
	topLevel.parent = topLevel.realm;
	const wrapTop = windowOpen(topLevel.client, WeakRef);
	wrapTop(target, topLevel.realm, ['https://other.example/self', '_top']);
	assert.equal(targetCalls.at(-1)[1], '_self');

	wrapTop(target, topLevel.realm, ['https://other.example/frame', 'sub']);
	assert.deepEqual(freshCalls, [
		{ dest: 'https://other.example/frame', a: null, b: true },
	]);
	assert.equal(
		targetCalls.at(-1)[0],
		'routed:https://other.example/frame:nested=true',
	);
});

test('windowOpen: openTab diversion respects wantsPopup, sandbox escapes, and popup blocker', async () => {
	const windowOpen = await loadWindowOpen();
	const hostOpens = [];
	const targetCalls = [];
	const target = function (...args) {
		targetCalls.push(args);
		return { popup: true };
	};
	const { client } = makeClient({
		config: { openTab: true },
		openInHost(href) {
			hostOpens.push(href);
			return true;
		},
	});
	const wrap = windowOpen(client, WeakRef);

	// Plain _blank opens in host and returns null
	assert.equal(
		wrap(target, client.global, ['https://other.example/tab', '_blank']),
		null,
	);
	assert.deepEqual(hostOpens, ['https://other.example/tab']);
	assert.equal(targetCalls.length, 0);

	// Sized popup without noopener stays a real browser popup
	const res = wrap(target, client.global, [
		'https://other.example/oauth',
		'_blank',
		'width=500,height=600',
	]);
	assert.deepEqual(res, { popup: true });
	assert.equal(targetCalls.length, 1);
	assert.equal(
		targetCalls[0][0],
		'routed:https://other.example/oauth:nested=false',
	);

	// Named window with noopener diverts to host tab
	assert.equal(
		wrap(target, client.global, [
			'https://other.example/newtab',
			'namedTab',
			'noopener',
		]),
		null,
	);
	assert.equal(hostOpens.length, 2);

	// Sandboxed without allow-popups-to-escape-sandbox stays a real popup
	client.sandboxFlags = 'allow-popups';
	client.allows = (flag) => flag === 'allow-popups';
	wrap(target, client.global, ['https://other.example/sandboxed', '_blank']);
	assert.equal(targetCalls.length, 2);
});
