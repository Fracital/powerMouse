import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

async function readAll(stream) {
	const reader = stream.getReader();
	const parts = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		parts.push(value);
		total += value.byteLength;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

test('promptSink: switches to synchronous Settled after ready read, copies subviews, and latches errors', async () => {
	const { promptSink } = await bundleAndImport('src/transport/promptSink.ts');
	const written = [];
	let failNext = false;
	const raw = new WritableStream({
		write(chunk) {
			if (failNext) return Promise.reject(new Error('sink-dead'));
			written.push(chunk);
			return Promise.resolve();
		},
	});

	const sink = promptSink(raw);
	assert.equal(sink.locked, false);
	const writer = sink.getWriter();

	// Before `ready` is read, write() returns a standard Promise.
	const full = new Uint8Array([10, 20, 30, 40]);
	const sub = full.subarray(1, 3);
	const r1 = writer.write(sub);
	assert.ok(r1 instanceof Promise);
	await r1;
	await new Promise((resolve) => setImmediate(resolve));
	assert.notEqual(written[0].buffer, full.buffer);
	assert.deepEqual([...written[0]], [20, 30]);

	// Reading `ready` flips to synchronous Settled thenable mode.
	let syncRan = false;
	writer.ready.then(() => {
		syncRan = true;
	});
	assert.equal(syncRan, true);

	let writeSyncRan = false;
	writer.write(new Uint8Array([50])).then(() => {
		writeSyncRan = true;
	});
	assert.equal(writeSyncRan, true);

	// Failure latches onto subsequent ready and write calls.
	failNext = true;
	writer.write(new Uint8Array([60]));
	await new Promise((resolve) => setTimeout(resolve, 10));
	let sawErr = null;
	writer.ready.catch((err) => {
		sawErr = err;
	});
	assert.match(String(sawErr), /sink-dead/);
	await assert.rejects(() => writer.write(new Uint8Array([70])), /sink-dead/);
	writer.releaseLock();
});

test('bodyPort: isPortBody, shortLength, readShort, and sendBody/receiveCounted', async () => {
	const mod = await bundleAndImport('src/transport/bodyPort.ts');
	assert.equal(mod.INLINE_MAX, 64 * 1024);
	assert.equal(mod.INLINE_ENCODED, '$stompEncoded');

	assert.equal(mod.isPortBody(null), false);
	assert.equal(mod.isPortBody({}), false);
	assert.equal(mod.isPortBody({ $stompBodyPort: {} }), true);

	assert.equal(mod.shortLength([['Content-Length', '1024']]), true);
	assert.equal(
		mod.shortLength([['content-length', String(mod.INLINE_MAX)]]),
		true,
	);
	assert.equal(
		mod.shortLength([['Content-Length', String(mod.INLINE_MAX + 1)]]),
		false,
	);
	assert.equal(mod.shortLength([['Content-Length', 'abc']]), false);
	assert.equal(mod.shortLength([]), false);

	// Short body completes inline.
	const small = await mod.readShort(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2]));
				controller.enqueue(new Uint8Array([3, 4]));
				controller.close();
			},
		}),
	);
	assert.ok(small.whole instanceof ArrayBuffer);
	assert.deepEqual([...new Uint8Array(small.whole)], [1, 2, 3, 4]);

	// Body exceeding INLINE_MAX falls back to streaming without losing bytes.
	const bigChunk = new Uint8Array(mod.INLINE_MAX + 10);
	bigChunk.fill(7);
	const big = await mod.readShort(
		new ReadableStream({
			start(controller) {
				controller.enqueue(bigChunk);
				controller.close();
			},
		}),
	);
	assert.equal(big.whole, null);
	const bigOut = await readAll(big.rest);
	assert.equal(bigOut.byteLength, mod.INLINE_MAX + 10);
	assert.equal(bigOut[0], 7);
	assert.equal(bigOut[bigOut.byteLength - 1], 7);

	// sendBody + receiveCounted round-trips chunks and encoded byte count.
	const portBody = mod.sendBody(
		new ReadableStream({
			start(controller) {
				controller.enqueue(new Uint8Array([1, 2, 3]));
				controller.enqueue(new Uint8Array([4, 5]));
				controller.close();
			},
		}),
		true,
		() => 99,
	);
	let settled = false;
	const received = mod.receiveCounted(portBody, () => {
		settled = true;
	});
	const bytes = await readAll(received.body);
	assert.deepEqual([...bytes], [1, 2, 3, 4, 5]);
	assert.equal(settled, true);
	assert.equal(received.encodedBytes(), 99);
});
