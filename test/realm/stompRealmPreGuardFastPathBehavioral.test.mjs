import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const TYPEOF_DOC_ALL_HINT_RE = /\.\s*all\b|\[\s*['"`]all['"`]/;
const EXPORT_KW_RE = /\bexport\b/;

test('StompRealm uses hoisted EXPORT_KW_RE and TYPEOF_DOC_ALL_HINT_RE pre-guards', () => {
	const src = readFileSync('src/realm/StompRealm.ts', 'utf8');
	assert.ok(src.includes('const EXPORT_KW_RE = /\\bexport\\b/;'));
	assert.ok(src.includes('if (!EXPORT_KW_RE.test(source)) {'));
	assert.ok(
		src.includes(
			'const TYPEOF_DOC_ALL_HINT_RE = /\\.\\s*all\\b|\\[\\s*[\'"`]all[\'"`]/;',
		),
	);
	assert.ok(
		src.includes('if (pos === -1 || !TYPEOF_DOC_ALL_HINT_RE.test(code)) {'),
	);
});

test('pre-guard regexes reject false-positive words and match real syntax', () => {
	assert.equal(
		EXPORT_KW_RE.test('const exported = 1; const exports = {};'),
		false,
	);
	assert.equal(EXPORT_KW_RE.test('const reexport = true;'), false);
	assert.equal(EXPORT_KW_RE.test('export const x = 1;'), true);
	assert.equal(EXPORT_KW_RE.test('export default function() {}'), true);
	assert.equal(EXPORT_KW_RE.test('export { a, b } from "./m.js";'), true);

	assert.equal(
		TYPEOF_DOC_ALL_HINT_RE.test('typeof x.call; const allow = 1; install();'),
		false,
	);
	assert.equal(TYPEOF_DOC_ALL_HINT_RE.test('typeof document.all'), true);
	assert.equal(TYPEOF_DOC_ALL_HINT_RE.test('typeof document. all'), true);
	assert.equal(TYPEOF_DOC_ALL_HINT_RE.test("typeof document['all']"), true);
	assert.equal(TYPEOF_DOC_ALL_HINT_RE.test('typeof document["all"]'), true);
	assert.equal(TYPEOF_DOC_ALL_HINT_RE.test('typeof document[`all`]'), true);
});
