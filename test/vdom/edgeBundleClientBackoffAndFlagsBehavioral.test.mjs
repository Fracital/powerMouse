import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEdgeBundleClient() {
	const built = await esbuild.build({
		stdin: {
			contents: `export {
				EdgeBundleClient,
				PB_DEFAULT_ENDPOINT,
			} from './src/vdom/EdgeBundleClient.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('EdgeBundleClient manages default endpoint, readyState toggle, and backoff state', async () => {
	const { EdgeBundleClient, PB_DEFAULT_ENDPOINT } =
		await loadEdgeBundleClient();
	const client = new EdgeBundleClient({
		fetchImpl: async () => new Response('', { status: 404 }),
		backoffMs: 60_000,
	});

	assert.equal(client.endpoint, PB_DEFAULT_ENDPOINT);
	assert.equal(client.isReadyStateEnabled(), false);
	client.setReadyState(true);
	assert.equal(client.isReadyStateEnabled(), true);
	client.setReadyState(false);
	assert.equal(client.isReadyStateEnabled(), false);

	assert.equal(client.isBackedOff(), false);
	await assert.rejects(
		() => client.fetchBundle({ url: 'https://example.test/' }),
		/HTTP 404/,
	);
	assert.equal(client.isBackedOff(), true);

	// 503 triggers transient backoff and resetBackoff clears it.
	let calls = 0;
	const client2 = new EdgeBundleClient({
		fetchImpl: async () => {
			calls++;
			return new Response('', { status: 503 });
		},
		backoffMs: 60_000,
	});
	await assert.rejects(
		() => client2.fetchBundle({ url: 'https://example.test/' }),
		/HTTP 503/,
	);
	assert.equal(calls, 1);
	assert.equal(client2.isBackedOff(), true);

	client2.resetBackoff();
	assert.equal(client2.isBackedOff(), false);
	await assert.rejects(
		() => client2.fetchBundle({ url: 'https://example.test/' }),
		/HTTP 503/,
	);
	assert.equal(calls, 2);
});
