import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRouteURL() {
	const entry = path.resolve('src/routeURL.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('setBlobOrigins, proxyBlobURL, pageBlobURL, and proxyBlobUUID map origins and flip UUIDs', async () => {
	const {
		setBlobOrigins,
		blobOriginPair,
		proxyBlobURL,
		pageBlobURL,
		proxyBlobUUID,
	} = await loadRouteURL();

	const uuid = '12345678-1234-4234-8234-123456789abc';

	// Same origin without key disables mapping
	setBlobOrigins('https://proxy.test', 'https://proxy.test', '');
	assert.equal(blobOriginPair(), null);
	assert.equal(
		proxyBlobURL(`blob:https://proxy.test/${uuid}`),
		`blob:https://proxy.test/${uuid}`,
	);

	// Distinct page and proxy origins
	setBlobOrigins('https://page.test', 'https://proxy.test');
	assert.deepEqual(blobOriginPair(), [
		'https://page.test',
		'https://proxy.test',
	]);
	const proxied = proxyBlobURL(`blob:https://page.test/${uuid}`);
	assert.equal(proxied, `blob:https://proxy.test/${uuid}`);
	assert.equal(pageBlobURL(proxied), `blob:https://page.test/${uuid}`);
	// Other origins and non-blob URLs stay untouched
	assert.equal(
		proxyBlobURL(`blob:https://other.test/${uuid}`),
		`blob:https://other.test/${uuid}`,
	);
	assert.equal(proxyBlobURL('https://page.test/x'), 'https://page.test/x');

	// Same origin with key flips UUID (involution, preserves version/variant bits)
	setBlobOrigins('https://proxy.test', 'https://proxy.test', 'secret-key');
	assert.deepEqual(blobOriginPair(), [
		'https://proxy.test',
		'https://proxy.test',
		'secret-key',
	]);
	const flippedUrl = proxyBlobURL(`blob:https://proxy.test/${uuid}`);
	assert.notEqual(flippedUrl, `blob:https://proxy.test/${uuid}`);
	assert.equal(pageBlobURL(flippedUrl), `blob:https://proxy.test/${uuid}`);

	const flippedId = proxyBlobUUID(
		uuid,
		'https://proxy.test',
		'https://proxy.test',
		'secret-key',
	);
	assert.notEqual(flippedId, uuid);
	assert.equal(flippedId[14], '4');
	assert.equal(parseInt(flippedId[19], 16) & 0xc, 0x8);
	assert.equal(
		proxyBlobUUID(
			uuid,
			'https://other.test',
			'https://proxy.test',
			'secret-key',
		),
		uuid,
	);

	// chrome-extension:// mapping for matching https://<id>.invalid page origin
	const extId = 'a'.repeat(32);
	setBlobOrigins(`https://${extId}.invalid`, 'https://proxy.test');
	assert.equal(
		proxyBlobURL(`blob:chrome-extension://${extId}/${uuid}`),
		`blob:https://proxy.test/${uuid}`,
	);
});

test('proxyOrigins collects hub, distinct home, site origins, and slotOrigins', async () => {
	const { proxyOrigins } = await loadRouteURL();

	assert.deepEqual(proxyOrigins({}), []);
	assert.deepEqual(
		proxyOrigins({
			sites: {
				hub: 'https://hub.test',
				home: 'https://hub.test',
				origins: ['https://s1.test'],
			},
			slotOrigins: ['https://slot1.test'],
		}),
		['https://hub.test', 'https://s1.test', 'https://slot1.test'],
	);
	assert.deepEqual(
		proxyOrigins({
			sites: {
				hub: 'https://hub.test',
				home: 'https://home.test',
				origins: ['https://s1.test', 'https://s2.test'],
			},
		}),
		[
			'https://hub.test',
			'https://home.test',
			'https://s1.test',
			'https://s2.test',
		],
	);
});
