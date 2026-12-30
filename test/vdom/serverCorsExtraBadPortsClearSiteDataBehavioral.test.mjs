import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const corsMod = await loadTsModule('src/server/cors.ts');
const badPortsMod = await loadTsModule('src/server/badPorts.ts');
const clearMod = await loadTsModule('src/server/clearSiteData.ts');
const syncMod = await loadTsModule('src/server/Sync.ts');

test('cors exposedHeaders, safelistedHeaders, timingAllowed, and corpBlocks', () => {
	const resHeaders = new Headers({
		'content-type': 'application/json',
		'x-rate-limit': '42',
		'x-secret': 'hidden',
		'access-control-expose-headers': 'X-Rate-Limit',
	});
	const exposed = corsMod.exposedHeaders(resHeaders, false);
	assert.equal(exposed.get('content-type'), 'application/json');
	assert.equal(exposed.get('x-rate-limit'), '42');
	assert.equal(exposed.get('x-secret'), null);

	// wildcard expose without credentials exposes non-set-cookie headers
	const wildExposed = corsMod.exposedHeaders(
		new Headers({
			'x-public': 'ok',
			'set-cookie': 'a=1',
			'access-control-expose-headers': '*',
		}),
		false,
	);
	assert.equal(wildExposed.get('x-public'), 'ok');
	assert.equal(wildExposed.get('set-cookie'), null);

	const safe = corsMod.safelistedHeaders(resHeaders);
	assert.deepEqual(safe, [['content-type', 'application/json']]);

	assert.equal(
		corsMod.timingAllowed(
			new Headers({ 'timing-allow-origin': '*' }),
			'https://a.example',
		),
		true,
	);
	assert.equal(
		corsMod.timingAllowed(
			new Headers({ 'timing-allow-origin': 'https://b.example' }),
			'https://a.example',
		),
		false,
	);

	assert.equal(
		corsMod.corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-origin' }),
			'https://a.example',
			new URL('https://a.example/res'),
			true,
		),
		false,
	);
	assert.equal(
		corsMod.corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-origin' }),
			'https://a.example',
			new URL('https://b.example/res'),
			false,
		),
		true,
	);
	assert.equal(
		corsMod.corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-site' }),
			'http://sub.example',
			new URL('https://api.example/res'),
			true,
		),
		true,
	);
});

test('badPorts rejects Fetch bad ports and allows standard HTTP(S) ports', () => {
	assert.equal(badPortsMod.badPort(new URL('http://example.com:22/')), true);
	assert.equal(badPortsMod.badPort(new URL('http://example.com:25/')), true);
	assert.equal(badPortsMod.badPort(new URL('http://example.com:6667/')), true);
	assert.equal(badPortsMod.badPort(new URL('http://example.com:80/')), false);
	assert.equal(badPortsMod.badPort(new URL('https://example.com:443/')), false);
	assert.equal(badPortsMod.badPort(new URL('http://example.com:8080/')), false);
});

test('clearSiteData siteDataTypes parses quoted tokens and wildcards safely', () => {
	assert.deepEqual(
		[...clearMod.siteDataTypes('"cache", "COOKIES", invalid, "storage"')],
		['cache', 'COOKIES', 'storage'],
	);
	assert.ok(clearMod.siteDataTypes('"*"').has('*'));
	assert.equal(clearMod.siteDataTypes(null).size, 0);
	assert.equal(clearMod.siteDataTypes('unquoted').size, 0);
});

test('Sync syncAnswers defaults to undefined before probe', () => {
	assert.equal(syncMod.syncAnswers(), undefined);
});
