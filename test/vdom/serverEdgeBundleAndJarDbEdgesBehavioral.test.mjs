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

function makeFakePort() {
	const listeners = new Map();
	const sent = [];
	let closed = false;
	let started = false;
	const port = {
		sent,
		get closed() {
			return closed;
		},
		get started() {
			return started;
		},
		start() {
			started = true;
		},
		close() {
			closed = true;
		},
		postMessage(msg) {
			if (closed) throw new Error('port closed');
			sent.push(msg);
		},
		addEventListener(type, fn, opts) {
			let list = listeners.get(type);
			if (!list) {
				list = new Set();
				listeners.set(type, list);
			}
			list.add(fn);
			if (opts && opts.signal) {
				opts.signal.addEventListener('abort', () => {
					list.delete(fn);
				});
			}
		},
		deliver(data) {
			const list = listeners.get('message');
			if (!list) return;
			for (const fn of list) fn({ data });
		},
	};
	return port;
}

test('edgeBundle helpers handle cache URLs, cookie scoping, BareResponse, and SSR bootstrap edges', async () => {
	const mod = await loadModule('src/server/edgeBundle.ts');

	// normalizeCacheUrl fast path, hash stripping, fallback, and rejections.
	assert.deepEqual(mod.normalizeCacheUrl('https://example.com/app.js#v1'), {
		key: 'https://example.com\0https://example.com/app.js',
		origin: 'https://example.com',
		href: 'https://example.com/app.js',
	});
	assert.deepEqual(
		mod.normalizeCacheUrl('https://example.com/a/../b%20c#frag'),
		{
			key: 'https://example.com\0https://example.com/b%20c',
			origin: 'https://example.com',
			href: 'https://example.com/b%20c',
		},
	);
	assert.equal(mod.normalizeCacheUrl('ftp://example.com/file'), null);
	assert.equal(mod.normalizeCacheUrl('not a url'), null);

	// applyBundledEntrySetCookies strips Set-Cookie and scopes cross-site partitionKey.
	const recorded = [];
	const cookies = {
		get: async () => '',
		set: async (header, url, from, partitionKey, crossSite) => {
			recorded.push({
				header,
				href: url.href,
				from,
				partitionKey,
				crossSite,
			});
		},
	};
	const publicSuffix = () => 'com';
	const topUrl = new URL('https://top.example.com/page');
	const crossEntry = {
		entryType: 0,
		status: 200,
		finalUrl: 'https://cdn.other.net/script.js',
		contentType: 'text/javascript',
		headers: [
			['Set-Cookie', 'a=1; Path=/'],
			['set-cookie', ''],
			['content-type', 'text/javascript'],
		],
		payload: new Uint8Array(),
	};
	const rest = await mod.applyBundledEntrySetCookies(
		crossEntry,
		topUrl,
		cookies,
		(host) => (host.endsWith('.net') ? 'net' : 'com'),
		true,
	);
	assert.deepEqual(rest, [['content-type', 'text/javascript']]);
	assert.deepEqual(recorded, [
		{
			header: 'a=1; Path=/',
			href: 'https://cdn.other.net/script.js',
			from: 'http',
			partitionKey: 'example.com',
			crossSite: true,
		},
	]);

	// allowCookies=false still strips Set-Cookie without calling set.
	recorded.length = 0;
	const restDisabled = await mod.applyBundledEntrySetCookies(
		crossEntry,
		topUrl,
		cookies,
		publicSuffix,
		false,
	);
	assert.deepEqual(restDisabled, [['content-type', 'text/javascript']]);
	assert.equal(recorded.length, 0);

	// buildBareResponseFromEntry clamps status, appends content-type once, omits body on HEAD/204/304.
	const payload = new TextEncoder().encode('hello');
	const okRes = mod.buildBareResponseFromEntry({
		entryType: 0,
		status: 999,
		finalUrl: 'https://example.com/hi',
		origin: 'https://example.com',
		contentType: 'text/plain',
		headers: [['x-test', '1']],
		payload,
		storedAt: 0,
	});
	assert.equal(okRes.status, 200);
	assert.equal(okRes.url, 'https://example.com/hi');
	assert.equal(okRes.headers.get('content-type'), 'text/plain');
	assert.equal(await okRes.text(), 'hello');

	const headRes = mod.buildBareResponseFromEntry(
		{
			entryType: 0,
			status: 200,
			finalUrl: 'https://example.com/hi',
			origin: 'https://example.com',
			contentType: 'text/plain',
			headers: [['Content-Type', 'text/html']],
			payload,
			storedAt: 0,
		},
		'HEAD',
	);
	assert.equal(headRes.body, null);
	assert.deepEqual(headRes.rawHeaders, [['Content-Type', 'text/html']]);

	const emptyRes = mod.buildBareResponseFromEntry({
		entryType: 0,
		status: 204,
		finalUrl: 'https://example.com/empty',
		origin: 'https://example.com',
		contentType: '',
		headers: [],
		payload,
		storedAt: 0,
	});
	assert.equal(emptyRes.status, 204);
	assert.equal(emptyRes.body, null);

	// swCanHydrateSsrState rejects unserializable/active heap state.
	assert.equal(mod.swCanHydrateSsrState(null), true);
	assert.equal(
		mod.swCanHydrateSsrState({
			globals: { A: 1 },
			heap: { globals: { A: 1 }, objects: [{ k: 'obj' }] },
		}),
		true,
	);
	assert.equal(mod.swCanHydrateSsrState({ pendingTimers: [1] }), false);
	assert.equal(
		mod.swCanHydrateSsrState({ heap: { domListeners: [{}] } }),
		false,
	);
	assert.equal(mod.swCanHydrateSsrState({ heap: { timers: [{}] } }), false);
	assert.equal(
		mod.swCanHydrateSsrState({ heap: { fnSources: { a: '1' } } }),
		false,
	);
	assert.equal(
		mod.swCanHydrateSsrState({ heap: { objects: [{ k: 'closure' }] } }),
		false,
	);
	assert.equal(
		mod.swCanHydrateSsrState({
			globals: { A: 1 },
			heap: { globals: { MISSING: 1 } },
		}),
		false,
	);

	// injectSwSsrHydrationBootstrap neutralizes scripts, escapes JSON, sanitizes nonce, and picks insertion point.
	const html =
		'<!doctype html><html><head><title>T</title></head><body>' +
		'<script src="/done.js"></script>' +
		'<script type="application/json">{"x":1}</script>' +
		'<script>window.GLOBAL_ENV = {ok:true};</script>' +
		'</body></html>';
	const injected = mod.injectSwSsrHydrationBootstrap(
		html,
		{
			globals: { title: '</script>&\u2028\u2029' },
			storage: { localStorage: { k: 'v' }, sessionStorage: { s: '1' } },
			cookies: ['c=1'],
			executedScripts: ['url:https://example.com/done.js'],
		},
		'https://example.com/page',
		'abc"<>&def',
	);
	assert.ok(injected.includes('nonce="abcdef"'));
	assert.ok(injected.includes('\\u003c/script\\u003e\\u0026\\u2028\\u2029'));
	assert.ok(
		injected.includes(
			'<script type="x-stomp-executed" src="/done.js"></script>',
		),
	);
	assert.ok(
		injected.includes('<script type="application/json">{"x":1}</script>'),
	);
	assert.ok(
		injected.includes('<script>window.GLOBAL_ENV = {ok:true};</script>'),
	);
	assert.ok(
		injected.indexOf('data-stomp-ssr-bootstrap="1"') <
			injected.indexOf('<title>T</title>'),
	);

	// Falls back to <html> or prepend when <head> is absent.
	const noHead = mod.injectSwSsrHydrationBootstrap(
		'<html><body></body></html>',
		{
			globals: { x: 1 },
		},
	);
	assert.ok(noHead.startsWith('<html><script data-stomp-ssr-bootstrap="1">'));
	const fragment = mod.injectSwSsrHydrationBootstrap('<div>hi</div>', {
		globals: { x: 1 },
	});
	assert.ok(fragment.startsWith('<script data-stomp-ssr-bootstrap="1">'));
	assert.ok(fragment.endsWith('<div>hi</div>'));
});

test('RemoteJar handles queueing, all JarDB ops, onChanged, port eviction, and failover', async () => {
	const mod = await loadModule('src/server/jarDB.ts');
	assert.equal(mod.JAR_DATABASE, 'stompCookies');
	assert.equal(mod.JAR_STORE, 'cookies');
	assert.equal(mod.PERMISSIONS_DATABASE, 'stompPermissions');
	assert.equal(mod.DEVICE_GRANTS_DATABASE, 'stompDeviceGrants');
	assert.equal(mod.PASSKEYS_DATABASE, 'stompPasskeys');
	assert.equal(mod.HSTS_DATABASE, 'stompHsts');
	assert.equal(typeof mod.JAR_CHECK_MS, 'number');

	// Override setTimeout locally so failover check fires immediately.
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = (fn, _ms, ...args) => realSetTimeout(fn, 0, ...args);

	try {
		const jar = new mod.RemoteJar();
		const changed = [];
		jar.onChanged = (d) => changed.push(d);

		// Queued before bind() is replayed once a port binds.
		const pGet = jar.get('cookies', 'k1');
		const port1 = makeFakePort();
		jar.bind({ port: port1, alive: async () => true });
		assert.equal(port1.started, true);
		assert.equal(port1.sent.length, 1);
		assert.equal(port1.sent[0].op, 'get');
		assert.deepEqual(port1.sent[0].args, ['cookies', 'k1']);

		// Non-object / null / unknown id messages are ignored.
		port1.deliver(null);
		port1.deliver('noise');
		port1.deliver({ jar: 999, result: 'ignored' });
		port1.deliver({ jarChanged: 'example.com' });
		assert.deepEqual(changed, ['example.com']);

		port1.deliver({ jar: port1.sent[0].jar, result: 'val1' });
		assert.equal(await pGet, 'val1');

		jar.changed('other.org');
		assert.deepEqual(port1.sent[1], { jarChanged: 'other.org' });

		// All remaining JarDB operations and error rejection.
		const ops = [
			[
				jar.getAllFromIndex('cookies', 'domain', 'a.com'),
				'getAllFromIndex',
				['cookies', 'domain', 'a.com'],
			],
			[jar.getAll('cookies'), 'getAll', ['cookies']],
			[jar.getAllKeys('cookies'), 'getAllKeys', ['cookies']],
			[jar.put('cookies', { v: 1 }), 'put', ['cookies', { v: 1 }]],
			[jar.put('cookies', { v: 2 }, 'k2'), 'put', ['cookies', { v: 2 }, 'k2']],
			[jar.delete('cookies', 'k2'), 'delete', ['cookies', 'k2']],
			[jar.clear('cookies'), 'clear', ['cookies']],
		];
		for (let i = 0; i < ops.length; i++) {
			const [promise, opName, args] = ops[i];
			const sent = port1.sent[2 + i];
			assert.equal(sent.op, opName);
			assert.deepEqual(sent.args, args);
			if (opName === 'clear') {
				port1.deliver({ jar: sent.jar, error: 'boom' });
				await assert.rejects(promise, /boom/);
			} else {
				port1.deliver({ jar: sent.jar, result: 'ok' });
				assert.equal(await promise, 'ok');
			}
		}

		// Failover: when newest port reports alive()=false, pending call retries on live older port.
		const portDead = makeFakePort();
		jar.bind({ port: portDead, alive: async () => false });
		const pFailover = jar.get('cookies', 'after-dead');
		await new Promise((r) => realSetTimeout(r, 10));
		const retried = port1.sent.find(
			(m) => m.op === 'get' && m.args?.[1] === 'after-dead',
		);
		assert.ok(retried, 'expected retry on live port1');
		assert.equal(portDead.closed, true);
		port1.deliver({ jar: retried.jar, result: 'recovered' });
		assert.equal(await pFailover, 'recovered');

		// Binding more than 16 ports evicts and closes the oldest port.
		const oldest = makeFakePort();
		jar.bind({ port: oldest, alive: async () => true });
		for (let i = 0; i < 16; i++) {
			jar.bind({ port: makeFakePort(), alive: async () => true });
		}
		assert.equal(oldest.closed, true);
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}
});
