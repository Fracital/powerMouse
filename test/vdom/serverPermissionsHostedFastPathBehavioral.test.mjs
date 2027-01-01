import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import ts from 'typescript';

function loadFastCanonicalHost() {
	const src = readFileSync('src/urlShape.ts', 'utf8');
	const js = ts.transpileModule(src, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const exports = {};
	new Function('exports', js)(exports);
	return exports.fastCanonicalHost;
}

const fastCanonicalHost = loadFastCanonicalHost();

function loadHosted(host) {
	const src = readFileSync('src/server/permissions.ts', 'utf8');
	const marker = 'const hosted = (origin: string) => {';
	const start = src.indexOf(marker);
	assert.ok(start !== -1, 'hosted helper not found in permissions.ts');
	const end = src.indexOf('for (const origin of salts.keys())', start);
	assert.ok(end > start, 'end of hosted helper not found');
	const snippet = src.slice(start, end);
	const js = ts.transpileModule(snippet, {
		compilerOptions: {
			module: ts.ModuleKind.ESNext,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	return new Function('host', 'fastCanonicalHost', `${js}\nreturn hosted;`)(
		host,
		fastCanonicalHost,
	);
}

it('forgetDeviceIds hosted() matches new URL(origin).hostname === host across canonical and fallback origins', () => {
	const cases = [
		['https://example.com', 'example.com', true],
		['http://example.com/', 'example.com', true],
		['https://sub.example.com?a=1', 'sub.example.com', true],
		['https://sub.example.com#x', 'sub.example.com', true],
		['https://example.com:8443', 'example.com', true],
		['https://EXAMPLE.com', 'example.com', true],
		['https://other.com', 'example.com', false],
		['https://example.com.evil.com', 'example.com', false],
		['https://127.0.0.1:8080', '127.0.0.1', true],
		['not-a-url', 'example.com', false],
		['https://example.com', 'EXAMPLE.com', false],
		['https://example.com.', 'example.com.', true],
		['https://xn--/a', 'xn--', false],
		[
			'https://xn--9999999999999999999999999.com/',
			'xn--9999999999999999999999999.com',
			false,
		],
	];

	for (const [origin, host, expected] of cases) {
		const hosted = loadHosted(host);
		assert.equal(hosted(origin), expected, `${origin} vs ${host}`);
		let urlExpected;
		try {
			urlExpected = new URL(origin).hostname === host;
		} catch {
			urlExpected = false;
		}
		assert.equal(hosted(origin), urlExpected);
	}
});
