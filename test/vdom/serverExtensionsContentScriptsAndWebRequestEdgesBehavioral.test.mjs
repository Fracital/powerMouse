import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath, stubs = {}) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const plugin = {
		name: 'stub-loader',
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (Object.prototype.hasOwnProperty.call(stubs, args.path)) {
					return { path: args.path, namespace: 'stub' };
				}
				return null;
			});
			build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
				contents: stubs[args.path],
				loader: 'js',
			}));
		},
	};
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [plugin],
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

test('extensions/contentScripts covers shellOf, entryRoute, documentToken, and documentShell edge paths', async () => {
	const prevSelf = globalThis.self;
	globalThis.self = {
		registration: { scope: 'https://proxy.example/stomp/' },
	};
	const stateMap = new Map();
	globalThis.__extCsTest = { stateMap };
	try {
		const [mod, { extensionURL }, { RUNTIME_GLOBAL, serviceWorkerPage }] =
			await Promise.all([
				loadModule('src/server/extensions/contentScripts.ts', {
					'./store': `
						export const mimeOf = () => 'application/octet-stream';
						export const extensionState = {
							async get(id, key) { return globalThis.__extCsTest.stateMap.get(id + ':' + key); },
							async put(id, key, val) { globalThis.__extCsTest.stateMap.set(id + ':' + key, val); },
						};
						export const scriptCache = (id) => 'scripts:' + id;
					`,
				}),
				loadModule('src/extensions/origin.ts'),
				loadModule('src/extensions/types.ts'),
			]);

		// shellOf markup format.
		const sh = mod.shellOf({
			runtime: '/rt.js',
			json: '{"ok":true}',
			routes: ['/e1.js', '/e2.js'],
		});
		const html = sh.head(' async', ' nonce="n"');
		assert.ok(html.includes('<script async src="/rt.js"></script>'));
		assert.ok(
			html.includes(
				`<script nonce="n">self.${RUNTIME_GLOBAL}?.prepare({"ok":true});</script>`,
			),
		);
		assert.ok(
			html.includes(
				'<script async src="/e1.js"></script><script async src="/e2.js"></script>',
			),
		);

		// documentToken returns stable 36-char hex HMAC per (id, client).
		const tok1 = await mod.documentToken('extA', 'client1');
		const tok2 = await mod.documentToken('extA', 'client1');
		const tok3 = await mod.documentToken('extA', 'client2');
		assert.match(tok1, /^[0-9a-f]{36}$/);
		assert.equal(tok1, tok2);
		assert.notEqual(tok1, tok3);

		const extId = 'a'.repeat(32);
		const loaded = {
			record: {
				id: extId,
				generation: 3,
				enabled: true,
				manifest: {
					name: 'Demo',
					background: { service_worker: 'sw.js', type: 'module' },
				},
			},
			theme: false,
		};
		const entry = {
			key: 'k1',
			matches: ['https://example.com/*'],
			excludeMatches: [],
			includeGlobs: [],
			excludeGlobs: [],
			allFrames: false,
			runAt: 'document_idle',
			world: 'ISOLATED',
			js: ['content.js'],
			css: [],
			local: false,
		};
		const deps = {
			runtime: '/stomp/rt.js',
			rewriteCSS: (css) => css,
			access: '$s$j',
		};

		// entryRoute format.
		assert.match(
			mod.entryRoute('/stomp/id/', loaded, entry),
			/\/stomp\/id\/.*\/3\/k1\.js$/,
		);

		// No extensions and non-store URL -> null.
		const emptyReg = { any: false, ready: async () => {} };
		assert.equal(
			await mod.documentShell(
				emptyReg,
				{
					url: 'https://example.com/',
					client: 'c1',
					top: true,
					directory: '/d/',
				},
				deps,
			),
			null,
		);

		// Store page gets store token even when no extensions installed.
		const storeShell = await mod.documentShell(
			emptyReg,
			{
				url: 'https://chromewebstore.google.com/detail/x',
				client: 'c1',
				navigationClient: 'nav1',
				top: true,
				directory: '/d/',
			},
			deps,
		);
		assert.ok(storeShell);
		assert.ok(storeShell.parts.json.includes('"changes"'));
		assert.equal(storeShell.parts.routes.length, 0);

		const activeReg = {
			any: true,
			ready: async () => {},
			get: (id) => (id === extId ? loaded : undefined),
			enabled: () => [loaded],
			entriesOf: () => [entry],
			reaches: () => false,
			siteGranted: () => false,
			tabOfClient: () => 1,
			shipped: () => ({
				id: extId,
				name: 'Demo<script>\u2028\u2029',
				version: '1.0',
			}),
		};

		// Non-http(s) URL -> null.
		assert.equal(
			await mod.documentShell(
				activeReg,
				{ url: 'about:blank', client: 'c1', top: true, directory: '/d/' },
				deps,
			),
			null,
		);

		// Subframe skipped when allFrames=false.
		assert.equal(
			await mod.documentShell(
				activeReg,
				{
					url: 'https://example.com/',
					client: 'c1',
					top: false,
					directory: '/d/',
				},
				deps,
			),
			null,
		);

		// Matching top frame escapes payload chars and marks blocked:true.
		const docShell = await mod.documentShell(
			activeReg,
			{
				url: 'https://example.com/',
				client: 'c1',
				top: true,
				directory: '/d/',
			},
			deps,
		);
		assert.ok(docShell);
		assert.equal(docShell.parts.routes.length, 1);
		assert.ok(docShell.parts.json.includes('\\u003cscript>\\u2028\\u2029'));
		assert.ok(docShell.parts.json.includes('"blocked":true'));

		// Extension service worker page sets kind='background' and serviceWorker metadata.
		const swShell = await mod.documentShell(
			activeReg,
			{
				url: extensionURL(extId, serviceWorkerPage('sw.js')),
				client: 'c2',
				top: true,
				directory: '/d/',
			},
			deps,
		);
		assert.ok(swShell);
		assert.ok(swShell.parts.json.includes('"kind":"background"'));
		assert.ok(swShell.parts.json.includes('"module":true'));
	} finally {
		globalThis.self = prevSelf;
		delete globalThis.__extCsTest;
	}
});

test('extensions/webRequest covers webRequestType, filtering, extra headers, verdict merging, and forget', async () => {
	const channels = new Map();
	class FakeBroadcastChannel {
		constructor(name) {
			this.name = name;
			this.onmessage = null;
			this.closed = false;
			channels.set(name, this);
		}
		postMessage(data) {
			this.onPosted?.(data);
		}
		close() {
			this.closed = true;
		}
		emit(data) {
			this.onmessage?.({ data });
		}
	}
	const prevBC = globalThis.BroadcastChannel;
	globalThis.BroadcastChannel = FakeBroadcastChannel;
	const stateMap = new Map();
	globalThis.__extWrTest = { stateMap };
	try {
		const mod = await loadModule('src/server/extensions/webRequest.ts', {
			'./store': `export const extensionState = {
				async get(id, key) { return globalThis.__extWrTest.stateMap.get(id + ':' + key); },
				async put(id, key, val) { globalThis.__extWrTest.stateMap.set(id + ':' + key, val); },
			};`,
		});

		// webRequestType mapping.
		assert.equal(mod.webRequestType('document', true, true), 'main_frame');
		assert.equal(mod.webRequestType('document', true, false), 'sub_frame');
		assert.equal(mod.webRequestType('iframe', false, false), 'sub_frame');
		assert.equal(mod.webRequestType('style', false, false), 'stylesheet');
		assert.equal(mod.webRequestType('script', false, false), 'script');
		assert.equal(mod.webRequestType('worker', false, false), 'other');
		assert.equal(mod.webRequestType('image', false, false), 'image');
		assert.equal(mod.webRequestType('font', false, false), 'font');
		assert.equal(mod.webRequestType('embed', false, false), 'object');
		assert.equal(mod.webRequestType('video', false, false), 'media');
		assert.equal(mod.webRequestType('report', false, false), 'csp_report');
		assert.equal(mod.webRequestType('websocket', false, false), 'websocket');
		assert.equal(mod.webRequestType('', false, false), 'xmlhttprequest');
		assert.equal(mod.webRequestType('', true, true), 'main_frame');
		assert.equal(mod.webRequestType('unknown', false, false), 'other');

		const wr = new mod.WebRequests();
		assert.equal(wr.any, false);
		assert.equal(wr.completes, false);

		const ext1 = 'a'.repeat(32);
		const ext2 = 'b'.repeat(32);
		await wr.register(
			'ctx1',
			'ch',
			ext1,
			[
				{
					event: 'onBeforeRequest',
					urls: ['https://example.com/*'],
					types: ['xmlhttprequest'],
					blocking: true,
					extra: ['requestHeaders'],
				},
				{
					event: 'onCompleted',
					urls: ['<all_urls>'],
					blocking: false,
				},
			],
			true,
		);
		assert.equal(wr.any, true);
		assert.equal(wr.completes, true);

		// Web Store requests are never dispatched.
		assert.equal(
			await wr.dispatch(
				'ch',
				'onBeforeRequest',
				{
					url: 'https://chromewebstore.google.com/detail/x',
					type: 'xmlhttprequest',
					tabId: 1,
					initiator: 'https://chromewebstore.google.com',
				},
				() => true,
			),
			null,
		);

		// Register second blocking listener that returns redirectUrl; first returns headers + cancel.
		await wr.register(
			'ctx2',
			'ch',
			ext2,
			[
				{
					event: 'onBeforeRequest',
					urls: ['https://example.com/*'],
					blocking: true,
				},
			],
			true,
		);

		const bus1 = channels.get(
			[...channels.keys()].find((k) => k.endsWith(`|${ext1}`)),
		);
		const seen = [];
		const attachHandlers = () => {
			for (const [name, bus] of channels) {
				if (name.endsWith(`|${ext1}`)) {
					bus.onPosted = (msg) => {
						seen.push(msg);
						bus.emit({
							t: 'wr-reply',
							id: msg.id,
							verdict: {
								cancel: true,
								requestHeaders: [{ name: 'x-1', value: '1' }],
							},
						});
					};
				} else if (name.endsWith(`|${ext2}`)) {
					bus.onPosted = (msg) => {
						seen.push(msg);
						bus.emit({
							t: 'wr-reply',
							id: msg.id,
							verdict: { redirectUrl: 'https://redir.example/' },
						});
					};
				}
			}
		};
		assert.equal(bus1, undefined);
		// Dispatch once to create channels, then reply asynchronously.
		const verdictPromise = wr.dispatch(
			'ch',
			'onBeforeRequest',
			{
				url: 'https://example.com/api',
				type: 'xmlhttprequest',
				tabId: 1,
				client: 'c1',
				requestHeaders: [{ name: 'accept', value: '*/*' }],
				responseHeaders: [{ name: 'server', value: 'x' }],
			},
			() => true,
		);
		// Wait briefly? No, channels are created synchronously inside dispatch before waiting.
		attachHandlers();
		// Actually postMessage already fired before attachHandlers; resolve via forget on first run, then test merged verdict with handlers attached.
		wr.forget(ext1);
		wr.forget(ext2);
		assert.equal(await verdictPromise, null);

		// Re-register with existing closed channels replaced and attach handlers via FakeBroadcastChannel prototype hook.
		const origPost = FakeBroadcastChannel.prototype.postMessage;
		FakeBroadcastChannel.prototype.postMessage = function (msg) {
			seen.push(msg);
			if (this.name.endsWith(`|${ext1}`)) {
				queueMicrotask(() =>
					this.emit({
						t: 'wr-reply',
						id: msg.id,
						verdict: {
							cancel: true,
							requestHeaders: [{ name: 'x-1', value: '1' }],
						},
					}),
				);
			} else if (this.name.endsWith(`|${ext2}`)) {
				queueMicrotask(() =>
					this.emit({
						t: 'wr-reply',
						id: msg.id,
						verdict: { redirectUrl: 'https://redir.example/' },
					}),
				);
			}
		};
		try {
			await wr.register(
				'ctx1',
				'ch',
				ext1,
				[
					{
						event: 'onBeforeRequest',
						urls: ['https://example.com/*'],
						blocking: true,
						extra: ['requestHeaders'],
					},
				],
				true,
			);
			await wr.register(
				'ctx2',
				'ch',
				ext2,
				[
					{
						event: 'onBeforeRequest',
						urls: ['https://example.com/*'],
						blocking: true,
					},
				],
				true,
			);
			seen.length = 0;
			const merged = await wr.dispatch(
				'ch',
				'onBeforeRequest',
				{
					url: 'https://example.com/api',
					type: 'xmlhttprequest',
					tabId: 1,
					client: 'c1',
					requestHeaders: [{ name: 'accept', value: '*/*' }],
					responseHeaders: [{ name: 'server', value: 'x' }],
				},
				() => true,
			);
			assert.deepEqual(merged, { cancel: true });
			const msg1 = seen.find((m) => m.context === 'ctx1');
			const msg2 = seen.find((m) => m.context === 'ctx2');
			assert.ok(msg1.details.requestHeaders);
			assert.equal(msg1.details.responseHeaders, undefined);
			assert.equal(msg1.details.client, undefined);
			assert.equal(msg2.details.requestHeaders, undefined);
		} finally {
			FakeBroadcastChannel.prototype.postMessage = origPost;
		}
	} finally {
		globalThis.BroadcastChannel = prevBC;
		delete globalThis.__extWrTest;
	}
});
