import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * as wu from './src/server/windowURLs.ts';
				export * as kl from './src/server/keptLoads.ts';
				export { KEPT_LOAD } from './src/transport/messages.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('windowURLs caches resolved URLs, skips about/blob, invalidates on reader change, and evicts above 2048', async () => {
	const { wu } = await loadModules();

	assert.equal(wu.windowURL('https://proxy.test/s/a'), null);
	assert.equal(wu.windowURL('about:srcdoc'), null);
	assert.equal(wu.windowURL('blob:https://proxy.test/123'), null);

	let calls = 0;
	const reader = (url) => {
		calls++;
		if (url.startsWith('https://proxy.test/s/')) {
			return url.replace('https://proxy.test/s/', 'https://real.test/');
		}
		if (url === 'https://proxy.test/bad') return 'not a url';
		return undefined;
	};
	wu.addWindowRoutes('/s/', reader);
	// Re-registering the same reader is a no-op and preserves cache.
	assert.equal(
		wu.windowURL('https://proxy.test/s/doc')?.href,
		'https://real.test/doc',
	);
	assert.equal(calls, 1);
	wu.addWindowRoutes('/s/', reader);
	assert.equal(
		wu.windowURL('https://proxy.test/s/doc')?.href,
		'https://real.test/doc',
	);
	assert.equal(calls, 1);

	assert.equal(wu.windowURL('https://proxy.test/bad'), null);
	assert.equal(wu.windowURL('https://proxy.test/other'), null);

	// Updating the reader clears cached entries.
	wu.addWindowRoutes('/s/', () => 'https://updated.test/page');
	assert.equal(
		wu.windowURL('https://proxy.test/s/doc')?.href,
		'https://updated.test/page',
	);

	// Bounded cache eviction above 2048 entries.
	let evictCalls = 0;
	wu.addWindowRoutes('/s/', (url) => {
		evictCalls++;
		return `https://ev.test/${url.length}`;
	});
	for (let i = 0; i < 2060; i++) {
		wu.windowURL(`https://proxy.test/s/e/${i}`);
	}
	assert.equal(evictCalls, 2060);
	// Entry 2059 is still cached; entry 0 was evicted.
	wu.windowURL('https://proxy.test/s/e/2059');
	assert.equal(evictCalls, 2060);
	wu.windowURL('https://proxy.test/s/e/0');
	assert.equal(evictCalls, 2061);
});

test('keptLoads records loads by fragment-stripped URL, notifies windows only, and handles non-string queries', async () => {
	const { kl, KEPT_LOAD } = await loadModules();

	assert.deepEqual(kl.keptLoads([]), []);
	assert.deepEqual(kl.keptLoads(['https://proxy.test/a.js']), [[]]);

	const posted = [];
	const prevClients = globalThis.clients;
	globalThis.clients = {
		get: async (id) => ({
			type: id === 'win-1' ? 'window' : 'worker',
			postMessage: (m) => posted.push(m),
		}),
	};
	try {
		kl.noteKeptLoad('https://proxy.test/a.js#1', 'cache', 'win-1');
		kl.noteKeptLoad('https://proxy.test/a.js#2', 'network', 'wrk-1');
		await new Promise((r) => setImmediate(r));
	} finally {
		globalThis.clients = prevClients;
	}

	// Only window client receives KEPT_LOAD postMessage.
	assert.equal(posted.length, 1);
	assert.equal(posted[0][KEPT_LOAD][0], 'https://proxy.test/a.js');
	assert.equal(posted[0][KEPT_LOAD][2], 'cache');

	const res = kl.keptLoads([
		'https://proxy.test/a.js#other',
		'https://proxy.test/missing.js',
		123,
	]);
	assert.equal(res[0].length, 2);
	assert.equal(res[0][0][1], 'cache');
	assert.equal(res[0][1][1], 'network');
	assert.deepEqual(res[1], []);
	assert.deepEqual(res[2], []);
});
