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

test('VirtualTransformStream reads start, transform, and flush getters only once', async () => {
	const { VirtualTransformStream } = await loadModule();
	const counts = { start: 0, transform: 0, flush: 0 };
	const out = [];

	const ts = new VirtualTransformStream({
		get start() {
			counts.start++;
			return () => {};
		},
		get transform() {
			counts.transform++;
			return (chunk, controller) => {
				controller.enqueue(chunk.toUpperCase());
			};
		},
		get flush() {
			counts.flush++;
			return (controller) => {
				controller.enqueue('!');
			};
		},
	});

	assert.deepEqual(counts, { start: 1, transform: 1, flush: 1 });

	const reader = ts.readable.getReader();
	const readAll = (async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			out.push(value);
		}
	})();

	const writer = ts.writable.getWriter();
	await writer.write('a');
	await writer.write('b');
	await writer.close();
	await readAll;

	assert.deepEqual(out, ['A', 'B', '!']);
	assert.deepEqual(counts, { start: 1, transform: 1, flush: 1 });
});
