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

test('stream, queuing strategy, and MessageChannel classes expose Symbol.toStringTag', async () => {
	const {
		VirtualReadableStream,
		VirtualWritableStream,
		VirtualTransformStream,
		VirtualByteLengthQueuingStrategy,
		VirtualCountQueuingStrategy,
		VirtualMessageChannel,
	} = await loadStreamsCrypto();

	const cases = [
		[new VirtualReadableStream(), 'ReadableStream'],
		[new VirtualWritableStream(), 'WritableStream'],
		[new VirtualTransformStream(), 'TransformStream'],
		[
			new VirtualByteLengthQueuingStrategy({ highWaterMark: 16 }),
			'ByteLengthQueuingStrategy',
		],
		[
			new VirtualCountQueuingStrategy({ highWaterMark: 1 }),
			'CountQueuingStrategy',
		],
		[new VirtualMessageChannel(), 'MessageChannel'],
	];

	for (const [instance, tag] of cases) {
		assert.equal(instance[Symbol.toStringTag], tag);
		assert.equal(Object.prototype.toString.call(instance), `[object ${tag}]`);
	}
});
