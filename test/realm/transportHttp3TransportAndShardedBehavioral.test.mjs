import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-h3-shard-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export {
						blackholeDelay,
						h3RequestHeaders,
					} from './src/transport/http3/Http3Transport.ts';
					export { NETWORK_PARTITION } from './src/transport/networkPartition.ts';
					export { shardCount } from './src/transport/ShardedTransport.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

test('Http3Transport blackholeDelay and h3RequestHeaders enforce protocol defaults', async () => {
	const { mod, dir } = await loadModules();
	try {
		const floor = mod.blackholeDelay(0);
		assert.ok(floor > 0);
		assert.equal(mod.blackholeDelay(-10), floor);
		assert.ok(mod.blackholeDelay(1000) > mod.blackholeDelay(500));

		const postBytes = mod.h3RequestHeaders(
			'POST',
			[
				['X-Test', '1'],
				[mod.NETWORK_PARTITION, 'site-a'],
			],
			'application/json',
			new Uint8Array([1, 2, 3]),
		);
		const mapPost = Object.fromEntries(postBytes);
		assert.equal(mapPost['x-test'], '1');
		assert.equal(mapPost[mod.NETWORK_PARTITION], undefined);
		assert.equal(mapPost['content-type'], 'application/json');
		assert.equal(mapPost['content-length'], '3');
		assert.equal(typeof mapPost['user-agent'], 'string');

		const emptyPost = Object.fromEntries(
			mod.h3RequestHeaders('POST', [], null, null),
		);
		assert.equal(emptyPost['content-length'], '0');

		const emptyPut = Object.fromEntries(
			mod.h3RequestHeaders('PUT', [], null, null),
		);
		assert.equal(emptyPut['content-length'], '0');

		const emptyPatch = Object.fromEntries(
			mod.h3RequestHeaders('PATCH', [], null, null),
		);
		assert.equal(emptyPatch['content-length'], undefined);

		const streamBody = new ReadableStream();
		const streamPost = Object.fromEntries(
			mod.h3RequestHeaders(
				'POST',
				[['User-Agent', 'CustomAgent']],
				null,
				streamBody,
			),
		);
		assert.equal(streamPost['user-agent'], 'CustomAgent');
		assert.equal(streamPost['content-length'], undefined);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('ShardedTransport shardCount clamps max/start and handles invalid inputs', async () => {
	const { mod, dir } = await loadModules();
	try {
		assert.deepEqual(mod.shardCount(0), { max: 1, start: 1 });
		assert.deepEqual(mod.shardCount(99), { max: 16, start: 1 });
		assert.deepEqual(mod.shardCount({ max: 4, start: 8 }), {
			max: 4,
			start: 4,
		});
		assert.deepEqual(mod.shardCount({ max: 6, start: 2.9 }), {
			max: 6,
			start: 2,
		});
		const auto = mod.shardCount({ max: Number.NaN, start: Number.NaN });
		assert.ok(auto.max >= 1 && auto.max <= 16);
		assert.equal(auto.start, 1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
