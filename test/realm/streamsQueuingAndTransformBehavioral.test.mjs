import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadStreams() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualByteLengthQueuingStrategy,
				VirtualCountQueuingStrategy,
				VirtualTransformStream,
			} from './src/realm/mdnStreamsCrypto.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnStreamsCrypto.ts queuing strategies and TransformStream behavioral', () => {
	test('VirtualByteLengthQueuingStrategy and VirtualCountQueuingStrategy validate init and compute sizes', async () => {
		const { VirtualByteLengthQueuingStrategy, VirtualCountQueuingStrategy } =
			await loadStreams();

		assert.throws(
			() => new VirtualByteLengthQueuingStrategy({}),
			/requires an object with highWaterMark/,
		);
		const bl = new VirtualByteLengthQueuingStrategy({ highWaterMark: '16' });
		assert.equal(bl.highWaterMark, 16);
		assert.equal(bl.size(new Uint8Array(5)), 5);
		assert.equal(bl.size(new ArrayBuffer(12)), 12);
		assert.equal(Number.isNaN(Number(bl.size({}))), true);

		assert.throws(
			() => new VirtualCountQueuingStrategy(null),
			/requires an object with highWaterMark/,
		);
		const cnt = new VirtualCountQueuingStrategy({ highWaterMark: 4 });
		assert.equal(cnt.highWaterMark, 4);
		assert.equal(cnt.size('anything'), 1);
		assert.equal(cnt.size(undefined), 1);
	});

	test('VirtualTransformStream runs identity, start/transform/flush, terminate, and error paths', async () => {
		const { VirtualTransformStream } = await loadStreams();

		// Identity transform.
		const identity = new VirtualTransformStream();
		const idWriter = identity.writable.getWriter();
		const idReader = identity.readable.getReader();
		await idWriter.write('a');
		await idWriter.write('b');
		await idWriter.close();
		const idOut = [];
		while (true) {
			const { value, done } = await idReader.read();
			if (done) break;
			idOut.push(value);
		}
		assert.deepEqual(idOut, ['a', 'b']);

		// Custom start, transform, flush.
		const seenDesiredSizes = [];
		const upper = new VirtualTransformStream({
			start(controller) {
				seenDesiredSizes.push(controller.desiredSize);
				controller.enqueue('HEAD');
			},
			transform(chunk, controller) {
				controller.enqueue(String(chunk).toUpperCase());
			},
			flush(controller) {
				controller.enqueue('TAIL');
			},
		});
		const w = upper.writable.getWriter();
		const r = upper.readable.getReader();
		await w.write('hi');
		await w.write('bye');
		await w.close();
		const out = [];
		while (true) {
			const { value, done } = await r.read();
			if (done) break;
			out.push(value);
		}
		assert.equal(typeof seenDesiredSizes[0], 'number');
		assert.deepEqual(out, ['HEAD', 'HI', 'BYE', 'TAIL']);

		// Terminate closes readable and errors writable.
		const term = new VirtualTransformStream({
			transform(chunk, controller) {
				if (chunk === 'stop') {
					controller.terminate();
					return;
				}
				controller.enqueue(chunk);
			},
		});
		const tw = term.writable.getWriter();
		const tr = term.readable.getReader();
		await tw.write('ok');
		await tw.write('stop');
		assert.deepEqual(await tr.read(), { value: 'ok', done: false });
		assert.deepEqual(await tr.read(), { value: undefined, done: true });
		await assert.rejects(() => tw.write('after'), /terminated/);

		// Error in start rejects both sides.
		const bad = new VirtualTransformStream({
			start() {
				throw new RangeError('bad start');
			},
		});
		await assert.rejects(() => bad.readable.getReader().read(), /bad start/);
		await assert.rejects(
			() => bad.writable.getWriter().write('x'),
			/bad start/,
		);
	});
});
