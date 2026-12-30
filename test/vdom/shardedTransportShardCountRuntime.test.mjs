import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadShardCount() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/ShardedTransport.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).shardCount;
}

test('shardCount clamps numeric and object shard bounds and handles non-finite inputs', async () => {
	const shardCount = await loadShardCount();
	assert.deepEqual(shardCount(0), { max: 1, start: 1 });
	assert.deepEqual(shardCount(-5), { max: 1, start: 1 });
	assert.deepEqual(shardCount(100), { max: 16, start: 1 });
	assert.deepEqual(shardCount(3.9), { max: 3, start: 1 });
	assert.deepEqual(shardCount({ max: 4, start: 10 }), { max: 4, start: 4 });
	assert.deepEqual(shardCount({ max: 6, start: 0 }), { max: 6, start: 1 });
	assert.deepEqual(shardCount({ max: 6, start: Number.NaN }), {
		max: 6,
		start: 1,
	});
	const auto = shardCount(undefined);
	assert.ok(auto.max >= 1 && auto.max <= 16);
	assert.equal(auto.start, 1);
	assert.deepEqual(shardCount(null), auto);
	assert.deepEqual(shardCount(Number.POSITIVE_INFINITY), auto);
	assert.deepEqual(shardCount(Number.NaN), auto);
});
