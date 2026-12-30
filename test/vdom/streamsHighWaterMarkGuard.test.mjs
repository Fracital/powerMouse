import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

test('normalizeHighWaterMark coerces value once on invalid RangeError', async () => {
	const out = await esbuild.build({
		entryPoints: ['src/realm/mdnStreamsCrypto.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`
	);
	let calls = 0;
	const neg = {
		valueOf() {
			calls++;
			return -1;
		},
	};
	assert.throws(
		() => new mod.VirtualReadableStream({}, { highWaterMark: neg }),
		RangeError,
	);
	assert.equal(calls, 1);
});
