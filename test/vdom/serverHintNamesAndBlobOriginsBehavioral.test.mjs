import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	HINT_FEATURES,
	isSentByDefault,
	isEnabledForAll,
	isHintName,
	parseAcceptCH,
} = await loadModule('src/server/hintNames.ts');
const {
	recordBlobOrigin,
	recordInlineOrigin,
	knownMinterOf,
	knownTopSiteOf,
	knownOriginOf,
} = await loadModule('src/server/blobOrigins.ts');

describe('src/server/hintNames', () => {
	test('classifies default/enabled hints and parses Accept-CH structured lists', () => {
		assert.equal(HINT_FEATURES['sec-ch-ua-platform'], 'ch-ua-platform');
		assert.equal(HINT_FEATURES['device-memory'], 'ch-device-memory');
		assert.equal(isSentByDefault('sec-ch-ua'), true);
		assert.equal(isSentByDefault('sec-ch-ua-arch'), false);
		assert.equal(isEnabledForAll('ch-ua-mobile'), true);
		assert.equal(isEnabledForAll('ch-viewport-width'), false);
		assert.equal(isHintName('sec-ch-dpr'), true);
		assert.equal(isHintName('toString'), false);

		assert.deepEqual(parseAcceptCH('   '), []);
		assert.deepEqual(
			parseAcceptCH(
				'Sec-CH-UA-Arch, unknown-hint, sec-ch-dpr;q=1, Sec-CH-UA-Arch',
			),
			['sec-ch-ua-arch', 'sec-ch-dpr'],
		);
		assert.equal(parseAcceptCH('sec-ch-ua, "invalid"'), null);
	});
});

describe('src/server/blobOrigins', () => {
	test('tracks blob and inline origins, minters, top sites, opaque origins, and hash stripping', async () => {
		const blobUrl = 'blob:https://proxy.example/uuid-1';
		recordBlobOrigin(
			blobUrl,
			'https://app.example',
			'client-42',
			'https://top.example',
		);
		assert.equal(
			(await knownOriginOf(`${blobUrl}#worker`))?.origin,
			'https://app.example',
		);
		assert.equal(await knownMinterOf(blobUrl), 'client-42');
		assert.equal(await knownTopSiteOf(blobUrl), 'https://top.example');

		const inlineUrl = 'https://proxy.example/stomp/k/inline:abc/index.html';
		recordInlineOrigin(`${inlineUrl}#frag`, 'null', null);
		assert.equal((await knownOriginOf(inlineUrl))?.origin, 'null');
		assert.equal(await knownMinterOf(inlineUrl), null);
		assert.equal(await knownTopSiteOf(inlineUrl), null);

		assert.equal(
			await knownOriginOf('blob:https://proxy.example/missing'),
			null,
		);
	});
});
