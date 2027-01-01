import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEncoder() {
	const src = fs.readFileSync('src/server/extensions/registry.ts', 'utf8');
	const start = src.indexOf('const B64_CHARS =');
	const end = src.indexOf('\nconst CHROME_EXT_URL_RE');
	assert.ok(start !== -1 && end !== -1 && end > start);
	const snippet = `${src.slice(start, end)}\nexport { bytesToBase64 };\n`;
	const result = await esbuild.build({
		stdin: {
			contents: snippet,
			loader: 'ts',
			resolveDir: process.cwd(),
			sourcefile: 'registry-b64.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('extensions registry bytesToBase64 fast path matches Buffer base64 across padding and chunk boundaries', async () => {
	const { bytesToBase64 } = await loadEncoder();

	for (const size of [0, 1, 2, 3, 4, 5, 32, 1024, 16384, 32768, 40000]) {
		const bytes = new Uint8Array(size);
		for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 13) & 255;
		const expected = Buffer.from(bytes).toString('base64');
		assert.equal(bytesToBase64(bytes), expected, `mismatch at size ${size}`);
	}

	// Subarray views with non-zero byteOffset encode only their slice
	const backing = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
	const slice = backing.subarray(2, 6);
	assert.equal(bytesToBase64(slice), Buffer.from(slice).toString('base64'));
});
