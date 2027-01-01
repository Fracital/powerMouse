import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSnippet(contents, sourcefile) {
	const result = await esbuild.build({
		stdin: {
			contents,
			loader: 'ts',
			resolveDir: process.cwd(),
			sourcefile,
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

const SIZES = [0, 1, 2, 3, 4, 5, 32, 1024, 16384, 32768, 40000];
const makeBuf = (size) => {
	const bytes = new Uint8Array(size);
	for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 13) & 255;
	return bytes;
};

test('base64 fast path matches Buffer base64 in pack.ts, objectLoads.ts, xhrParse.ts, and WorkerGraphicsMediaApis.ts', async () => {
	// 1. src/extensions/pack.ts
	const packSrc = fs.readFileSync('src/extensions/pack.ts', 'utf8');
	const packStart = packSrc.indexOf('const B64_CHARS =');
	const packEnd = packSrc.indexOf('\nfunction pem(');
	assert.ok(packStart !== -1 && packEnd > packStart);
	const { base64: packB64 } = await loadSnippet(
		`${packSrc.slice(packStart, packEnd)}\nexport { base64 };\n`,
		'pack-b64.ts',
	);

	// 2. src/inject/dom/objectLoads.ts
	const olSrc = fs.readFileSync('src/inject/dom/objectLoads.ts', 'utf8');
	const olStart = olSrc.indexOf('const B64_CHARS =');
	const olEnd = olSrc.indexOf('\n/**\n * The loads of a document');
	assert.ok(olStart !== -1 && olEnd > olStart);
	const { encodeBase64: olB64 } = await loadSnippet(
		`${olSrc.slice(olStart, olEnd)}\nexport { encodeBase64 };\n`,
		'objectLoads-b64.ts',
	);

	// 3. src/inject/dom/xhrParse.ts
	const xhrSrc = fs.readFileSync('src/inject/dom/xhrParse.ts', 'utf8');
	const xhrStart = xhrSrc.indexOf('\tconst B64_CHARS =');
	const xhrEnd = xhrSrc.indexOf('\n\tconst parseResponse:');
	assert.ok(xhrStart !== -1 && xhrEnd > xhrStart);
	const { base64: xhrB64 } = await loadSnippet(
		`const EMPTY = []; const toBase64 = undefined; const realmBtoa = btoa; const client = { global: globalThis };\n${xhrSrc.slice(xhrStart, xhrEnd)}\nexport { base64 };\n`,
		'xhrParse-b64.ts',
	);

	// 4. src/vdom/WorkerGraphicsMediaApis.ts
	const wgSrc = fs.readFileSync('src/vdom/WorkerGraphicsMediaApis.ts', 'utf8');
	const wgStart = wgSrc.indexOf('const B64_CHARS =');
	const wgEnd = wgSrc.indexOf('\nfunction readNativeOffscreenPixelBuffer(');
	assert.ok(wgStart !== -1 && wgEnd > wgStart);
	const { encodeBytesToBase64: wgB64 } = await loadSnippet(
		`${wgSrc.slice(wgStart, wgEnd)}\nexport { encodeBytesToBase64 };\n`,
		'wg-b64.ts',
	);

	for (const size of SIZES) {
		const bytes = makeBuf(size);
		const expected = Buffer.from(bytes).toString('base64');
		assert.equal(packB64(bytes), expected, `pack mismatch at ${size}`);
		assert.equal(
			olB64(bytes, btoa),
			expected,
			`objectLoads mismatch at ${size}`,
		);
		assert.equal(
			xhrB64(bytes.buffer),
			expected,
			`xhrParse mismatch at ${size}`,
		);
		assert.equal(wgB64(bytes), expected, `wg mismatch at ${size}`);
	}
});
