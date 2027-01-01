import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAdler() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				import * as fs from 'node:fs';
				const src = fs.readFileSync('src/realm/mdnWave3Platform.ts', 'utf8');
				const m = src.match(/function computeAdler32\\([\\s\\S]*?\\n\\}/);
				if (!m) throw new Error('computeAdler32 not found');
				const fnSrc = m[0].replace('data: Uint8Array', 'data').replace('): number', ')');
				export const computeAdler32 = new Function('return ' + fnSrc)();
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

function refAdler32(data) {
	let s1 = 1;
	let s2 = 0;
	for (let i = 0; i < data.length; i++) {
		s1 = (s1 + data[i]) % 65521;
		s2 = (s2 + s1) % 65521;
	}
	return ((s2 << 16) | s1) >>> 0;
}

test('computeAdler32 5552-byte lazy chunking + 4x unroll matches reference across edge and large lengths', async () => {
	const { computeAdler32 } = await loadAdler();

	for (const len of [0, 1, 2, 3, 4, 5, 5551, 5552, 5553, 11104]) {
		const buf = new Uint8Array(len).fill(0xff);
		assert.equal(computeAdler32(buf), refAdler32(buf), `all-0xff len=${len}`);
	}

	for (const len of [1024, 16384, 65536, 262144]) {
		const buf = new Uint8Array(len);
		for (let i = 0; i < len; i++) buf[i] = (i * 131 + 17) & 255;
		assert.equal(computeAdler32(buf), refAdler32(buf), `pattern len=${len}`);
	}
});
