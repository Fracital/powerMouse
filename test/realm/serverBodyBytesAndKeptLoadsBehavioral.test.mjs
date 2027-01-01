import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('BodyBytes handles empty, single, multi-chunk, handOver, and non-Uint8Array errors', async () => {
	const { BodyBytes } = loadTs('src/server/bodyBytes.ts');

	const empty = new BodyBytes([]);
	assert.equal(empty.size, 0);
	assert.equal(empty.bytes.byteLength, 0);
	assert.equal(empty.handOver().byteLength, 0);

	const backing = new Uint8Array([9, 1, 2, 3, 9]);
	const single = new BodyBytes([backing.subarray(1, 4)]);
	assert.equal(single.size, 3);
	assert.deepEqual(Array.from(single.bytes), [1, 2, 3]);
	const copied = single.handOver();
	assert.deepEqual(Array.from(new Uint8Array(copied)), [1, 2, 3]);
	assert.notEqual(copied, backing.buffer);

	const multi = new BodyBytes([
		new Uint8Array([1, 2]),
		new Uint8Array([]),
		new Uint8Array([3, 4]),
	]);
	assert.equal(multi.size, 4);
	assert.deepEqual(Array.from(multi.bytes), [1, 2, 3, 4]);
	const owned = multi.handOver();
	assert.equal(owned, multi.bytes.buffer);

	const resp = new Response(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([5, 6]));
				controller.close();
			},
		}),
	);
	const read = await BodyBytes.read(resp);
	assert.equal(read.size, 2);
	assert.deepEqual(Array.from(read.bytes), [5, 6]);

	await assert.rejects(
		() =>
			BodyBytes.read({
				body: new ReadableStream({
					start(controller) {
						controller.enqueue('not-bytes');
						controller.close();
					},
				}),
			}),
		TypeError,
	);
});

test('keptLoads strips fragments, keeps order per URL, and registers route', () => {
	const { keptLoads, noteKeptLoad, registerKeptLoads } = loadTs(
		'src/server/keptLoads.ts',
	);

	assert.deepEqual(keptLoads([]), []);
	assert.deepEqual(keptLoads(['https://proxy.test/a.js']), [[]]);

	noteKeptLoad('https://proxy.test/a.js#frag1', 1, undefined);
	noteKeptLoad('https://proxy.test/a.js#frag2', 2, undefined);

	const got = keptLoads([
		'https://proxy.test/a.js#other',
		'https://proxy.test/miss.js',
	]);
	assert.equal(got.length, 2);
	assert.deepEqual(
		got[0].map((entry) => entry[1]),
		[1, 2],
	);
	assert.deepEqual(got[1], []);

	const router = { routes: new Map() };
	registerKeptLoads(router);
	assert.equal(router.routes.size, 1);
});
