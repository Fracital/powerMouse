import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

test('CLASSIC_IMPORT_CALL_RE pre-guard matches real dynamic imports and skips false positives', () => {
	const src = fs.readFileSync(
		path.join(rootDir, 'src/vdom/vdomWorker.ts'),
		'utf8',
	);
	assert.ok(
		src.includes(
			'const CLASSIC_IMPORT_CALL_RE = /\\bimport\\s*(?:\\(|\\/[/*])/;',
		),
	);
	assert.ok(src.includes('!CLASSIC_IMPORT_CALL_RE.test(code)'));

	const re = /\bimport\s*(?:\(|\/[/*])/;
	// Must match real dynamic imports (including comments between import and paren).
	assert.equal(re.test('import("./a.js")'), true);
	assert.equal(re.test('const x = import ("./a.js");'), true);
	assert.equal(re.test('import/*c*/("./a.js")'), true);
	assert.equal(re.test('import//c\n("./a.js")'), true);

	// Must skip false positives.
	assert.equal(re.test('color: red !important;'), false);
	assert.equal(re.test('const imported = 1;'), false);
	assert.equal(re.test('import x from "./static.js";'), false);
	assert.equal(re.test('const importantValue = 42;'), false);
	// Conservative on `$import(` (falls through to scanner, which ignores it).
	assert.equal(re.test('const fn = $import("./x.js");'), true);
});

test('CLASSIC_IMPORT_CALL_RE pre-guard beats full char scan on 44KB false-positive script', () => {
	const re = /\bimport\s*(?:\(|\/[/*])/;
	const chunk =
		'const css = ".a { color: red !important; }"; const imported = 1; const important = true;\n';
	const code = chunk.repeat(480);

	const fullScan = (s) => {
		let hits = 0;
		for (let i = 0; i < s.length; i++) {
			const c = s.charCodeAt(i);
			if (c === 105 && s.startsWith('import(', i)) hits++;
		}
		return hits;
	};
	const guarded = (s) => {
		if (s.indexOf('import') === -1 || !re.test(s)) return 0;
		return fullScan(s);
	};

	assert.equal(fullScan(code), 0);
	assert.equal(guarded(code), 0);

	let sink = 0;
	for (let i = 0; i < 40; i++) sink += fullScan(code) + guarded(code);
	const ts = [];
	const tg = [];
	const iters = 150;
	for (let r = 0; r < 15; r++) {
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += fullScan(code);
			return ((performance.now() - t0) * 1000) / iters;
		};
		const mg = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += guarded(code);
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			ts.push(ms());
			tg.push(mg());
		} else {
			tg.push(mg());
			ts.push(ms());
		}
	}
	ts.sort((a, b) => a - b);
	tg.sort((a, b) => a - b);
	assert.equal(sink, 0);
	assert.ok(
		tg[7] < ts[7],
		`expected guarded p50 (${tg[7].toFixed(2)}us) < fullScan p50 (${ts[7].toFixed(2)}us)`,
	);
});
