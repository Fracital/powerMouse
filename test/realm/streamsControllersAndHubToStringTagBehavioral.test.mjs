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

test('stream controllers and BroadcastChannelHub expose Symbol.toStringTag', async () => {
	const {
		VirtualReadableStream,
		VirtualWritableStream,
		VirtualTransformStream,
		VirtualBroadcastChannelHub,
	} = await loadStreamsCrypto();

	let rCtrl;
	new VirtualReadableStream({
		start(c) {
			rCtrl = c;
		},
	});
	let wCtrl;
	new VirtualWritableStream({
		start(c) {
			wCtrl = c;
		},
	});
	let tCtrl;
	new VirtualTransformStream({
		start(c) {
			tCtrl = c;
		},
	});
	const hub = new VirtualBroadcastChannelHub();

	const cases = [
		[rCtrl, 'ReadableStreamDefaultController'],
		[wCtrl, 'WritableStreamDefaultController'],
		[tCtrl, 'TransformStreamDefaultController'],
		[hub, 'BroadcastChannelHub'],
	];

	for (const [instance, tag] of cases) {
		assert.equal(instance[Symbol.toStringTag], tag);
		assert.equal(Object.prototype.toString.call(instance), `[object ${tag}]`);
	}
});
