import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWave3AndBlob() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/realm/mdnWave3Platform.ts';
				export { VirtualBlob } from './src/realm/mdnWebPlatform.ts';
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

async function drainBytes(readable) {
	const reader = readable.getReader();
	const chunks = [];
	let total = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		chunks.push(value);
		total += value.byteLength;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		out.set(c, offset);
		offset += c.byteLength;
	}
	return out;
}

test('VirtualCompressionStream and VirtualDecompressionStream validate formats and roundtrip gzip/deflate/deflate-raw', async () => {
	const { VirtualCompressionStream, VirtualDecompressionStream } =
		await loadWave3AndBlob();

	assert.throws(() => new VirtualCompressionStream('brotli'), TypeError);
	assert.throws(() => new VirtualDecompressionStream('zip'), TypeError);

	const payload = new TextEncoder().encode(
		'hello stream compression '.repeat(20),
	);

	for (const format of ['gzip', 'deflate', 'deflate-raw']) {
		const comp = new VirtualCompressionStream(format);
		const cw = comp.writable.getWriter();
		const compOut = drainBytes(comp.readable);
		await cw.write(payload.subarray(0, 50));
		await cw.write(payload.subarray(50));
		await cw.close();
		const compressed = await compOut;
		assert.ok(compressed.byteLength > 0);

		const decomp = new VirtualDecompressionStream(format);
		const dw = decomp.writable.getWriter();
		const decompOut = drainBytes(decomp.readable);
		await dw.write(compressed);
		await dw.close();
		const restored = await decompOut;
		assert.deepEqual(restored, payload);
	}

	const bad = new VirtualDecompressionStream('gzip');
	const bw = bad.writable.getWriter();
	const badRead = drainBytes(bad.readable);
	await assert.rejects(() => bw.write(new Uint8Array([0, 1, 2, 3, 4])));
	await assert.rejects(() => badRead);
});

test('VirtualFileReader supports all readAs modes, event order, and abort semantics', async () => {
	const { VirtualFileReader, VirtualBlob } = await loadWave3AndBlob();

	const blob = new VirtualBlob(['Hi!']);
	const reader = new VirtualFileReader();
	assert.equal(reader.readyState, VirtualFileReader.EMPTY);

	const order = [];
	await new Promise((resolve) => {
		reader.onloadstart = () => order.push('loadstart');
		reader.onprogress = () => order.push('progress');
		reader.onload = () => order.push('load');
		reader.onloadend = () => {
			order.push('loadend');
			resolve();
		};
		reader.readAsDataURL(blob);
	});
	assert.equal(reader.result, 'data:application/octet-stream;base64,SGkh');
	assert.deepEqual(order, ['loadstart', 'progress', 'load', 'loadend']);

	const typed = new VirtualBlob(['ok'], { type: 'text/plain' });
	await new Promise((resolve) => {
		reader.onloadend = resolve;
		reader.readAsDataURL(typed);
	});
	assert.equal(reader.result, 'data:text/plain;base64,b2s=');

	await new Promise((resolve) => {
		reader.onloadend = resolve;
		reader.readAsArrayBuffer(new VirtualBlob([new Uint8Array([10, 20, 30])]));
	});
	assert.deepEqual(Array.from(new Uint8Array(reader.result)), [10, 20, 30]);

	await new Promise((resolve) => {
		reader.onloadend = resolve;
		reader.readAsText(new VirtualBlob(['café']), '');
	});
	assert.equal(reader.result, 'café');

	await new Promise((resolve) => {
		reader.onloadend = resolve;
		reader.readAsBinaryString(new VirtualBlob([new Uint8Array([65, 66, 255])]));
	});
	assert.equal(reader.result, 'AB\xff');

	// abort() while DONE clears result without firing abort.
	let abortFired = false;
	reader.onabort = () => {
		abortFired = true;
	};
	reader.abort();
	assert.equal(reader.result, null);
	assert.equal(abortFired, false);

	// abort() while LOADING fires abort and loadend.
	const abortEvents = [];
	const r2 = new VirtualFileReader();
	r2.onabort = () => abortEvents.push('abort');
	r2.onloadend = () => abortEvents.push('loadend');
	r2.readAsText(new VirtualBlob(['cancel-me']));
	assert.equal(r2.readyState, VirtualFileReader.LOADING);
	r2.abort();
	assert.equal(r2.readyState, VirtualFileReader.DONE);
	assert.equal(r2.result, null);
	assert.deepEqual(abortEvents, ['abort', 'loadend']);
});
