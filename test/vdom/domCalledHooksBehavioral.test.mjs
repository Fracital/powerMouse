import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleCalledHooks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { calledHooks } from './src/inject/dom/calledHooks.ts';
				export { captured } from './src/inject/dom/calledFrames';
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
				name: 'stub-called-deps',
				setup(build) {
					build.onResolve({ filter: /modules\/Proxy$/ }, () => ({
						path: 'stub-proxy',
						namespace: 'stub-proxy',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-proxy' }, () => ({
						contents: `export default class ProxyModule {}`,
						loader: 'js',
					}));
					build.onResolve({ filter: /calledFrames$/ }, () => ({
						path: 'stub-cf',
						namespace: 'stub-cf',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-cf' }, () => ({
						contents: `
							export const captured = { askToken: null, args: null };
							export function calledFrames(_client, page, routed, askToken) {
								captured.args = { page, routed };
								captured.askToken = askToken;
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/calledNavigation$/ }, () => ({
						path: 'stub-cn',
						namespace: 'stub-cn',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-cn' }, () => ({
						contents: `
							export const heard = [];
							export function calledNavigation() {
								return { heard: (d) => heard.push(d) };
							}
						`,
						loader: 'js',
					}));
					build.onResolve({ filter: /Client$/ }, () => ({
						path: 'stub-client',
						namespace: 'stub-client',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-client' }, () => ({
						contents: `
							export const openListeners = [];
							export function addDocumentOpenListener(_g, fn) {
								openListeners.push(fn);
							}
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

function makeFixture({
	type = 'back_forward',
	scroll = [10, 40],
	readyState = 'complete',
	scrollRestoration = 'auto',
	srcdocCalls = false,
	page = undefined,
} = {}) {
	const posted = [];
	const listeners = [];
	const scrollTos = [];
	let stopped = 0;

	class FakeTiming {}
	Object.defineProperty(FakeTiming.prototype, 'type', {
		configurable: true,
		get: () => 'native-timing',
	});
	class FakeLegacy {}
	Object.defineProperty(FakeLegacy.prototype, 'type', {
		configurable: true,
		get: () => 99,
	});

	const port = { onmessage: null };
	const global = {
		location: { href: 'https://proxy.test/stomp/call.html?0' },
		navigation: {},
		NavigateEvent: class {},
		setTimeout: (fn) => setTimeout(fn, 0),
		Promise,
		MessagePort: {
			prototype: {
				postMessage(msg) {
					posted.push(msg);
				},
			},
		},
		history: { scrollRestoration },
		scrollX: 15,
		scrollY: 75,
		scrollTo(x, y) {
			scrollTos.push([x, y]);
		},
		stop() {
			stopped++;
		},
		document: { readyState },
		EventTarget: {
			prototype: {
				addEventListener(name, fn, opts) {
					listeners.push({ name, fn, opts });
				},
			},
		},
		PerformanceNavigationTiming: FakeTiming,
		PerformanceNavigation: FakeLegacy,
	};

	const client = {
		global,
		srcdocCalls,
		called: {
			port,
			page,
			session: {
				type,
				scroll,
				routed: '/stomp/k1/html/a',
				index: 0,
				entries: [{ url: 'https://real.test/page' }],
			},
		},
		getModule: () => ({
			wrapFunction(target, handler) {
				return function () {
					return handler(target, this);
				};
			},
		}),
	};

	return {
		client,
		port,
		global,
		posted,
		listeners,
		scrollTos,
		getStopped: () => stopped,
		FakeTiming,
		FakeLegacy,
	};
}

test('calledHooks returns early when navigation or NavigateEvent is missing', async () => {
	const { calledHooks } = await bundleCalledHooks();
	const fx = makeFixture();
	delete fx.global.NavigateEvent;
	calledHooks(fx.client);
	assert.equal(fx.port.onmessage, null);
});

test('calledHooks handles stop, token responses, scroll events, and back_forward restoration', async () => {
	const { calledHooks, captured } = await bundleCalledHooks();
	const fx = makeFixture({ type: 'back_forward', scroll: [12, 34] });
	calledHooks(fx.client);

	// Stop message invokes ownStop exactly once
	fx.port.onmessage({ data: { stop: true } });
	assert.equal(fx.getStopped(), 1);
	// Extra key does not trigger ownStop
	fx.port.onmessage({ data: { stop: true, extra: 1 } });
	assert.equal(fx.getStopped(), 1);
	// Non-object message is ignored
	fx.port.onmessage({ data: null });

	// Token ask/response round-trip
	const tokenPromise = captured.askToken('/stomp/k1/html/child');
	assert.equal(fx.posted[0].op, 'token');
	fx.port.onmessage({
		data: { token: { id: fx.posted[0].id, value: 'tok-abc' } },
	});
	assert.equal(await tokenPromise, 'tok-abc');

	// Scroll listener reports [scrollX, scrollY]
	const scrollEntry = fx.listeners.find((l) => l.name === 'scroll');
	assert.ok(scrollEntry);
	assert.equal(scrollEntry.opts.capture, true);
	assert.equal(scrollEntry.opts.passive, true);
	scrollEntry.fn();
	assert.deepEqual(fx.posted[1], { op: 'scroll', scroll: [15, 75] });

	// back_forward scroll restoration runs on next tick when readyState === 'complete'
	await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(fx.scrollTos, [[12, 34]]);
});

test('calledHooks hooks PerformanceNavigationTiming/PerformanceNavigation type and calledName', async () => {
	const { calledHooks, captured } = await bundleCalledHooks();
	const fx = makeFixture({
		type: 'reload',
		srcdocCalls: true,
		page: 'https://proxy.test/stomp/override.html',
	});
	calledHooks(fx.client);

	// srcdocCalls uses called.page for calledFrames
	assert.equal(captured.args.page, 'https://proxy.test/stomp/override.html');

	// calledName maps call page URL to entry URL
	assert.equal(
		fx.client.calledName('https://proxy.test/stomp/call.html?0'),
		'https://real.test/page',
	);
	assert.equal(fx.client.calledName('https://other.test/'), undefined);

	// Direct prototype match returns session type; subclass falls through to native
	assert.equal(new fx.FakeTiming().type, 'reload');
	class SubTiming extends fx.FakeTiming {}
	assert.equal(new SubTiming().type, 'native-timing');

	assert.equal(new fx.FakeLegacy().type, 1);
	class SubLegacy extends fx.FakeLegacy {}
	assert.equal(new SubLegacy().type, 99);
});
