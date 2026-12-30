import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualReadableStream and VirtualWritableStream read strategy.size once', async () => {
	const { VirtualReadableStream, VirtualWritableStream } = await loadModule();

	let readSizeCalls = 0;
	new VirtualReadableStream(
		{},
		{
			highWaterMark: 1,
			get size() {
				readSizeCalls += 1;
				return () => 1;
			},
		},
	);
	assert.equal(readSizeCalls, 1);

	let writeSizeCalls = 0;
	new VirtualWritableStream(
		{},
		{
			highWaterMark: 1,
			get size() {
				writeSizeCalls += 1;
				return () => 1;
			},
		},
	);
	assert.equal(writeSizeCalls, 1);
});
