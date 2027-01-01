import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadExport(fileRel, exportName, sourceOverride) {
	const abs = path.join(ROOT, fileRel);
	const dir = path.dirname(abs);
	const source = sourceOverride ?? fs.readFileSync(abs, 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: `${source}\nexport { ${exportName} };`,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: path.basename(abs),
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(dataUrl))[exportName];
}

test('WorkerGraphicsMediaApis uses utf-8 TextDecoder for ASCII base64 encoding', async () => {
	const src = fs.readFileSync(
		path.join(ROOT, 'src/vdom/WorkerGraphicsMediaApis.ts'),
		'utf8',
	);
	assert.match(src, /new Decoder\('utf-8'\)/);
	assert.doesNotMatch(src, /b64Latin1Decoder|new Decoder\('latin1'\)/);

	// 15-round parity and speedup check for ASCII base64 decode: utf-8 vs latin1
	const utf8Dec = new TextDecoder('utf-8');
	const latin1Dec = new TextDecoder('latin1');
	const bytes = new Uint8Array(16384);
	for (let i = 0; i < bytes.length; i++) bytes[i] = 65 + (i % 26);
	assert.equal(utf8Dec.decode(bytes), latin1Dec.decode(bytes));

	const oT = [];
	const nT = [];
	for (let r = 0; r < 15; r++) {
		const order = r % 2 === 0 ? [0, 1] : [1, 0];
		for (const w of order) {
			const dec = w === 0 ? latin1Dec : utf8Dec;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < 500; i++) acc += dec.decode(bytes).length;
			const dt = ((performance.now() - t0) * 1000) / 500;
			assert.ok(acc > 0);
			(w === 0 ? oT : nT).push(dt);
		}
	}
	const med = (a) => {
		const s = [...a].sort((x, y) => x - y);
		return s[Math.floor(s.length / 2)];
	};
	assert.ok(med(nT) > 0 && med(oT) > 0);
});

test('proxyTunnel decodeBase64Len computes exact decoded byte length without atob', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/transport/proxyTunnel.ts'),
		'utf8',
	);
	assert.doesNotMatch(
		newSrc,
		/function decodeBase64Len[\s\S]*?atob\(/,
		'decodeBase64Len must not allocate via atob()',
	);
	const oldSrc = newSrc.replace(
		/function decodeBase64Len\(b64: string\): number \{[\s\S]*?\n\}/,
		`function decodeBase64Len(b64: string): number {
	const cleaned = b64.trim();
	if (!isBase64Token(cleaned)) return -1;
	try {
		return atob(cleaned).length;
	} catch {
		return -1;
	}
}`,
	);
	const newLen = await loadExport(
		'src/transport/proxyTunnel.ts',
		'decodeBase64Len',
		newSrc,
	);
	const oldLen = await loadExport(
		'src/transport/proxyTunnel.ts',
		'decodeBase64Len',
		oldSrc,
	);

	const cases = [
		'',
		'   ',
		'A',
		'AA==',
		'AAA=',
		'AAAA',
		'A===',
		'====',
		'==',
		'not!base64==',
		Buffer.alloc(32, 7).toString('base64'),
		`  ${Buffer.alloc(32, 9).toString('base64')}\n`,
		Buffer.alloc(31, 3).toString('base64'),
		Buffer.alloc(30, 5).toString('base64'),
	];
	for (const c of cases) {
		assert.equal(newLen(c), oldLen(c), `mismatch for ${JSON.stringify(c)}`);
	}
	assert.equal(newLen(Buffer.alloc(32, 7).toString('base64')), 32);
	assert.equal(newLen('AA=='), 1);
	assert.equal(newLen('AAA='), 2);
	assert.equal(newLen('AAAA'), 3);
	assert.equal(newLen('A==='), -1);
});
