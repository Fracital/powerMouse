import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

function refFnv1a64(bytes) {
	let hash = 0xcbf29ce484222325n;
	const prime = 0x100000001b3n;
	const mask = 0xffffffffffffffffn;
	for (let i = 0; i < bytes.length; i++) {
		hash ^= BigInt(bytes[i]);
		hash = (hash * prime) & mask;
	}
	return hash;
}

async function loadFn() {
	const src = fs.readFileSync('src/vdom/JsToWasm.ts', 'utf8');
	const start = src.indexOf('function fnv1a64Bytes(');
	assert.ok(start >= 0, 'fnv1a64Bytes not found');
	const end = src.indexOf('\n// ', start);
	assert.ok(end > start, 'fnv1a64Bytes end not found');
	const result = await esbuild.build({
		stdin: {
			contents: `${src.slice(start, end)}\nexport { fnv1a64Bytes };`,
			resolveDir: process.cwd(),
			loader: 'ts',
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

test('JsToWasm fnv1a64Bytes matches BigInt reference for empty, foobar, and 64KB buffers', async () => {
	const { fnv1a64Bytes } = await loadFn();
	assert.equal(fnv1a64Bytes(new Uint8Array(0)), 0xcbf29ce484222325n);
	assert.equal(
		fnv1a64Bytes(new TextEncoder().encode('foobar')),
		0x85944171f73967e8n,
	);

	for (const len of [1, 7, 255, 256, 4096, 65536]) {
		const buf = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			buf[i] = (i * 97 + 31) & 0xff;
		}
		assert.equal(
			fnv1a64Bytes(buf),
			refFnv1a64(buf),
			`fnv1a64Bytes mismatch for len=${len}`,
		);
	}
});
