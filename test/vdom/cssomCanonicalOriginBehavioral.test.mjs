import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import ts from 'typescript';

function loadHelpers() {
	const src = readFileSync('src/inject/dom/modules/CSSOM.ts', 'utf8');
	const start = src.indexOf('export function canonicalOriginEnd');
	const end = src.indexOf('export default class CSSOMModule');
	assert.ok(start !== -1 && end > start, 'helpers not found in CSSOM.ts');
	const snippet = src.slice(start, end);
	const js = ts
		.transpileModule(snippet, {
			compilerOptions: {
				module: ts.ModuleKind.ESNext,
				target: ts.ScriptTarget.ES2022,
			},
		})
		.outputText.replace(/\bexport\s+/g, '');
	return new Function(
		`${js}\nreturn { canonicalOriginEnd, matchesCanonicalOrigin };`,
	)();
}

it('canonicalOriginEnd and matchesCanonicalOrigin match new URL().origin on canonical URLs and return null on fallbacks', () => {
	const mod = loadHelpers();
	const cases = [
		['https://example.com/app.css', 'https://example.com', true],
		['https://example.com?v=1', 'https://example.com', true],
		['https://example.com#hash', 'https://example.com', true],
		['https://example.com', 'https://example.com', true],
		['http://cdn.example.org/a.css', 'http://cdn.example.org', true],
		['https://other.example.com/a.css', 'https://example.com', false],
		['http://example.com/a.css', 'https://example.com', false],
		['https://example.com/a.css', 'null', false],
		['https://example.com:443/a.css', 'https://example.com', null],
		['https://EXAMPLE.com/a.css', 'https://example.com', null],
		['https://127.0.0.1/a.css', 'https://127.0.0.1', null],
		['https://user@example.com/a.css', 'https://example.com', null],
		['https://a..example.com/a.css', 'https://a..example.com', null],
		['https://example.com./a.css', 'https://example.com.', null],
		['https://123/a.css', 'https://123', null],
		['https://xn--/a.css', 'https://xn--', null],
		[
			'https://xn--9999999999999999999999999.com/a.css',
			'https://xn--9999999999999999999999999.com',
			null,
		],
		['https://example.com/xn--path.css', 'https://example.com', true],
		['data:text/css,a{}', 'https://example.com', null],
		['not a url', 'https://example.com', null],
	];

	for (const [url, origin, expected] of cases) {
		assert.equal(
			mod.matchesCanonicalOrigin(url, origin),
			expected,
			`mismatch for ${url} vs ${origin}`,
		);
		if (expected !== null) {
			assert.equal(new URL(url).origin === origin, expected);
		}
	}
});
