import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSync() {
	const syncBuilt = await esbuild.build({
		entryPoints: [path.resolve('src/server/Sync.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const routerBuilt = await esbuild.build({
		entryPoints: [path.resolve('src/server/Router.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const load = (code) =>
		import(
			'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
		);
	const [syncMod, routerMod] = await Promise.all([
		load(syncBuilt.outputFiles[0].text),
		load(routerBuilt.outputFiles[0].text),
	]);
	return { ...syncMod, Router: routerMod.default };
}

test('Sync registerXhr guards /syncPart and /xhr and tracks syncAnswers sticky-true probe', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const { registerXhr, syncAnswers, Router } = await loadSync();
	const router = new Router('/stomp/');
	const codec = { encode: (s) => s, decode: (s) => s };
	const learned = [];
	const prevCookieStore = globalThis.cookieStore;
	globalThis.cookieStore = {
		async set() {},
	};

	try {
		assert.equal(syncAnswers(), undefined);
		registerXhr(router, codec, undefined, (v) => learned.push(v));

		const partMatch = router.match('https://proxy.test/stomp/syncPart');
		const xhrMatch = router.match('https://proxy.test/stomp/xhr');
		assert.ok(partMatch !== null);
		assert.ok(xhrMatch !== null);

		// /syncPart guards: bad JSON, short array, missing key
		assert.equal(
			(
				await partMatch.handler(
					new Request('https://proxy.test/stomp/syncPart', {
						method: 'POST',
						body: '{bad',
					}),
					'/syncPart',
				)
			).status,
			400,
		);
		assert.equal(
			(
				await partMatch.handler(
					new Request('https://proxy.test/stomp/syncPart', {
						method: 'POST',
						body: JSON.stringify(['only-one']),
					}),
					'/syncPart',
				)
			).status,
			400,
		);
		assert.equal(
			(
				await partMatch.handler(
					new Request('https://proxy.test/stomp/syncPart', {
						method: 'POST',
						body: JSON.stringify(['missing', 0]),
					}),
					'/syncPart',
				)
			).status,
			404,
		);

		// /xhr guards: bad JSON and missing data
		assert.equal(
			(
				await xhrMatch.handler(
					new Request('https://proxy.test/stomp/xhr', {
						method: 'POST',
						body: '{bad',
					}),
					'/xhr',
				)
			).status,
			400,
		);
		assert.equal(
			(
				await xhrMatch.handler(
					new Request('https://proxy.test/stomp/xhr', {
						method: 'POST',
						body: JSON.stringify({ id: 'r0' }),
					}),
					'/xhr',
				)
			).status,
			400,
		);

		// ?n sets false first, then ?a= upgrades to true and stays sticky true
		const negRes = await xhrMatch.handler(
			new Request('https://proxy.test/stomp/xhr?n', { method: 'GET' }),
			'/xhr',
		);
		assert.equal(negRes.status, 204);
		assert.equal(syncAnswers(), false);

		const askRes = await xhrMatch.handler(
			new Request('https://proxy.test/stomp/xhr?a=none1&w=0', {
				method: 'GET',
			}),
			'/xhr',
		);
		assert.equal(askRes.status, 200);
		assert.equal(await askRes.text(), '');
		assert.equal(syncAnswers(), true);

		// Subsequent ?n does not downgrade reached from true
		await xhrMatch.handler(
			new Request('https://proxy.test/stomp/xhr?n', { method: 'GET' }),
			'/xhr',
		);
		assert.equal(syncAnswers(), true);
		assert.deepEqual(learned, [false, true]);
	} finally {
		globalThis.cookieStore = prevCookieStore;
	}
});
