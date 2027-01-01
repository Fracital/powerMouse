import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { asciiInto, bytesOf, seal, open } from './src/xorWire.ts';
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

test('asciiInto handles short, threshold, long ASCII, non-ASCII, surrogate, and overflow buffers', async () => {
	const { asciiInto, bytesOf, seal, open } = await loadModule();

	for (const len of [0, 1, 79, 127, 128, 342, 8000]) {
		const text = 'https://example.com/'
			.repeat(Math.ceil((len + 1) / 20))
			.slice(0, len);
		const buf = new Uint8Array(len + 8);
		const written = asciiInto(text, buf);
		assert.equal(written, len);
		for (let i = 0; i < len; i++) {
			assert.equal(
				buf[i],
				text.charCodeAt(i),
				`mismatch at ${i} for len=${len}`,
			);
		}
		if (len > 0) {
			assert.equal(asciiInto(text, new Uint8Array(len - 1)), -1);
		}
	}

	// Non-ASCII at start, middle, end, 2-byte, 3-byte, surrogate pair, lone surrogate
	for (const pos of [0, 64, 150, 299]) {
		for (const ch of ['\u0080', '\u00e9', '\u4e2d', '\u{1f600}', '\ud800']) {
			const base = 'a'.repeat(300);
			const text = base.slice(0, pos) + ch + base.slice(pos + ch.length);
			const buf = new Uint8Array(text.length);
			assert.equal(asciiInto(text, buf), -1, `pos=${pos}`);
			const wide = bytesOf(text);
			assert.equal(wide[0], 0xff);
			const encoded = seal(wide.slice(), 12345, 67890);
			assert.deepEqual(open(encoded, 12345, 67890), wide);
		}
	}
});
