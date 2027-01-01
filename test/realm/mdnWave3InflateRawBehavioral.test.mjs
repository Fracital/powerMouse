import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDecompressionStream } from './src/realm/mdnWave3Platform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

async function decompressViaStream(DecompressionStream, format, compressed) {
	const ds = new DecompressionStream(format);
	const writer = ds.writable.getWriter();
	const reader = ds.readable.getReader();
	const writeP = writer
		.write(new Uint8Array(compressed))
		.then(() => writer.close());
	const chunks = [];
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	await writeP;
	return Buffer.concat(chunks);
}

test('inflateRaw with inlined BitReader + Uint8Array buffer matches zlib across empty, stored, overlapping, html, and binary streams', async () => {
	const { VirtualDecompressionStream: DS } = await loadModule();

	const htmlUnit =
		'<div class="card"><h2>Title</h2><p>Hello world 12345</p></div>\n';
	const html16k = Buffer.from(htmlUnit.repeat(260));
	const html64k = Buffer.from(htmlUnit.repeat(1040));
	const bin16k = Buffer.alloc(16384);
	for (let i = 0; i < bin16k.length; i++) bin16k[i] = (i * 131 + 17) & 255;
	const overlap = Buffer.from('abc'.repeat(5000));

	const inputs = [
		Buffer.alloc(0),
		Buffer.from('hi'),
		overlap,
		html16k,
		html64k,
		bin16k,
	];

	for (const raw of inputs) {
		assert.deepEqual(
			await decompressViaStream(DS, 'deflate-raw', deflateRawSync(raw)),
			raw,
		);
		assert.deepEqual(
			await decompressViaStream(DS, 'deflate', deflateSync(raw)),
			raw,
		);
		assert.deepEqual(await decompressViaStream(DS, 'gzip', gzipSync(raw)), raw);
	}
	// Stored block (level 0)
	assert.deepEqual(
		await decompressViaStream(
			DS,
			'deflate-raw',
			deflateRawSync(html16k, { level: 0 }),
		),
		html16k,
	);
});
