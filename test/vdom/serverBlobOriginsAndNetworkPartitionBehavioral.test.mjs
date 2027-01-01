import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					recordBlobOrigin,
					recordInlineOrigin,
					knownMinterOf,
					knownTopSiteOf,
					knownOriginOf,
				} from './src/server/blobOrigins.ts';
				export {
					NETWORK_PARTITION,
					networkPartitionName,
				} from './src/transport/networkPartition.ts';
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
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('blobOrigins records blob/inline origins, opaque null origin, minter, and top site with fragment stripping', async () => {
	const {
		recordBlobOrigin,
		recordInlineOrigin,
		knownMinterOf,
		knownTopSiteOf,
		knownOriginOf,
	} = await loadModules();

	const blobUrl =
		'blob:https://proxy.example/11111111-2222-3333-4444-555555555555';
	recordBlobOrigin(
		blobUrl,
		'https://app.example',
		'client-1',
		'https://top.example',
	);
	assert.equal(await knownMinterOf(`${blobUrl}#frag`), 'client-1');
	assert.equal(await knownTopSiteOf(`${blobUrl}#frag`), 'https://top.example');
	assert.equal(
		(await knownOriginOf(`${blobUrl}#frag`))?.origin,
		'https://app.example',
	);

	const inlineUrl = 'https://proxy.example/stomp/inline:abc/doc';
	recordInlineOrigin(`${inlineUrl}#top`, 'null');
	assert.equal(await knownMinterOf(inlineUrl), null);
	assert.equal(await knownTopSiteOf(inlineUrl), null);
	assert.equal((await knownOriginOf(inlineUrl))?.origin, 'null');

	// Unknown URL returns null for all lookups
	assert.equal(await knownMinterOf('blob:https://proxy.example/missing'), null);
	assert.equal(
		await knownTopSiteOf('blob:https://proxy.example/missing'),
		null,
	);
	assert.equal(await knownOriginOf('blob:https://proxy.example/missing'), null);
});

test('networkPartitionName formats opaque, same-site, and cross-site partition names', async () => {
	const { NETWORK_PARTITION, networkPartitionName } = await loadModules();

	assert.equal(NETWORK_PARTITION, '$stomp$network');
	assert.equal(networkPartitionName(null, null, false), 'opaque');
	assert.equal(
		networkPartitionName('https://a.example', 'https://a.example', false),
		'https://a.example same-site',
	);
	assert.equal(
		networkPartitionName(null, 'https://a.example', false),
		'https://a.example same-site',
	);
	assert.equal(
		networkPartitionName('https://a.example', 'https://b.example', false),
		'https://a.example cross-site',
	);
	assert.equal(
		networkPartitionName('https://a.example', 'https://a.example', true),
		'https://a.example cross-site',
	);
});
