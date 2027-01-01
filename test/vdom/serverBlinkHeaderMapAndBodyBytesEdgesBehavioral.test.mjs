import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export { blinkHeaderHash, blinkHeaderMapOrder } from './src/server/blinkHeaderMap.ts';
		export { BodyBytes } from './src/server/bodyBytes.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-blink-bodybytes.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});

	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('blinkHeaderMap: rapidhash length branches, case folding, 24-bit non-zero, and table rehash ordering', async () => {
	const { blinkHeaderHash, blinkHeaderMapOrder } = await loadModules();

	// Single code unit, short, medium (17-32, 33-48 bytes UTF-16), and >48 bytes UTF-16
	const names = [
		'a',
		'te',
		'accept',
		'user-agent',
		'sec-ch-ua-mobile', // 16 units = 32 bytes
		'sec-ch-ua-platform', // 18 units = 36 bytes
		'sec-ch-ua-full-version-list', // 27 units = 54 bytes (>48)
		'x-very-long-custom-header-name-for-rapidhash-loop-check', // >96 bytes
	];
	for (const name of names) {
		const hLower = blinkHeaderHash(name);
		const hUpper = blinkHeaderHash(name.toUpperCase());
		assert.equal(hLower, hUpper);
		assert.ok(Number.isInteger(hLower) && hLower > 0 && hLower <= 0xffffff);
	}

	// Empty and single-element lists return input unchanged
	const empty = [];
	const one = ['accept'];
	assert.equal(blinkHeaderMapOrder(empty), empty);
	assert.equal(blinkHeaderMapOrder(one), one);

	// Multi-element ordering is deterministic across table doublings (8 -> 16 -> 32)
	const many = [
		'sec-ch-ua',
		'sec-ch-ua-mobile',
		'sec-ch-ua-platform',
		'user-agent',
		'x-h1',
		'x-h2',
		'x-h3',
		'x-h4',
		'x-h5',
		'x-h6',
		'x-h7',
		'x-h8',
	];
	const firstOrder = blinkHeaderMapOrder(many);
	const secondOrder = blinkHeaderMapOrder([...many]);
	assert.equal(firstOrder.length, many.length);
	assert.deepEqual([...firstOrder].sort(), [...many].sort());
	assert.deepEqual(firstOrder, secondOrder);
});

test('BodyBytes: empty/single/multi chunks, handOver detach rebuild, and BodyBytes.read guards', async () => {
	const { BodyBytes } = await loadModules();

	// Empty chunks
	const empty = new BodyBytes([new Uint8Array(0), new Uint8Array(0)]);
	assert.equal(empty.size, 0);
	assert.equal(empty.bytes.byteLength, 0);
	assert.equal(empty.handOver().byteLength, 0);

	// Single non-empty chunk: handOver returns a copy
	const full = new Uint8Array([10, 20, 30, 40]);
	const sub = full.subarray(1, 3);
	const single = new BodyBytes([new Uint8Array(0), sub]);
	assert.equal(single.size, 2);
	const singleBuf = single.handOver();
	assert.deepEqual([...new Uint8Array(singleBuf)], [20, 30]);
	assert.notEqual(singleBuf, full.buffer);
	// Detaching copy leaves single.bytes intact
	structuredClone(singleBuf, { transfer: [singleBuf] });
	assert.deepEqual([...single.bytes], [20, 30]);

	// Multi-chunk: handOver transfers joined buffer, bytes rebuilds from kept chunks
	const multi = new BodyBytes([
		new Uint8Array([1, 2]),
		new Uint8Array([3, 4, 5]),
	]);
	assert.equal(multi.size, 5);
	const multiBuf = multi.handOver();
	assert.equal(multiBuf, multi.bytes.buffer);
	structuredClone(multiBuf, { transfer: [multiBuf] });
	// Rebuilt cleanly after transfer detaches the first buffer
	assert.equal(multi.bytes.byteLength, 5);
	assert.deepEqual([...multi.bytes], [1, 2, 3, 4, 5]);

	// BodyBytes.read with null body
	const noBody = await BodyBytes.read(new Response(null, { status: 204 }));
	assert.equal(noBody.size, 0);

	// BodyBytes.read with valid multi-chunk stream (including empty chunk)
	const validStream = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(0));
			controller.enqueue(new Uint8Array([65, 66]));
			controller.enqueue(new Uint8Array([67]));
			controller.close();
		},
	});
	const readOk = await BodyBytes.read(new Response(validStream));
	assert.equal(readOk.size, 3);
	assert.deepEqual([...readOk.bytes], [65, 66, 67]);

	// BodyBytes.read rejects non-Uint8Array chunk and cancels stream
	let cancelled = false;
	const badStream = new ReadableStream({
		pull(controller) {
			controller.enqueue('not-bytes');
		},
		cancel() {
			cancelled = true;
		},
	});
	await assert.rejects(
		() => BodyBytes.read(new Response(badStream)),
		TypeError,
	);
	assert.equal(cancelled, true);
});
