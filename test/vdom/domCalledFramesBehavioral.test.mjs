import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { calledFrames } from './src/inject/dom/calledFrames.ts';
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
				name: 'called-frames-stubs',
				setup(build) {
					const stubs = [
						[/\.\.\/\.\.\/routeURL$/, 'routeURL'],
						[/\.\.\/modules\/Proxy$/, 'Proxy'],
						[/\.\.\/modules\/Unroute$/, 'Unroute'],
						[/\.\/Client$/, 'Client'],
						[/\.\/freshContext$/, 'freshContext'],
						[/\.\/modules\/DOMHooks$/, 'DOMHooks'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							routeURL: `export function proxyOrigins() { return []; }`,
							Proxy: `export default class ProxyModule {}`,
							Unroute: `export function scopePrefix() { return 'https://proxy.test/stomp/'; }`,
							Client: `export function addDocumentOpenListener() {}`,
							freshContext: `export function frameWindow(el) { return el?._win ?? null; }`,
							DOMHooks: `export const nativeElement = { setAttribute() {}, removeAttribute() {}, getAttribute() { return null; } };`,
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

test('calledFrames installs callFrame/callPending/callPageWindow and assigns numbered call page src', async () => {
	const { calledFrames } = await loadModule();

	class FakeNode extends EventTarget {
		get isConnected() {
			return true;
		}
		getRootNode() {
			return this;
		}
	}
	class FakeElement extends FakeNode {
		attachShadow() {
			return new FakeShadowRoot();
		}
	}
	class FakeShadowRoot extends FakeNode {}
	class FakeDocument extends FakeNode {
		get readyState() {
			return 'complete';
		}
		querySelectorAll() {
			return [];
		}
		createElement() {
			return {
				style: { cssText: '' },
				setAttribute() {},
				remove() {},
			};
		}
		get body() {
			return { appendChild() {} };
		}
	}
	class FakeMessagePort extends EventTarget {
		postMessage() {}
		start() {}
		close() {}
	}
	class FakeEvent extends Event {
		get target() {
			return this._target ?? null;
		}
	}
	class FakeCustomEvent extends FakeEvent {
		get detail() {
			return this._detail;
		}
	}

	const proxyModule = {
		wrapFunction: (native, wrap) =>
			function (...args) {
				return wrap(native, this, args);
			},
	};
	let uuidSeq = 0;
	const g = Object.assign(new EventTarget(), {
		document: new FakeDocument(),
		Document: FakeDocument,
		Node: FakeNode,
		Element: FakeElement,
		ShadowRoot: FakeShadowRoot,
		EventTarget,
		CustomEvent: FakeCustomEvent,
		MessageChannel,
		MessagePort: FakeMessagePort,
		FormData,
		Response,
		URLSearchParams,
		URL,
		Reflect,
		File: class FakeFile {},
		Event: FakeEvent,
		crypto: { randomUUID: () => `uuid-${++uuidSeq}` },
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		postMessage() {},
		addEventListener() {},
	});

	const tokenRequests = [];
	const client = {
		global: g,
		config: {},
		getModule: () => proxyModule,
	};

	calledFrames(
		client,
		'https://proxy.test/stomp/call.html?1',
		'https://proxy.test/stomp/tab1/html/page',
		async (routed) => {
			tokenRequests.push(routed);
			return `tok-${tokenRequests.length}`;
		},
	);

	assert.equal(typeof client.callFrame, 'function');
	assert.equal(typeof client.callPending, 'function');
	assert.equal(typeof client.callPageWindow, 'function');

	// Non-routed URL or frame element without parent is handled cleanly
	const frame = {
		nodeName: 'IFRAME',
		isConnected: true,
		src: '',
		_win: {},
		getAttribute() {
			return null;
		},
		setAttribute(k, v) {
			this[k] = v;
		},
	};
	assert.equal(client.callPending(frame, null), false);
	assert.equal(client.callPageWindow(frame._win), false);

	// Non-IFRAME element returns false
	assert.equal(
		client.callFrame(
			{ nodeName: 'DIV' },
			'https://example.test/child',
			'https://proxy.test/stomp/tab1/html/child',
		),
		false,
	);

	// callFrame returns true for a valid scope route and requests a token
	const returned = client.callFrame(
		frame,
		'https://example.test/child',
		'https://proxy.test/stomp/tab1/html/child',
	);
	assert.equal(returned, 'https://proxy.test/stomp/call.html?2');
	assert.equal(client.callPending(frame, null), true);
	assert.deepEqual(tokenRequests, ['https://proxy.test/stomp/tab1/html/child']);

	// Non-scope route returns false and clears pending state
	const rejected = client.callFrame(
		frame,
		'https://evil.test/x',
		'https://evil.test/stomp/tab1/html/x',
	);
	assert.equal(rejected, false);
	assert.equal(client.callPending(frame, null), false);
});
