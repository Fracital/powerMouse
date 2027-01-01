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

function makePoolPort() {
	const listeners = new Map();
	const sent = [];
	let closed = false;
	return {
		sent,
		get closed() {
			return closed;
		},
		start() {},
		close() {
			if (closed) return;
			closed = true;
			const list = listeners.get('close');
			if (list) for (const fn of [...list]) fn({});
		},
		postMessage(data, _transfer) {
			if (closed) throw new Error('port closed');
			sent.push(data);
		},
		addEventListener(type, fn, opts) {
			let list = listeners.get(type);
			if (!list) {
				list = new Set();
				listeners.set(type, list);
			}
			list.add(fn);
			if (opts && opts.signal) {
				opts.signal.addEventListener('abort', () => list.delete(fn));
			}
		},
		deliver(data) {
			const list = listeners.get('message');
			if (list) for (const fn of [...list]) fn({ data });
		},
	};
}

function makeGrantPort() {
	const posted = [];
	let closed = false;
	return {
		posted,
		onmessage: null,
		get closed() {
			return closed;
		},
		close() {
			closed = true;
		},
		postMessage(msg) {
			if (closed) throw new Error('closed');
			posted.push(msg);
		},
		emit(data) {
			this.onmessage?.({ data });
		},
	};
}

test('RewritePool handles ready waiters, load balancing, SJF queue, inline fallback, packInline, buildEngine, and timeout', async () => {
	const [{ RewritePool }, { REWRITE_READY, REWRITE_RPC }] = await Promise.all([
		loadModule('src/server/rewritePool.ts'),
		loadModule('src/rewriteMessages.ts'),
	]);

	const makeUrl = (href) => ({
		toString: () => href,
		directory: '/stomp/id/',
		codec: { key: 'xor' },
		mark: 'm1',
	});

	// Empty pool: waitReady returns false immediately.
	const empty = new RewritePool([], 50);
	assert.equal(empty.live, false);
	assert.equal(await empty.waitReady(50), false);

	// Pool starts not live; waitReady(0) returns false; becomes true on REWRITE_READY.
	const p1 = makePoolPort();
	const p2 = makePoolPort();
	const pool = new RewritePool([p1, p2], 200);
	assert.equal(pool.live, false);
	assert.equal(await pool.waitReady(0), false);
	const readyPromise = pool.waitReady(200);
	p1.deliver({ [REWRITE_READY]: true });
	assert.equal(await readyPromise, true);
	assert.equal(pool.live, true);
	assert.equal(await pool.waitReady(200), true);
	p2.deliver({ [REWRITE_READY]: true });

	const reply = (port, msg, result) => {
		port.deliver({
			[REWRITE_RPC]: {
				$type: 'response',
				$token: msg[REWRITE_RPC].$token,
				$data: result,
			},
		});
	};

	// rewriteBytes small <= 64KB skips handOver when no worker is idle.
	let handedOver = 0;
	const bigCss = 'a'.repeat(70_000);
	const cssHold = pool.rewriteCSS(
		bigCss,
		makeUrl('https://a.example/1.css'),
		{},
	);
	const cssHold2 = pool.rewriteCSS(
		bigCss,
		makeUrl('https://a.example/2.css'),
		{},
	);
	assert.equal(p1.sent.length, 1);
	assert.equal(p2.sent.length, 1);
	const smallBody = {
		size: 1024,
		handOver() {
			handedOver++;
			return new Uint8Array(1024).buffer;
		},
	};
	assert.equal(
		await pool.rewriteBytes(
			smallBody,
			makeUrl('https://a.example/s.js'),
			{},
			'generic',
		),
		null,
	);
	assert.equal(handedOver, 0);
	assert.equal(
		await pool.rewriteCSS('body{}', makeUrl('https://a.example/s.css'), {}),
		null,
	);

	// Large queued CSS jobs dispatch Shortest-Job-First when a worker finishes.
	const largeQueued = pool.rewriteCSS(
		'a'.repeat(90_000),
		makeUrl('https://a.example/l.css'),
		{},
	);
	const medQueued = pool.rewriteCSS(
		'a'.repeat(70_000),
		makeUrl('https://a.example/m.css'),
		{},
	);
	reply(p1, p1.sent[0], { output: 'css1' });
	await cssHold;
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(p1.sent.length, 2);
	assert.equal(p1.sent[1][REWRITE_RPC].$args.url, 'https://a.example/m.css');
	reply(p1, p1.sent[1], { output: 'css-med' });
	await medQueued;
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(p1.sent.length, 3);
	assert.equal(p1.sent[2][REWRITE_RPC].$args.url, 'https://a.example/l.css');
	reply(p1, p1.sent[2], { output: 'css-large' });
	reply(p2, p2.sent[0], { output: 'css2' });
	await Promise.all([cssHold2, largeQueued]);

	// packInline returns null on unpacked answer, and tuple + told on packed answer.
	const told = {};
	const packReq1 = pool.packInline(
		'var a=1;',
		makeUrl('https://a.example/p1'),
		{},
		'generic',
		'$s$j',
		told,
	);
	const m1 = p1.sent[p1.sent.length - 1];
	reply(p1, m1, 'unpacked');
	assert.equal(await packReq1, null);

	const packReq2 = pool.packInline(
		'var b=2;',
		makeUrl('https://a.example/p2'),
		{},
		'generic',
		'$s$j',
		told,
	);
	const m2 = p1.sent[p1.sent.length - 1];
	reply(p1, m2, {
		output: 'rewritten',
		by: 'wasm',
		map: [1, 2],
		packed: ['key', 3],
	});
	assert.deepEqual(await packReq2, ['rewritten', 'key', 3]);
	assert.deepEqual(told, { by: 'wasm', map: [1, 2] });

	// buildEngine returns Uint8Array copy.
	const engReq = pool.buildEngine({ lists: [{ text: 'abc' }] });
	const mEng = p1.sent[p1.sent.length - 1];
	reply(p1, mEng, new Uint8Array([7, 8, 9]).buffer);
	assert.deepEqual([...(await engReq)], [7, 8, 9]);

	// Timeout drops slow worker and returns null.
	const pSlow = makePoolPort();
	const slowPool = new RewritePool([pSlow], 15);
	pSlow.deliver({ [REWRITE_READY]: true });
	const timedOut = await slowPool.rewrite(
		'x()',
		makeUrl('https://a.example/slow.js'),
		{},
		'generic',
	);
	assert.equal(timedOut, null);
	assert.equal(pSlow.closed, true);
	assert.equal(slowPool.live, false);

	// close() drops remaining members.
	pool.close();
	assert.equal(pool.live, false);
	assert.equal(p1.closed, true);
	assert.equal(p2.closed, true);
});

test('loadGrants enforces served/challenge handshake, single-use grants, URL/client matching, waiting, and close', async () => {
	const messages = [];
	const prevSelf = globalThis.self;
	globalThis.self = {
		clients: {
			get: async (id) => ({
				id,
				postMessage(msg) {
					messages.push({ id, msg });
				},
			}),
			matchAll: async () => [],
		},
	};
	try {
		const [
			{
				servedLoadClient,
				openLoadChannel,
				tellLoadClient,
				takeLoadGrant,
				loadGrantStats,
			},
			{ SW_REVIVE },
		] = await Promise.all([
			loadModule('src/server/loadGrants.ts'),
			loadModule('src/transport/messages.ts'),
		]);

		const tok = (ch) => ch.repeat(22);

		// Unserved client is challenged on open without nonce.
		const badPort = makeGrantPort();
		assert.equal(openLoadChannel('c-unserved', badPort), false);
		assert.equal(badPort.closed, true);
		await new Promise((r) => setTimeout(r, 0));
		assert.equal(messages.length, 1);
		const nonce = messages[0].msg[SW_REVIVE]?.load;
		assert.equal(typeof nonce, 'string');
		assert.equal(nonce.length, 22);

		// Wrong nonce fails; matching nonce succeeds and posts true.
		const wrongPort = makeGrantPort();
		assert.equal(openLoadChannel('c-unserved', wrongPort, 'wrong'), false);
		assert.equal(wrongPort.closed, true);
		const okChallengePort = makeGrantPort();
		assert.equal(openLoadChannel('c-unserved', okChallengePort, nonce), true);
		assert.deepEqual(okChallengePort.posted, [true]);

		// Served client accepts first port and rejects duplicate.
		servedLoadClient('c1');
		const p1 = makeGrantPort();
		assert.equal(openLoadChannel('c1', p1), true);
		assert.deepEqual(p1.posted, [true]);
		const pDup = makeGrantPort();
		assert.equal(openLoadChannel('c1', pDup), false);
		assert.equal(pDup.closed, true);

		assert.equal(tellLoadClient('c1', { ping: 1 }), true);
		assert.equal(tellLoadClient('missing', { ping: 1 }), false);

		// Announce and take single-use grant; hash ignored; replay returns null.
		const t1 = tok('a');
		p1.emit({ token: t1, url: 'https://example.com/img.png#1', load: 'image' });
		// Duplicate announcement cannot overwrite.
		p1.emit({ token: t1, url: 'https://evil.com/x', load: 'script' });
		assert.equal(
			await takeLoadGrant(t1, 'c1', 'https://example.com/img.png#2'),
			'image',
		);
		assert.equal(
			await takeLoadGrant(t1, 'c1', 'https://example.com/img.png'),
			null,
		);

		// Mismatched client or URL spends token and returns null.
		const t2 = tok('b');
		p1.emit({ token: t2, url: 'https://example.com/a.js', load: 'script' });
		assert.equal(
			await takeLoadGrant(t2, 'c-unserved', 'https://example.com/a.js'),
			null,
		);
		assert.equal(
			await takeLoadGrant(t2, 'c1', 'https://example.com/a.js'),
			null,
		);

		const t3 = tok('c');
		p1.emit({ token: t3, url: 'https://example.com/a.css', load: 'style' });
		assert.equal(
			await takeLoadGrant(t3, 'c1', 'https://example.com/b.css'),
			null,
		);

		// Invalid inputs return null immediately.
		assert.equal(await takeLoadGrant(null, 'c1', 'https://example.com/'), null);
		assert.equal(
			await takeLoadGrant('bad', 'c1', 'https://example.com/'),
			null,
		);

		// Request arriving before announcement resolves when announced.
		const tWait = tok('d');
		const pending = takeLoadGrant(tWait, 'c1', 'https://example.com/lazy.js');
		assert.equal(loadGrantStats().waiting, 1);
		p1.emit({
			token: tWait,
			url: 'https://example.com/lazy.js',
			load: 'script',
		});
		assert.equal(await pending, 'script');
		assert.equal(loadGrantStats().waiting, 0);

		// null message closes and removes channel.
		p1.emit(null);
		assert.equal(p1.closed, true);
		assert.equal(tellLoadClient('c1', { ping: 2 }), false);
		assert.equal(loadGrantStats().channels, 1);
	} finally {
		globalThis.self = prevSelf;
	}
});
