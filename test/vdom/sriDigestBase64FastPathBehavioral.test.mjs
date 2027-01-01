import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadSriDigest() {
	const entry = path.join(ROOT, 'src/sriDigest.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/sriDigest.ts dataURLBytes decodes percent-encoded base64 without spread allocation', async () => {
	const { dataURLBytes } = await loadSriDigest();

	// Plain base64 fast path
	assert.deepEqual(
		dataURLBytes('data:text/plain;base64,SGVsbG8='),
		new TextEncoder().encode('Hello'),
	);

	// Percent-encoded base64 with ASCII whitespace (%20, %0A, %09, %0D, %0C) and padding (%3D)
	assert.deepEqual(
		dataURLBytes('data:text/plain;base64,SGVs%20bG%0A8%09%0D%0C%3D'),
		new TextEncoder().encode('Hello'),
	);

	// Larger percent-encoded base64 payload (> 8192 bytes)
	const payload = Buffer.alloc(10000, 0x61);
	const b64 = payload.toString('base64');
	const encoded = `${b64.slice(0, -1)}%3D`;
	assert.deepEqual(
		dataURLBytes(`data:application/octet-stream;base64,${encoded}`),
		new Uint8Array(payload),
	);

	// Non-ASCII byte inside base64 returns null
	assert.equal(dataURLBytes('data:text/plain;base64,SGVs%80bG8='), null);
	assert.equal(dataURLBytes('data:text/plain;base64,SGVs%FFbG8='), null);

	// Invalid base64 returns null
	assert.equal(dataURLBytes('data:text/plain;base64,***%20***'), null);

	// Non-base64 percent-encoded data URL still decodes raw bytes
	assert.deepEqual(
		dataURLBytes('data:text/plain,A%20B%21#frag'),
		new TextEncoder().encode('A B!'),
	);
});
