import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath, includeDefault = false) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const defLine = includeDefault
		? `export { default } from ${JSON.stringify(absEntry)};\n`
		: '';
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n${defLine}`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

test('server/Router covers json, jsonAPI, bucket/fallback routing, cache-mark stripping, and errorPage', async () => {
	const mod = await loadModule('src/server/Router.ts', true);
	const Router = mod.default;

	// json() converts undefined -> null.
	const jNull = mod.json(201, undefined);
	assert.equal(jNull.status, 201);
	assert.equal(jNull.headers.get('content-type'), 'application/json');
	assert.equal(await jNull.text(), 'null');

	// jsonAPI() validates method/JSON/array body.
	const api = mod.jsonAPI(async (a, b) => a + b);
	const makeApiReq = (body, method = 'POST') =>
		new Request('https://proxy.example/stomp/id/api', {
			method,
			body: method === 'GET' ? undefined : body,
		});
	assert.equal((await api(makeApiReq('[1,2]', 'GET'), '/api')).status, 400);
	assert.equal((await api(makeApiReq('{bad'), '/api')).status, 400);
	assert.equal((await api(makeApiReq('{"a":1}'), '/api')).status, 400);
	const okApi = await api(makeApiReq('[2,5]'), '/api');
	assert.equal(okApi.status, 200);
	assert.equal(await okApi.json(), 7);

	// Router bucket + fallback matching, errorPage hook, and escaped built-in error page.
	const router = new Router('/stomp/id/');
	router.routes.set(
		/^\/binary\/(.+)$/,
		(_req, url) => new Response(`bin:${url}`, { status: 200 }),
	);
	router.routes.set(/^\/boom$/, () => {
		const err = new Error('bad <script>&"');
		err.status = 502;
		throw err;
	});
	router.routes.set(/\/fb$/, () => new Response('fallback', { status: 200 }));

	const r1 = await router.route(
		new Request('https://proxy.example/stomp/id/binary;m=abc/file.js'),
	);
	assert.equal(r1.status, 200);
	assert.equal(await r1.text(), 'bin:/binary/file.js');

	const rFb = await router.route(
		new Request('https://proxy.example/stomp/id/other/fb'),
	);
	assert.equal(rFb.status, 200);
	assert.equal(await rFb.text(), 'fallback');

	const r404 = await router.route(
		new Request('https://proxy.example/stomp/id/nope'),
	);
	assert.equal(r404.status, 404);

	const rBoom = await router.route(
		new Request('https://proxy.example/stomp/id/boom'),
	);
	assert.equal(rBoom.status, 502);
	assert.deepEqual(await rBoom.json(), {
		message: 'bad <script>&"',
		status: 502,
	});

	router.errorPage = async (_req, status, message) =>
		new Response(`custom:${status}:${message}`, { status });
	const navReq = {
		url: 'https://proxy.example/stomp/id/boom',
		method: 'GET',
		mode: 'navigate',
		destination: 'document',
		headers: new Headers(),
	};
	const rCustom = await router.route(navReq);
	assert.equal(rCustom.status, 502);
	assert.equal(await rCustom.text(), 'custom:502:bad <script>&"');

	// Built-in HTML error page escapes <, >, and & safely via safeJson().
	router.errorPage = undefined;
	const rHtml = await router.route(navReq);
	assert.equal(rHtml.status, 502);
	const htmlBody = await rHtml.text();
	assert.ok(htmlBody.includes('\\u003cscript\\u003e\\u0026'));
});

test('server/rewriteCache covers key() small/large paths, isEmpty(), put()/match(), and adopt()', async () => {
	const entries = new Map();
	const fakeCache = {
		async match(req) {
			const key = typeof req === 'string' ? req : req.url;
			return entries.get(key)?.clone();
		},
		async put(req, res) {
			const key = typeof req === 'string' ? req : req.url;
			entries.set(key, res.clone());
		},
		async delete(req) {
			const key = typeof req === 'string' ? req : req.url;
			return entries.delete(key);
		},
		async keys() {
			return [...entries.keys()].map((url) => new Request(url));
		},
	};
	const prevCaches = globalThis.caches;
	globalThis.caches = {
		open: async () => fakeCache,
		delete: async () => {
			entries.clear();
			return true;
		},
	};
	try {
		const { RewriteCache } = await loadModule('src/server/rewriteCache.ts');
		const rc = new RewriteCache();

		// key() small (<= 32 KiB) and large (> 32 KiB) paths produce 64-char hex SHA-256.
		const small = new Uint8Array([1, 2, 3, 4]);
		const kSmall1 = await rc.key(['v1', 'https://a.test/s.js'], small);
		const kSmall2 = await rc.key(['v1', 'https://a.test/s.js'], small);
		const kSmall3 = await rc.key(['v2', 'https://a.test/s.js'], small);
		assert.match(kSmall1, /^[0-9a-f]{64}$/);
		assert.equal(kSmall1, kSmall2);
		assert.notEqual(kSmall1, kSmall3);

		const large = new Uint8Array(40 * 1024);
		large[123] = 9;
		const kLarge = await rc.key(['v1', 'https://a.test/big.js'], large);
		assert.match(kLarge, /^[0-9a-f]{64}$/);

		// Initially empty (even after adopt writes __generation marker).
		assert.equal(await rc.isEmpty(), true);
		await rc.adopt('gen-1');
		assert.equal(await rc.isEmpty(), true);

		// put() / match() round-trip and isEmpty() becomes false.
		await rc.put(kSmall1, 'console.log(1);');
		assert.equal(await rc.isEmpty(), false);
		assert.equal(await (await rc.match(kSmall1))?.text(), 'console.log(1);');
		assert.equal(await rc.match(kSmall3), null);

		// New generation clears old entries.
		await rc.adopt('gen-2');
		assert.equal(await rc.match(kSmall1), null);
		assert.equal(await rc.isEmpty(), true);
	} finally {
		globalThis.caches = prevCaches;
	}
});
