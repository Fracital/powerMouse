import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { promptSink } from './src/transport/promptSink.ts';
				export {
					INLINE_MAX,
					isPortBody,
					shortLength,
					readShort,
				} from './src/transport/bodyPort.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('promptSink: writes synchronously in order, copies subviews, and propagates failure', async () => {
	const { promptSink } = await loadModules();
	const seen = [];
	let failNext = false;
	const underlying = new WritableStream({
		write(chunk) {
			if (failNext) throw new Error('sink dead');
			seen.push(new Uint8Array(chunk));
		},
	});

	const wrapped = promptSink(underlying);
	assert.equal(wrapped.locked, false);
	const writer = wrapped.getWriter();

	const backing = new Uint8Array([1, 2, 3, 4]);
	const sub = backing.subarray(1, 3);
	const writeP = writer.write(sub);
	// Mutating backing after write() must not corrupt the copied slice
	backing[1] = 99;
	await writeP;

	// Reading ready switches writer into synchronous Settled thenable mode
	let syncCalled = false;
	writer.ready.then(() => {
		syncCalled = true;
	});
	assert.equal(syncCalled, true);

	failNext = true;
	await writer.write(new Uint8Array([5]));
	await new Promise((resolve) => setTimeout(resolve, 10));
	let caught = null;
	writer.ready.catch((err) => {
		caught = err;
	});
	assert.equal(caught?.message, 'sink dead');
	assert.deepEqual([...seen[0]], [2, 3]);

	writer.releaseLock();
});

test('bodyPort: isPortBody, shortLength, and readShort inline vs spill paths', async () => {
	const { INLINE_MAX, isPortBody, shortLength, readShort } =
		await loadModules();

	assert.equal(isPortBody(null), false);
	assert.equal(isPortBody({ $stompBodyPort: null }), false);
	assert.equal(isPortBody({ $stompBodyPort: {} }), true);

	assert.equal(shortLength([['Content-Length', ` ${INLINE_MAX} `]]), true);
	assert.equal(
		shortLength([['content-length', String(INLINE_MAX + 1)]]),
		false,
	);
	assert.equal(shortLength([['content-length', '12x']]), false);
	assert.equal(shortLength([['content-type', 'text/plain']]), false);

	// Single whole chunk ends inline
	const single = new Uint8Array([7, 8, 9]);
	const sRes = await readShort(
		new ReadableStream({
			start(c) {
				c.enqueue(single);
				c.close();
			},
		}),
	);
	assert.ok(sRes.whole instanceof ArrayBuffer);
	assert.deepEqual([...new Uint8Array(sRes.whole)], [7, 8, 9]);

	// Multiple short chunks concatenate inline
	const mRes = await readShort(
		new ReadableStream({
			start(c) {
				c.enqueue(new Uint8Array([1, 2]));
				c.enqueue(new Uint8Array([3, 4]));
				c.close();
			},
		}),
	);
	assert.ok(mRes.whole instanceof ArrayBuffer);
	assert.deepEqual([...new Uint8Array(mRes.whole)], [1, 2, 3, 4]);

	// Oversized chunk spills to rest stream with already-read bytes preserved
	const big = new Uint8Array(INLINE_MAX + 5);
	big[0] = 42;
	big[big.length - 1] = 99;
	const bRes = await readShort(
		new ReadableStream({
			start(c) {
				c.enqueue(big);
				c.close();
			},
		}),
	);
	assert.equal(bRes.whole, null);
	const r = bRes.rest.getReader();
	const chunk = await r.read();
	assert.equal(chunk.done, false);
	assert.equal(chunk.value.byteLength, INLINE_MAX + 5);
	assert.equal(chunk.value[0], 42);
	assert.equal(chunk.value[chunk.value.length - 1], 99);
	assert.equal((await r.read()).done, true);
});
