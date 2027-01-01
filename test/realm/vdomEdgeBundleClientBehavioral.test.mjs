import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadModule(entryPoint) {
	const res = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('EdgeBundleClient toggles readyState, backs off on 503, and clears backoff on reset', async () => {
	const { EdgeBundleClient } = await loadModule('src/vdom/EdgeBundleClient.ts');

	let fetchCalls = 0;
	const client = new EdgeBundleClient({
		endpoint: 'https://edge.example/_pb',
		backoffMs: 5000,
		fetchImpl: async () => {
			fetchCalls++;
			return new Response('unavailable', { status: 503 });
		},
	});

	assert.equal(client.isReadyStateEnabled(), false);
	client.setReadyState(true);
	assert.equal(client.isReadyStateEnabled(), true);
	assert.equal(client.isBackedOff(), false);

	await assert.rejects(
		client.fetchBundle({ url: 'https://example.com/' }),
		/503|unavailable|failed/i,
	);
	assert.equal(fetchCalls, 1);
	assert.equal(client.isBackedOff(), true);

	// Subsequent call while backed off throws without hitting fetchImpl again.
	await assert.rejects(
		client.fetchBundle({ url: 'https://example.com/' }),
		/negative backoff/,
	);
	assert.equal(fetchCalls, 1);

	client.resetBackoff();
	assert.equal(client.isBackedOff(), false);
});

test('EdgeBundleClient decodes a real encrypted page bundle round-trip over HTTP', async () => {
	const { EdgeBundleClient } = await loadModule('src/vdom/EdgeBundleClient.ts');
	const {
		PB_KEY_LEN,
		deriveResponseKey,
		encodePageBundleFrame,
		encodeTrailerPayload,
		PB_ENTRY_TYPE,
	} = await loadModule('src/edgeBundleWire.ts');

	const seen = [];
	const client = new EdgeBundleClient({
		endpoint: 'https://edge.example/_pb',
		fetchImpl: async (_url, init) => {
			const reqBytes = new Uint8Array(init.body);
			const reqKey = reqBytes.slice(0, PB_KEY_LEN);
			const respKey = deriveResponseKey(reqKey);
			const docBody = new TextEncoder().encode('<!doctype html><p>hi</p>');
			const docFrame = encodePageBundleFrame(
				{
					entryType: PB_ENTRY_TYPE.HTML,
					status: 200,
					finalUrl: 'https://example.com/',
					contentType: 'text/html',
					headers: [['content-type', 'text/html']],
					payload: docBody,
				},
				respKey,
			);
			const trailerFrame = encodePageBundleFrame(
				{
					entryType: PB_ENTRY_TYPE.TRAILER,
					payload: encodeTrailerPayload({
						status: 200,
						totalEntries: 1,
						totalBytes: docBody.byteLength,
					}),
				},
				respKey,
			);
			const combined = new Uint8Array(
				docFrame.byteLength + trailerFrame.byteLength,
			);
			combined.set(docFrame, 0);
			combined.set(trailerFrame, docFrame.byteLength);
			return new Response(combined, {
				status: 200,
				headers: { 'content-type': 'application/octet-stream' },
			});
		},
	});

	const result = await client.fetchBundle(
		{ url: 'https://example.com/' },
		(entry) => {
			seen.push(entry);
		},
	);
	assert.equal(seen.length, 2);
	assert.equal(seen[0].finalUrl, 'https://example.com/');
	assert.equal(
		new TextDecoder().decode(seen[0].payload),
		'<!doctype html><p>hi</p>',
	);
	assert.equal(seen[1].entryType, PB_ENTRY_TYPE.TRAILER);
	assert.ok(result !== null);
});
