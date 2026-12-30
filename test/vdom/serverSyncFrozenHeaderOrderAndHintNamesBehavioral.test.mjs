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

const syncFrozenMod = await loadTsModule('src/server/syncFrozen.ts');
const headerOrderMod = await loadTsModule('src/server/headerOrder.ts');
const hintNamesMod = await loadTsModule('src/server/hintNames.ts');

test('syncFrozen defaults to undefined before knowSyncFrozen', () => {
	assert.equal(syncFrozenMod.syncFrozen(), undefined);
});

test('headerOrder computes Chrome priority, queueUrgency, and header ordering', () => {
	assert.equal(
		headerOrderMod.CHROME_ACCEPT_ENCODING,
		'gzip, deflate, br, zstd',
	);

	assert.equal(
		headerOrderMod.chromePriority({
			navigation: true,
			destination: 'document',
		}),
		'u=0, i',
	);
	assert.equal(headerOrderMod.chromePriority({ destination: 'style' }), 'u=0');
	assert.equal(headerOrderMod.chromePriority({ destination: 'image' }), 'i');
	assert.equal(headerOrderMod.chromePriority({ destination: 'script' }), null);
	assert.equal(
		headerOrderMod.queueUrgency({ navigation: true, destination: 'document' }),
		0,
	);
	assert.ok(
		headerOrderMod.queueUrgency({ destination: 'image' }) >
			headerOrderMod.queueUrgency({ destination: 'script' }),
	);

	const ordered = headerOrderMod.chromeOrderedHeaders(
		new Headers({
			accept: 'text/html',
			'accept-language': 'en-US',
			'x-custom': '1',
		}),
		{ navigation: true, destination: 'document' },
	);
	assert.ok(Array.isArray(ordered));
	const names = ordered.map(([name]) => name);
	assert.ok(names.includes('Accept'));
	assert.ok(names.includes('Accept-Encoding'));
	assert.ok(names.includes('Accept-Language'));
	assert.ok(names.includes('priority'));
	assert.ok(names.includes('X-Custom'));
});

test('hintNames parses Accept-CH, default hints, and known hint names', () => {
	assert.equal(hintNamesMod.isHintName('sec-ch-ua'), true);
	assert.equal(hintNamesMod.isHintName('x-not-a-hint'), false);
	assert.equal(hintNamesMod.isSentByDefault('sec-ch-ua'), true);
	assert.equal(hintNamesMod.isEnabledForAll('ch-ua'), true);

	assert.deepEqual(
		hintNamesMod.parseAcceptCH(
			'Sec-CH-UA-Model, Sec-CH-UA-Platform, unknown-ch',
		),
		['sec-ch-ua-model', 'sec-ch-ua-platform'],
	);
	assert.deepEqual(hintNamesMod.parseAcceptCH(''), []);
	assert.equal(hintNamesMod.parseAcceptCH('a=1, b=2'), null);
});
