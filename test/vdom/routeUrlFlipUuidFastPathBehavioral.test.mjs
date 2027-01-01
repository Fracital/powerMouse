import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRouteURL() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { setBlobOrigins, proxyBlobURL, pageBlobURL, proxyBlobUUID } from './src/routeURL.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('flipUUID lookup table and cached blob prefixes preserve exact involution and trailing suffixes', async () => {
	const { setBlobOrigins, proxyBlobURL, pageBlobURL, proxyBlobUUID } =
		await loadRouteURL();
	const origin = 'https://proxy.example';
	const key = '0123456789abcdef';
	const uuid = '550e8400-e29b-41d4-a716-446655440000';

	setBlobOrigins(origin, origin, key);
	const raw = `blob:${origin}/${uuid}#frag`;
	const proxied = proxyBlobURL(raw);
	assert.notEqual(proxied, raw);
	assert.ok(proxied.endsWith('#frag'));
	// Involution: flipping back yields original UUID + suffix.
	assert.equal(pageBlobURL(proxied), raw);
	// Version nibble (index 14 in uuid) stays 4.
	const flippedUuid = proxyBlobUUID(uuid, origin, origin, key);
	assert.equal(flippedUuid[14], '4');
	assert.equal(proxyBlobUUID(flippedUuid, origin, origin, key), uuid);
	// Different key produces different flip.
	const other = proxyBlobUUID(uuid, origin, origin, 'fedcba9876543210');
	assert.notEqual(other, flippedUuid);
	// Non-UUID path is left unchanged.
	assert.equal(
		proxyBlobURL(`blob:${origin}/not-a-uuid`),
		`blob:${origin}/not-a-uuid`,
	);
});
