import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadStreams() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualReadableStream,
					VirtualTransformStream,
					VirtualWritableStream,
				} from './src/realm/mdnStreamsCrypto.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualReadableStream, VirtualTransformStream, and VirtualWritableStream handle pipeThrough, pipeTo, tee, and cancel', async () => {
	const {
		VirtualReadableStream,
		VirtualTransformStream,
		VirtualWritableStream,
	} = await loadStreams();

	// pipeThrough + pipeTo transforms chunks in order.
	const src = new VirtualReadableStream({
		start(controller) {
			controller.enqueue('a');
			controller.enqueue('b');
			controller.enqueue('c');
			controller.close();
		},
	});
	const upper = new VirtualTransformStream({
		transform(chunk, controller) {
			controller.enqueue(String(chunk).toUpperCase());
		},
	});
	const collected = [];
	const sink = new VirtualWritableStream({
		write(chunk) {
			collected.push(chunk);
		},
	});
	await src.pipeThrough(upper).pipeTo(sink);
	assert.deepEqual(collected, ['A', 'B', 'C']);

	// tee() duplicates the stream independently.
	const orig = new VirtualReadableStream({
		start(controller) {
			controller.enqueue(1);
			controller.enqueue(2);
			controller.close();
		},
	});
	const [b1, b2] = orig.tee();
	const readAll = async (stream) => {
		const reader = stream.getReader();
		const out = [];
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			out.push(value);
		}
		return out;
	};
	assert.deepEqual(await Promise.all([readAll(b1), readAll(b2)]), [
		[1, 2],
		[1, 2],
	]);

	// cancel() invokes underlying source cancel callback with reason.
	let cancelReason;
	const cancelable = new VirtualReadableStream({
		cancel(reason) {
			cancelReason = reason;
		},
	});
	await cancelable.cancel('stop-now');
	assert.equal(cancelReason, 'stop-now');
});
