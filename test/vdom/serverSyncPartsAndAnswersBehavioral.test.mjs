import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/server/Sync.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { registerXhr, syncAnswers } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#sync-w787`
);
const builtCookie = await esbuild.build({
	entryPoints: [`${root}src/encodeCookie.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { decodeCookie, joinAnswer } = await import(
	`data:text/javascript;base64,${Buffer.from(builtCookie.outputFiles[0].text).toString('base64')}#encode-cookie-w787`
);

const origSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (...args) => {
	const handle = origSetTimeout(...args);
	handle?.unref?.();
	return handle;
};

const identityCodec = {
	encode: (s) => encodeURIComponent(s),
	decode: (s) => decodeURIComponent(s),
};

function makeRouter(responseText) {
	const routes = new Map();
	const router = {
		routes,
		willRoute() {
			return true;
		},
		async route() {
			return new Response(responseText, {
				status: 200,
				headers: { 'content-type': 'text/plain' },
			});
		},
	};
	return router;
}

function getHandler(router, path) {
	for (const [re, fn] of router.routes) {
		if (re.test(path)) return fn;
	}
	throw new Error(`No handler for ${path}`);
}

test('registerXhr rejects bad /xhr payloads and stores answers in cookieStore with sameSite none', async () => {
	const written = [];
	const prevCookieStore = globalThis.cookieStore;
	globalThis.cookieStore = {
		async set(cookie) {
			written.push(cookie);
		},
	};
	try {
		const router = makeRouter('ok');
		registerXhr(router, identityCodec);
		const xhr = getHandler(router, '/xhr');

		const badJson = await xhr(
			new Request('https://proxy.example/xhr', { method: 'POST', body: '{' }),
			new URL('https://proxy.example/xhr'),
			{},
		);
		assert.equal(badJson.status, 400);

		const badShape = await xhr(
			new Request('https://proxy.example/xhr', {
				method: 'POST',
				body: JSON.stringify({ id: 'only-id' }),
			}),
			new URL('https://proxy.example/xhr'),
			{},
		);
		assert.equal(badShape.status, 400);

		const ok = await xhr(
			new Request('https://proxy.example/xhr', {
				method: 'POST',
				body: JSON.stringify({
					id: 'req1',
					data: { type: 'fetch', url: 'https://target.example/a' },
				}),
			}),
			new URL('https://proxy.example/xhr'),
			{},
		);
		assert.equal(ok.status, 200);
		assert.equal(written.length, 1);
		assert.equal(written[0].name, 'req1');
		assert.equal(written[0].path, '/');
		assert.equal(written[0].sameSite, 'none');
	} finally {
		if (prevCookieStore === undefined) delete globalThis.cookieStore;
		else globalThis.cookieStore = prevCookieStore;
	}
});

test('registerXhr spills oversized bodies to /syncPart and wakes ?a= waiters without cookie writes', async () => {
	const written = [];
	const prevCookieStore = globalThis.cookieStore;
	globalThis.cookieStore = {
		async set(cookie) {
			written.push(cookie);
		},
	};
	try {
		const bigText = 'x'.repeat(300_000);
		const router = makeRouter(bigText);
		registerXhr(router, identityCodec);
		const xhr = getHandler(router, '/xhr');
		const syncPart = getHandler(router, '/syncPart');

		const waiter = xhr(
			new Request('https://proxy.example/xhr?a=big1&w=2000'),
			new URL('https://proxy.example/xhr?a=big1&w=2000'),
			{},
		);
		await xhr(
			new Request('https://proxy.example/xhr', {
				method: 'POST',
				body: JSON.stringify({
					id: 'big1',
					data: { type: 'fetch', url: 'https://target.example/big' },
				}),
			}),
			new URL('https://proxy.example/xhr'),
			{},
		);

		const asked = await waiter;
		assert.equal(asked.status, 200);
		assert.equal(syncAnswers(), true);
		assert.equal(written.length, 0);

		const bodyText = await asked.text();
		const joined = joinAnswer(bodyText, 'big1');
		assert.ok(joined);
		const parsed = JSON.parse(decodeCookie(joined.value));
		assert.deepEqual(parsed.more, {
			key: 'big1',
			length: bigText.length,
			base64: false,
		});

		let collected = '';
		while (collected.length < bigText.length) {
			const res = await syncPart(
				new Request('https://proxy.example/syncPart', {
					method: 'POST',
					body: JSON.stringify(['big1', collected.length]),
				}),
				new URL('https://proxy.example/syncPart'),
				{},
			);
			assert.equal(res.status, 200);
			const piece = await res.text();
			assert.ok(piece.length > 0);
			collected += piece;
		}
		assert.equal(collected, bigText);

		const drained = await syncPart(
			new Request('https://proxy.example/syncPart', {
				method: 'POST',
				body: JSON.stringify(['big1', 0]),
			}),
			new URL('https://proxy.example/syncPart'),
			{},
		);
		assert.equal(drained.status, 404);
	} finally {
		if (prevCookieStore === undefined) delete globalThis.cookieStore;
		else globalThis.cookieStore = prevCookieStore;
	}
});
