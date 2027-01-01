import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { NETWORK_PARTITION, networkPartitionName } from './src/transport/networkPartition.ts';
				export {
					FP_SURFACES,
					shieldsDown,
					sameSurfaceSet,
					requestTypeOf,
					resolveAdblockOptions,
				} from './src/blocker/types.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('networkPartitionName distinguishes same-site, cross-site, partitioned, and opaque contexts', async () => {
	const { NETWORK_PARTITION, networkPartitionName } = await loadModules();

	assert.equal(NETWORK_PARTITION, '$stomp$network');
	assert.equal(networkPartitionName(null, null, false), 'opaque');
	assert.equal(
		networkPartitionName('https://a.com', 'https://a.com', false),
		'https://a.com same-site',
	);
	assert.equal(
		networkPartitionName('https://a.com', 'https://a.com', true),
		'https://a.com cross-site',
	);
	assert.equal(
		networkPartitionName('https://a.com', 'https://b.com', false),
		'https://a.com cross-site',
	);
	assert.equal(
		networkPartitionName(null, 'https://b.com', false),
		'https://b.com same-site',
	);
});

test('blocker/types FP_SURFACES, shieldsDown, sameSurfaceSet, requestTypeOf, and resolveAdblockOptions behave as expected', async () => {
	const {
		FP_SURFACES,
		shieldsDown,
		sameSurfaceSet,
		requestTypeOf,
		resolveAdblockOptions,
	} = await loadModules();

	assert.equal(FP_SURFACES.length, 10);
	assert.ok(FP_SURFACES.includes('performanceMemory'));

	assert.equal(shieldsDown(undefined), false);
	assert.equal(shieldsDown({ enabled: true }), false);
	assert.equal(shieldsDown({ enabled: false }), true);

	assert.equal(sameSurfaceSet(['canvas', 'audio'], ['audio', 'canvas']), true);
	assert.equal(sameSurfaceSet(['canvas'], ['canvas', 'audio']), false);
	assert.equal(sameSurfaceSet(['canvas'], ['webgl']), false);

	assert.equal(requestTypeOf('', true, true), 'document');
	assert.equal(requestTypeOf('', true, false), 'subdocument');
	assert.equal(requestTypeOf('', false, false), 'xmlhttprequest');
	assert.equal(requestTypeOf('script', false, false), 'script');
	assert.equal(requestTypeOf('image', false, false), 'image');
	assert.equal(requestTypeOf('style', false, false), 'stylesheet');
	assert.equal(requestTypeOf('iframe', false, false), 'subdocument');
	assert.equal(requestTypeOf('unknown', false, false), 'other');

	assert.equal(resolveAdblockOptions(false), null);
	const def = resolveAdblockOptions(undefined, '/res.json', '/snap.dat');
	assert.ok(def);
	assert.equal(def.byDefault, true);
	assert.equal(def.resources, '/res.json');
	assert.equal(def.snapshot, '/snap.dat');
	assert.ok(def.lists.length > 0);
	assert.equal(def.refreshMs, 24 * 3600_000);

	const custom = resolveAdblockOptions({
		lists: ['https://example.test/list.txt'],
		refresh: 2,
		cosmetic: false,
		mode: 'replace',
		maxSlots: 3.9,
		sdkShims: false,
		lazyMount: true,
	});
	assert.ok(custom);
	assert.deepEqual(custom.lists, [{ url: 'https://example.test/list.txt' }]);
	assert.equal(custom.refreshMs, 2 * 3600_000);
	assert.equal(custom.cosmetic, false);
	assert.equal(custom.mode, 'replace');
	assert.equal(custom.maxSlots, 3);
	assert.equal(custom.sdkShims, false);
	assert.equal(custom.lazyMount, true);
});
