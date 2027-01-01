import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

const source = fs.readFileSync('src/server/edgeBundle.ts', 'utf8');

function extractEscapeInlineScriptJson(tsSource) {
	const match =
		/function escapeInlineScriptJson\(value: unknown\): string \{([\s\S]*?)\n\}/.exec(
			tsSource,
		);
	assert.ok(match, 'expected escapeInlineScriptJson in edgeBundle.ts');
	return new Function(
		'value',
		'SCRIPT_JSON_UNSAFE_RE',
		'escapeScriptJsonChar',
		match[1],
	);
}

const fn = extractEscapeInlineScriptJson(source);
const escapes = {
	'<': '\\u003c',
	'>': '\\u003e',
	'&': '\\u0026',
	'\u2028': '\\u2028',
	'\u2029': '\\u2029',
};
const re = /[<>&\u2028\u2029]/g;
const esc = (ch) => escapes[ch];

function ref(value) {
	const s = JSON.stringify(value);
	return s === undefined ? 'undefined' : s.replace(re, esc);
}

describe('src/server/edgeBundle escapeInlineScriptJson fast path', () => {
	test('matches regex replacement across undefined, clean JSON, and every unsafe char', () => {
		const cases = [
			undefined,
			{ ok: true, count: 42, items: ['alpha', 'beta'] },
			'x'.repeat(900),
			'<script>alert(1)</script>',
			'a & b > c < d',
			'line\u2028sep',
			'para\u2029sep',
			{ nested: ['</script>', 'foo\u2028bar\u2029baz&<>'] },
		];
		for (const input of cases) {
			assert.equal(fn(input, re, esc), ref(input));
		}
		assert.equal(
			source.includes("!s.includes('\\u2028')") &&
				source.includes("!s.includes('\\u2029')"),
			true,
		);
	});
});
