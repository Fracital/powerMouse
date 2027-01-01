import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEchCache() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/echCache.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('withEchCache is a no-op when ech_dns or indexedDB is absent', async () => {
	const { withEchCache, ECH_KEPT } = await loadEchCache();
	assert.equal(ECH_KEPT, 1000);

	const noDns = [{ wisp: 'wss://wisp.example/wisp/' }];
	assert.equal(withEchCache(noDns), noDns);

	const withDns = [
		{
			wisp: 'wss://wisp.example/wisp/',
			ech_dns: 'https://dns.example/dns-query',
		},
	];
	const existing = { load: async () => [], put() {} };
	const withExisting = [{ ...withDns[0], ech_cache: existing }];
	assert.equal(withEchCache(withExisting), withExisting);

	// In Node without indexedDB, withEchCache returns options unchanged
	assert.equal(withEchCache(withDns), withDns);
});
