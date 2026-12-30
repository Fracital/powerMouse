import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadSyncModule() {
	const outDir = join(tmpdir(), `stomp-sync-test-${process.pid}-${Date.now()}`);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'sync.mjs');
	await esbuild.build({
		entryPoints: ['src/server/Sync.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeRouter(handler, willRoute = () => true) {
	const routes = new Map();
	return {
		routes,
		willRoute,
		route: handler,
		dispatch(url, init) {
			const parsed = new URL(url);
			for (const [pattern, fn] of routes) {
				if (pattern.test(parsed.pathname)) {
					return fn(new Request(url, init), parsed, { clientId: 'c1' });
				}
			}
			throw new Error(`No route for ${url}`);
		},
	};
}

const passCodec = {
	encode: (s) => encodeURIComponent(s),
	decode: (s) => decodeURIComponent(s),
};

test('server Sync: gxhr redirects, UTF-8 vs base64, network error, and unroutable URL', async () => {
	const { mod, cleanup } = await loadSyncModule();
	try {
		const seen = [];
		const router = makeRouter(
			async (request) => {
				seen.push({
					url: request.url,
					method: request.method,
					contentType: request.headers.get('content-type'),
				});
				if (request.url === 'https://proxy.test/redir') {
					return new Response(null, {
						status: 302,
						headers: { location: '/target' },
					});
				}
				if (request.url === 'https://proxy.test/target') {
					return new Response('hello utf8', {
						status: 200,
						statusText: 'OK',
						headers: { 'x-ok': '1' },
					});
				}
				if (request.url === 'https://proxy.test/bin') {
					return new Response(new Uint8Array([0xff, 0xfe, 0x00, 0x80]), {
						status: 200,
					});
				}
				if (request.url === 'https://proxy.test/neterr') {
					return Response.error();
				}
				if (request.url.startsWith('https://proxy.test/loop')) {
					return new Response(null, {
						status: 307,
						headers: { location: '/loop' },
					});
				}
				return new Response('missing', { status: 404 });
			},
			(url) => !url.includes('/blocked'),
		);

		mod.registerXhr(router, passCodec);

		const redirRes = await router.dispatch('https://proxy.test/gxhr', {
			method: 'POST',
			body: JSON.stringify({
				url: 'https://proxy.test/redir',
				init: {
					method: 'POST',
					headers: { 'content-type': 'text/plain', 'x-keep': 'yes' },
				},
				body: 'payload',
			}),
		});
		const redirJson = await redirRes.json();
		assert.equal(redirJson.text, 'hello utf8');
		assert.equal(redirJson.url, 'https://proxy.test/target');
		assert.equal(redirJson.init.status, 200);
		assert.equal(redirJson.init.headers['x-ok'], '1');
		assert.equal(seen[1].method, 'GET');
		assert.equal(seen[1].contentType, null);

		const binRes = await router.dispatch('https://proxy.test/gxhr', {
			method: 'POST',
			body: JSON.stringify({
				url: 'https://proxy.test/bin',
				init: { method: 'GET' },
			}),
		});
		const binJson = await binRes.json();
		assert.equal(binJson.text, undefined);
		assert.equal(typeof binJson.base64, 'string');
		assert.deepEqual(
			Array.from(Buffer.from(binJson.base64, 'base64')),
			[0xff, 0xfe, 0x00, 0x80],
		);

		const netErr = await (
			await router.dispatch('https://proxy.test/gxhr', {
				method: 'POST',
				body: JSON.stringify({
					url: 'https://proxy.test/neterr',
					init: { method: 'GET' },
				}),
			})
		).json();
		assert.equal(netErr.error.message, 'network error');

		const unroutable = await (
			await router.dispatch('https://proxy.test/gxhr', {
				method: 'POST',
				body: JSON.stringify({
					url: 'https://proxy.test/blocked',
					init: { method: 'GET' },
				}),
			})
		).json();
		assert.equal(unroutable.error.message, 'Not found');

		const loopErr = await (
			await router.dispatch('https://proxy.test/gxhr', {
				method: 'POST',
				body: JSON.stringify({
					url: 'https://proxy.test/loop',
					init: { method: 'GET' },
				}),
			})
		).json();
		assert.equal(loopErr.error.message, 'too many redirects');
	} finally {
		cleanup();
	}
});

test('server Sync: xhr query validation, cookieStore answers, askedAnswer wakeup, and syncPart splitting', async () => {
	const { mod, cleanup } = await loadSyncModule();
	const prevCookieStore = globalThis.cookieStore;
	const prevSetTimeout = globalThis.setTimeout;
	const prevClearTimeout = globalThis.clearTimeout;
	const timers = new Set();
	globalThis.setTimeout = (fn, ms, ...args) => {
		const id = prevSetTimeout(() => {
			timers.delete(id);
			fn(...args);
		}, ms);
		timers.add(id);
		return id;
	};
	globalThis.clearTimeout = (id) => {
		timers.delete(id);
		return prevClearTimeout(id);
	};
	const written = [];
	globalThis.cookieStore = {
		set: async (entry) => {
			written.push(entry);
		},
	};
	try {
		const bigBody = 'A'.repeat(320_000) + '🙂';
		const router = makeRouter(async (request) => {
			if (request.url === 'https://proxy.test/small') {
				return new Response('ok', { status: 200 });
			}
			return new Response(bigBody, { status: 200 });
		});

		const learned = [];
		mod.registerXhr(router, passCodec, undefined, (val) => learned.push(val));

		// malformed body / missing fields -> 400
		const badJson = await router.dispatch('https://proxy.test/xhr', {
			method: 'POST',
			body: '{not json',
		});
		assert.equal(badJson.status, 400);

		const badShape = await router.dispatch('https://proxy.test/xhr', {
			method: 'POST',
			body: JSON.stringify({ id: 123 }),
		});
		assert.equal(badShape.status, 400);

		// ?r= encoded request writes answer via cookieStore
		const payload = JSON.stringify({
			id: 'req-1',
			data: { url: 'https://proxy.test/small', init: { method: 'GET' } },
		});
		const xhrRes = await router.dispatch(
			`https://proxy.test/xhr?r=${passCodec.encode(payload)}`,
			{ method: 'POST' },
		);
		assert.equal(xhrRes.status, 200);
		assert.equal(written.length, 1);
		assert.equal(written[0].sameSite, 'none');
		assert.equal(written[0].path, '/');

		// ?a= waits for and returns the answer, learning reached=true
		const askPromise = router.dispatch('https://proxy.test/xhr?a=req-2&w=500', {
			method: 'GET',
		});
		await router.dispatch('https://proxy.test/xhr', {
			method: 'POST',
			body: JSON.stringify({
				id: 'req-2',
				data: { url: 'https://proxy.test/small', init: { method: 'GET' } },
			}),
		});
		const askRes = await askPromise;
		assert.equal(askRes.status, 200);
		const askText = await askRes.text();
		assert.ok(askText.includes('req-2'));
		assert.equal(mod.syncAnswers(), true);
		assert.deepEqual(learned, [true]);

		// ?n returns 204 and does not override reached=true
		const noRes = await router.dispatch('https://proxy.test/xhr?n', {
			method: 'POST',
		});
		assert.equal(noRes.status, 204);
		assert.equal(mod.syncAnswers(), true);

		// large answer is kept and retrieved via /syncPart without splitting surrogate pair
		written.length = 0;
		await router.dispatch('https://proxy.test/xhr', {
			method: 'POST',
			body: JSON.stringify({
				id: 'req-big',
				data: { url: 'https://proxy.test/big', init: { method: 'GET' } },
			}),
		});
		assert.ok(written.length >= 1);

		const miss = await router.dispatch('https://proxy.test/syncPart', {
			method: 'POST',
			body: JSON.stringify(['nope', 0]),
		});
		assert.equal(miss.status, 404);

		let rebuilt = '';
		while (rebuilt.length < bigBody.length) {
			const partRes = await router.dispatch('https://proxy.test/syncPart', {
				method: 'POST',
				body: JSON.stringify(['req-big', rebuilt.length]),
			});
			assert.equal(partRes.status, 200);
			const chunk = await partRes.text();
			assert.ok(chunk.length > 0);
			rebuilt += chunk;
		}
		assert.equal(rebuilt, bigBody);

		// deleted after final part was read
		const gone = await router.dispatch('https://proxy.test/syncPart', {
			method: 'POST',
			body: JSON.stringify(['req-big', 0]),
		});
		assert.equal(gone.status, 404);
	} finally {
		for (const id of timers) prevClearTimeout(id);
		globalThis.setTimeout = prevSetTimeout;
		globalThis.clearTimeout = prevClearTimeout;
		globalThis.cookieStore = prevCookieStore;
		cleanup();
	}
});
