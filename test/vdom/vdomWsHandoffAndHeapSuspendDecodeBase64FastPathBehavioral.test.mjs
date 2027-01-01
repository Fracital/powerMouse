import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

async function loadWsDecode() {
	const src = fs.readFileSync('src/vdom/wsHandoff.ts', 'utf8');
	const start = src.indexOf('const B64_VALID_RE =');
	const end = src.indexOf('\n// -----', start);
	const fallbackEnd = src.indexOf('\nexport ', start);
	const sliceEnd =
		end !== -1 && (fallbackEnd === -1 || end < fallbackEnd) ? end : fallbackEnd;
	assert.ok(start !== -1 && sliceEnd > start);
	const snippet = `import { decodeBase64 } from './src/base64.ts';\n${src.slice(start, sliceEnd)}\nexport { decodeBase64ToArrayBuffer };\n`;
	const result = await esbuild.build({
		stdin: {
			contents: snippet,
			loader: 'ts',
			resolveDir: process.cwd(),
			sourcefile: 'ws-handoff-b64.ts',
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

test('wsHandoff decodeBase64ToArrayBuffer returns exact-sized ArrayBuffers and preserves lenient fallback', async () => {
	const { decodeBase64ToArrayBuffer } = await loadWsDecode();

	for (const size of [0, 1, 2, 3, 4, 32, 1024, 16384]) {
		const bytes = new Uint8Array(size);
		for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 13) & 255;
		const b64 = Buffer.from(bytes).toString('base64');
		const buf = decodeBase64ToArrayBuffer(b64);
		assert.equal(buf.byteLength, size, `byteLength mismatch at ${size}`);
		assert.deepEqual(new Uint8Array(buf), bytes, `bytes mismatch at ${size}`);
	}

	// Non-standard whitespace/padding still decodes via fallback
	const raw = new Uint8Array([1, 2, 3, 4, 5]);
	const b64 = Buffer.from(raw).toString('base64').replace(/=+$/, '');
	assert.deepEqual(new Uint8Array(decodeBase64ToArrayBuffer(` ${b64} `)), raw);
});

test('HeapSuspend base64ToBytes round-trips TypedArrays and ArrayBuffers via shared decodeBase64', async () => {
	const { suspendHeap, resumeHeap } = await loadBundle(
		'src/vdom/HeapSuspend.ts',
	);
	const { VirtualDocument } = await loadBundle('src/vdom/VirtualDOM.ts');

	const sizes = [0, 1, 2, 3, 32, 1024, 16384];
	const src = { Object };
	for (const size of sizes) {
		const u8 = new Uint8Array(size);
		for (let i = 0; i < size; i++) u8[i] = (i * 53 + 7) & 255;
		src[`u_${size}`] = u8;
		src[`b_${size}`] = u8.slice().buffer;
	}

	const heap = suspendHeap({
		globalObject: src,
		document: new VirtualDocument(),
		baselineGlobalKeys: new Set(['Object']),
		now: 1000,
	});
	const dst = { Object };
	resumeHeap({ heap, globalObject: dst, document: new VirtualDocument() });

	for (const size of sizes) {
		assert.deepEqual(new Uint8Array(dst[`u_${size}`]), src[`u_${size}`]);
		assert.deepEqual(
			new Uint8Array(dst[`b_${size}`]),
			new Uint8Array(src[`b_${size}`]),
		);
	}
});
