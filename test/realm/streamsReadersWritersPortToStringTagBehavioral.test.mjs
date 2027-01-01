import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStreamsCrypto() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnStreamsCrypto.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('reader, writer, and MessagePort expose Symbol.toStringTag', async () => {
	const { VirtualReadableStream, VirtualWritableStream, VirtualMessagePort } =
		await loadStreamsCrypto();

	const reader = new VirtualReadableStream().getReader();
	const writer = new VirtualWritableStream().getWriter();
	const port = new VirtualMessagePort();

	const cases = [
		[reader, 'ReadableStreamDefaultReader'],
		[writer, 'WritableStreamDefaultWriter'],
		[port, 'MessagePort'],
	];

	for (const [instance, tag] of cases) {
		assert.equal(instance[Symbol.toStringTag], tag);
		assert.equal(Object.prototype.toString.call(instance), `[object ${tag}]`);
	}
});
