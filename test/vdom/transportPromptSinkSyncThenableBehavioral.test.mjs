import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPromptSink() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/promptSink.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('promptSink returns a Promise until ready is read, then Settled with sync callbacks', async () => {
	const { promptSink } = await loadPromptSink();
	const received = [];
	const stream = new WritableStream({
		write(chunk) {
			received.push(chunk);
		},
	});
	const wrapped = promptSink(stream);
	assert.equal(wrapped.locked, false);
	const writer = wrapped.getWriter();

	// Before ready is read, write() returns a real Promise
	const raw = new Uint8Array([10, 20, 30, 40]);
	const slice = raw.subarray(1, 3);
	const p1 = writer.write(slice);
	assert.ok(p1 instanceof Promise);
	let syncRan = false;
	p1.then(() => {
		syncRan = true;
	});
	assert.equal(syncRan, false);
	await p1;
	assert.equal(syncRan, true);

	// Subarray view must be copied so mutating the backing buffer does not corrupt it
	raw[1] = 99;
	assert.deepEqual(received[0], new Uint8Array([20, 30]));

	// Once ready is read, write() returns a synchronous Settled thenable
	let readySync = false;
	writer.ready.then(() => {
		readySync = true;
	});
	assert.equal(readySync, true);

	let writeSync = false;
	const s = writer.write(new Uint8Array([1, 2]));
	assert.equal(s instanceof Promise, false);
	s.then(() => {
		writeSync = true;
	});
	assert.equal(writeSync, true);
	await writer.close();
});

test('promptSink latches stream write failures onto ready and subsequent writes', async () => {
	const { promptSink } = await loadPromptSink();
	const boom = new Error('transport closed');
	const stream = new WritableStream({
		write() {
			throw boom;
		},
	});
	const writer = promptSink(stream).getWriter();
	await writer.write(new Uint8Array([1]));
	// Allow the underlying write rejection microtask to latch
	await Promise.resolve();
	await Promise.resolve();

	let caughtWrite = null;
	await writer.write(new Uint8Array([2])).catch((err) => {
		caughtWrite = err;
	});
	assert.equal(caughtWrite, boom);

	let caughtReady = null;
	writer.ready.then(undefined, (err) => {
		caughtReady = err;
	});
	assert.equal(caughtReady, boom);
});
