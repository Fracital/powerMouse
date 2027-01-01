import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const IMPORT_CALL_RE = /\bimport\s*(?:\(|\/[/*])/;

test('Client.codeBaseURL uses snapshot-safe import-call regex pre-guard', () => {
	const src = readFileSync('src/inject/Client.ts', 'utf8');
	assert.ok(
		src.includes(
			'if (!/\\bimport\\s*(?:\\(|\\/[/*])/.test(code)) return this.baseURL;',
		),
	);
	assert.equal(
		src.includes("if (!code.includes('import')) return this.baseURL;"),
		false,
	);
});

test('codeBaseURL pre-guard skips false-positive words and matches dynamic import()', () => {
	assert.equal(
		IMPORT_CALL_RE.test('const s = "color: red !important";'),
		false,
	);
	assert.equal(IMPORT_CALL_RE.test('const imported = 1;'), false);
	assert.equal(IMPORT_CALL_RE.test('const u = import.meta.url;'), false);
	assert.equal(IMPORT_CALL_RE.test('import x from "./a.js";'), false);
	assert.equal(IMPORT_CALL_RE.test('import("./a.js")'), true);
	assert.equal(IMPORT_CALL_RE.test('import /* c */ ("./a.js")'), true);
	assert.equal(IMPORT_CALL_RE.test('import // c\n("./a.js")'), true);
});
