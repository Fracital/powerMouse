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

test('extensions/serve covers backgroundPage, staticImports, serviceWorkerDocument, serveExtension, and extensionTransport', async () => {
	const filesMap = new Map();
	globalThis.__extServeTest = { filesMap };
	try {
		const [mod, { extensionURL }, { BACKGROUND_PAGE, serviceWorkerPage }] =
			await Promise.all([
				loadModule('src/server/extensions/serve.ts', {
					'./store': `
						export function mimeOf(p) {
							if (p.endsWith('.png')) return 'image/png';
							if (p.endsWith('.svg')) return 'image/svg+xml';
							if (p.endsWith('.json')) return 'application/json; charset=utf-8';
							if (p.endsWith('.js')) return 'text/javascript; charset=utf-8';
							if (p.endsWith('.html')) return 'text/html; charset=utf-8';
							return 'application/octet-stream';
						}
						export const files = {
							text: async (id, p) => globalThis.__extServeTest.filesMap.get(id + ':' + p) ?? null,
							bytes: async (id, p) => {
								const v = globalThis.__extServeTest.filesMap.get(id + ':' + p);
								if (v === undefined) return null;
								return v instanceof Uint8Array ? v : new TextEncoder().encode(v);
							},
						};
					`,
				}),
				loadModule('src/extensions/origin.ts'),
				loadModule('src/extensions/types.ts'),
			]);

		// backgroundPage escapes attribute characters and cleans paths.
		const bg = mod.backgroundPage(['a.js', 'sub/b&"<.js']);
		assert.ok(bg.includes('<script src="/a.js"></script>'));
		assert.ok(bg.includes('<script src="/sub/b&amp;&quot;&lt;.js"></script>'));

		// staticImports extracts literals & getURL, deduplicates, ignores dynamic calls.
		assert.deepEqual(
			mod.staticImports(`
				importScripts('lib.js', chrome.runtime.getURL('/root.js'), 'lib.js');
				importScripts(browser.runtime.getURL('b.js'));
				importScripts(dynamicName, 'skip.js');
			`),
			['lib.js', '/root.js', '/b.js'],
		);

		const extId = 'a'.repeat(32);
		const themeId = 'b'.repeat(32);
		const disabledId = 'c'.repeat(32);
		filesMap.set(`${extId}:sw.js`, `importScripts('dep.js');`);
		filesMap.set(`${extId}:popup.html`, '<h1>hi</h1>');
		filesMap.set(`${extId}:icon.png`, new Uint8Array([1, 2, 3]));
		filesMap.set(`${themeId}:frame.png`, new Uint8Array([4, 5]));
		filesMap.set(`${themeId}:evil.svg`, '<svg/>');

		const loadedExt = {
			record: {
				id: extId,
				enabled: true,
				manifest: {
					name: 'Ext',
					background: { scripts: ['bg.js'], service_worker: 'sw.js' },
				},
			},
			theme: false,
		};
		const loadedTheme = {
			record: {
				id: themeId,
				enabled: true,
				manifest: { name: 'Theme', theme: {} },
			},
			theme: true,
		};
		const loadedDisabled = {
			record: { id: disabledId, enabled: false, manifest: { name: 'Off' } },
			theme: false,
		};
		const regMap = new Map([
			[extId, loadedExt],
			[themeId, loadedTheme],
			[disabledId, loadedDisabled],
		]);
		const registry = {
			ready: async () => {},
			get: (id) => regMap.get(id),
			accessible: (_loaded, p) => p === 'icon.png',
		};

		// serviceWorkerDocument emits imported meta + preloads before worker script.
		const swDoc = await mod.serviceWorkerDocument(loadedExt);
		assert.ok(swDoc.includes('content="[&quot;dep.js&quot;]"'));
		assert.ok(
			swDoc.indexOf('<script src="/dep.js"></script>') <
				swDoc.indexOf('<script src="/sw.js"></script>'),
		);

		// serveExtension error and access cases.
		assert.equal(
			(
				await mod.serveExtension(
					registry,
					new URL('https://example.com/x'),
					'GET',
					[],
				)
			).status,
			404,
		);
		assert.equal(
			(
				await mod.serveExtension(
					registry,
					new URL(extensionURL(disabledId, 'x')),
					'GET',
					[],
				)
			).status,
			404,
		);
		assert.equal(
			(
				await mod.serveExtension(
					registry,
					new URL(extensionURL(extId, 'popup.html')),
					'POST',
					[],
				)
			).status,
			405,
		);
		assert.equal(
			(
				await mod.serveExtension(
					registry,
					new URL(extensionURL(extId, '%E0%A4%A')),
					'GET',
					[],
				)
			).status,
			404,
		);

		// Theme rejects SVG but allows PNG.
		assert.equal(
			(
				await mod.serveExtension(
					registry,
					new URL(extensionURL(themeId, 'evil.svg')),
					'GET',
					[],
				)
			).status,
			404,
		);
		assert.equal(
			(
				await mod.serveExtension(
					registry,
					new URL(extensionURL(themeId, 'frame.png')),
					'GET',
					[],
				)
			).status,
			200,
		);

		// Cross-origin blocked when not accessible; exposed headers added when accessible.
		const blocked = await mod.serveExtension(
			registry,
			new URL(extensionURL(extId, 'popup.html')),
			'GET',
			[['origin', 'https://evil.com']],
		);
		assert.equal(blocked.status, 404);
		const exposed = await mod.serveExtension(
			registry,
			new URL(extensionURL(extId, 'icon.png')),
			'GET',
			[['origin', 'https://page.example']],
		);
		assert.equal(exposed.status, 200);
		assert.ok(
			exposed.headers.some(
				([k, v]) => k === 'access-control-allow-origin' && v === '*',
			),
		);

		// HEAD returns empty body; generated background & SW pages return 200 HTML.
		const head = await mod.serveExtension(
			registry,
			new URL(extensionURL(extId, 'popup.html')),
			'HEAD',
			[],
		);
		assert.equal(head.status, 200);
		assert.equal(head.body, '');
		assert.equal(
			(
				await mod.serveExtension(
					registry,
					new URL(extensionURL(extId, BACKGROUND_PAGE)),
					'GET',
					[],
				)
			).status,
			200,
		);
		assert.equal(
			(
				await mod.serveExtension(
					registry,
					new URL(extensionURL(extId, serviceWorkerPage('sw.js'))),
					'GET',
					[],
				)
			).status,
			200,
		);
		assert.equal(
			(
				await mod.serveExtension(
					registry,
					new URL(extensionURL(extId, 'missing.js')),
					'GET',
					[],
				)
			).status,
			404,
		);

		// extensionTransport forwards non-extension traffic and rejects http/ws extension origins.
		let requeued = null;
		let innerReq = null;
		const inner = {
			ready: true,
			init: async () => {},
			requeue: (id, op) => {
				requeued = [id, op];
			},
			request: async (url) => {
				innerReq = url.href;
				return { status: 200, statusText: 'OK', headers: [], body: 'ok' };
			},
			connect: () => [() => {}, () => {}],
		};
		const wrapped = mod.extensionTransport(inner, registry);
		wrapped.requeue('r1', 'raise');
		assert.deepEqual(requeued, ['r1', 'raise']);
		assert.equal(
			(
				await wrapped.request(
					new URL('https://example.com/a'),
					'GET',
					undefined,
					[],
				)
			).status,
			200,
		);
		assert.equal(innerReq, 'https://example.com/a');
		await assert.rejects(
			() =>
				wrapped.request(
					new URL(`http://${new URL(extensionURL(extId, 'a')).hostname}/a`),
					'GET',
					undefined,
					[],
				),
			TypeError,
		);
		const wsErr = await new Promise((resolve) => {
			let errMsg = '';
			wrapped.connect(
				new URL(`wss://${new URL(extensionURL(extId, 'ws')).hostname}/ws`),
				[],
				{},
				() => {},
				() => {},
				(code) => resolve({ errMsg, code }),
				(msg) => {
					errMsg = msg;
				},
			);
		});
		assert.equal(wsErr.code, 1006);
		assert.match(wsErr.errMsg, /no WebSocket server/);
	} finally {
		delete globalThis.__extServeTest;
	}
});

test('extensions/fetchEvents covers workerOf, register, dispatch, pass-through, null-body status, error, and forget', async () => {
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
	globalThis.__extFetchTest = { stateMap };
	try {
		const [mod, { extensionURL }, { BACKGROUND_PAGE, serviceWorkerPage }] =
			await Promise.all([
				loadModule('src/server/extensions/fetchEvents.ts', {
					'./store': `export const extensionState = {
						async get(id, key) { return globalThis.__extFetchTest.stateMap.get(id + ':' + key); },
						async put(id, key, val) { globalThis.__extFetchTest.stateMap.set(id + ':' + key, val); },
					};`,
				}),
				loadModule('src/extensions/origin.ts'),
				loadModule('src/extensions/types.ts'),
			]);

		const id = 'd'.repeat(32);
		const noSwId = 'e'.repeat(32);
		const registry = {
			get: (extId) => {
				if (extId === id) {
					return {
						record: {
							id,
							enabled: true,
							manifest: { background: { service_worker: 'sw.js' } },
						},
					};
				}
				if (extId === noSwId) {
					return { record: { id: noSwId, enabled: true, manifest: {} } };
				}
				return undefined;
			},
		};

		// workerOf checks.
		const extBase = new URL(extensionURL(id, 'popup.html'));
		assert.equal(mod.workerOf(registry, extBase, true, null), id);
		assert.equal(
			mod.workerOf(
				registry,
				new URL(extensionURL(id, 'data.js')),
				false,
				extBase,
			),
			id,
		);
		assert.equal(
			mod.workerOf(
				registry,
				new URL(extensionURL(id, 'data.js')),
				false,
				new URL('https://evil.com/'),
			),
			null,
		);
		assert.equal(
			mod.workerOf(
				registry,
				new URL(extensionURL(id, BACKGROUND_PAGE)),
				true,
				null,
			),
			null,
		);
		assert.equal(
			mod.workerOf(
				registry,
				new URL(extensionURL(id, serviceWorkerPage('sw.js'))),
				true,
				null,
			),
			null,
		);
		assert.equal(
			mod.workerOf(
				registry,
				new URL(extensionURL(noSwId, 'a.html')),
				true,
				null,
			),
			null,
		);
		assert.equal(
			mod.workerOf(registry, new URL('https://example.com/a'), true, null),
			null,
		);

		const fe = new mod.FetchEvents();
		const req = {
			url: extensionURL(id, 'data.json'),
			method: 'GET',
			headers: [],
			body: null,
			mode: 'cors',
			credentials: 'same-origin',
			cache: 'default',
			redirect: 'follow',
			referrer: '',
			referrerPolicy: '',
			integrity: '',
			keepalive: false,
			destination: '',
		};

		// Unregistered returns null immediately.
		assert.equal(await fe.dispatch('ch', id, req, 'c1', 'c2'), null);

		// Register and handle take:false (pass-through -> null).
		await fe.register('ctx1', 'ch', id, true);
		const pPass = fe.dispatch('ch', id, req, 'c1', 'c2');
		const bus = [...channels.values()][0];
		bus.onPosted = null;
		const lastMsg = (idRef) => ({ t: 'fetch-r', id: idRef });
		// Re-test with handler attached before dispatch.
		bus.onPosted = (msg) => {
			bus.emit({ ...lastMsg(msg.id), ctx: 'ctx1', take: false });
		};
		const pPass2 = fe.dispatch('ch', id, req, 'c1', 'c2');
		assert.equal(await pPass2, null);

		// Handle take:true with 200 body; ignore wrong ctx response.
		bus.onPosted = (msg) => {
			bus.emit({ ...lastMsg(msg.id), ctx: 'ctx1', take: true });
			bus.emit({
				...lastMsg(msg.id),
				ctx: 'other',
				take: false,
				answer: { status: 500, statusText: '', headers: [], body: null },
			});
			bus.emit({
				...lastMsg(msg.id),
				ctx: 'ctx1',
				take: false,
				answer: {
					status: 200,
					statusText: 'OK',
					headers: [['x-ok', '1']],
					body: new TextEncoder().encode('hello').buffer,
				},
			});
		};
		const res = await fe.dispatch('ch', id, req, 'c1', 'c2');
		assert.equal(res?.status, 200);
		assert.equal(res?.headers.get('x-ok'), '1');
		assert.equal(await res?.text(), 'hello');

		// Null-body status 204.
		bus.onPosted = (msg) => {
			bus.emit({ ...lastMsg(msg.id), ctx: 'ctx1', take: true });
			bus.emit({
				...lastMsg(msg.id),
				ctx: 'ctx1',
				take: false,
				answer: {
					status: 204,
					statusText: '',
					headers: [],
					body: new ArrayBuffer(4),
				},
			});
		};
		const res204 = await fe.dispatch('ch', id, req, 'c1', 'c2');
		assert.equal(res204?.status, 204);
		assert.equal(res204?.body, null);

		// Status 0 produces network error response.
		bus.onPosted = (msg) => {
			bus.emit({ ...lastMsg(msg.id), ctx: 'ctx1', take: true });
			bus.emit({
				...lastMsg(msg.id),
				ctx: 'ctx1',
				take: false,
				answer: { status: 0, statusText: '', headers: [], body: null },
			});
		};
		const resErr = await fe.dispatch('ch', id, req, 'c1', 'c2');
		assert.equal(resErr?.type, 'error');

		// forget closes channel and resolves pending untaken requests with null.
		fe.forget(id);
		assert.equal(await pPass, null);
		assert.equal(bus.closed, true);
		assert.equal(await fe.dispatch('ch', id, req, 'c1', 'c2'), null);
	} finally {
		globalThis.BroadcastChannel = prevBC;
		delete globalThis.__extFetchTest;
	}
});
