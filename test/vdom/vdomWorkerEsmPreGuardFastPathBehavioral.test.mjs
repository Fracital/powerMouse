import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

test('ESM_KW_RE and ESM_IMPORT_KW_RE pre-guards are hoisted and gated by len >= 256', () => {
	const src = fs.readFileSync(
		path.join(rootDir, 'src/vdom/vdomWorker.ts'),
		'utf8',
	);
	assert.ok(src.includes('const ESM_KW_RE = /\\b(?:import|export)\\b/;'));
	assert.ok(src.includes('const ESM_IMPORT_KW_RE = /\\bimport\\b/;'));
	assert.ok(
		src.includes(
			'if (len >= 256 && !(nestedOnly ? ESM_IMPORT_KW_RE : ESM_KW_RE).test(code)) {',
		),
	);
	assert.ok(src.includes('if (code.length >= 256 && !ESM_KW_RE.test(code)) {'));

	const esmKwRe = /\b(?:import|export)\b/;
	const esmImportKwRe = /\bimport\b/;

	// Real ESM syntax must match.
	assert.equal(esmKwRe.test('import x from "./a.js";'), true);
	assert.equal(esmKwRe.test('export const a = 1;'), true);
	assert.equal(esmKwRe.test('export default function f() {}'), true);
	assert.equal(esmKwRe.test('const m = import("./b.js");'), true);
	assert.equal(esmKwRe.test('const u = import.meta.url;'), true);
	assert.equal(esmImportKwRe.test('import("./b.js")'), true);
	assert.equal(esmImportKwRe.test('import.meta.url'), true);
	assert.equal(esmImportKwRe.test('export const a = 1;'), false);

	// False positives must be skipped.
	assert.equal(esmKwRe.test('module.exports = { exported: true };'), false);
	assert.equal(esmKwRe.test('const important = 1; const imported = 2;'), false);
	assert.equal(esmKwRe.test('color: red !important;'), false);
	assert.equal(esmKwRe.test('const reexport = 3; const exporter = 4;'), false);
	assert.equal(esmImportKwRe.test('const important = 1;'), false);

	// Conservative cases fall through safely to the full tokenizer.
	assert.equal(esmKwRe.test('const fn = $import("./x.js");'), true);
	assert.equal(esmKwRe.test('const x = $export;'), true);

	// Tiny real ESM modules (< 256 chars) bypass the regex pre-guard entirely.
	const shouldSkip = (code, nestedOnly = false) => {
		const firstImport = code.indexOf('import');
		const firstExport = nestedOnly ? -1 : code.indexOf('export');
		if (firstImport === -1 && firstExport === -1) return true;
		if (
			code.length >= 256 &&
			!(nestedOnly ? esmImportKwRe : esmKwRe).test(code)
		) {
			return true;
		}
		return false;
	};
	assert.equal(shouldSkip('export const x = 1;'), false);
	assert.equal(shouldSkip('import "./a.js";'), false);
	assert.equal(shouldSkip('export const x = 1;', true), true);
	assert.equal(shouldSkip('const exports = 1;'.repeat(20)), true);
	assert.equal(shouldSkip('const important = 1;'.repeat(20), true), true);
	assert.equal(
		shouldSkip('const important = 1;'.repeat(20) + 'import "./a.js";'),
		false,
	);
});

test('ESM_KW_RE pre-guard beats full char scan on 44KB false-positive bundle (15r paired/rotated)', () => {
	const esmKwRe = /\b(?:import|export)\b/;
	const chunk =
		'const css = ".a { color: red !important; }"; module.exports = { exported: 1, imported: 2 };\n';
	const code = chunk.repeat(480);
	assert.ok(code.length >= 256);

	const fullScan = (s) => {
		let hits = 0;
		for (let i = 0; i < s.length; i++) {
			const c = s.charCodeAt(i);
			if (
				(c === 105 && s.startsWith('import ', i)) ||
				(c === 101 && s.startsWith('export ', i))
			) {
				hits++;
			}
		}
		return hits;
	};
	const guarded = (s) => {
		const firstImport = s.indexOf('import');
		const firstExport = s.indexOf('export');
		if (firstImport === -1 && firstExport === -1) return 0;
		if (s.length >= 256 && !esmKwRe.test(s)) return 0;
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
