import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadPathnameOf() {
	const urlShapeSrc = readFileSync(`${rootDir}/src/urlShape.ts`, 'utf8');
	const src = readFileSync(`${rootDir}/src/server/serviceWorker.ts`, 'utf8');
	const start = src.indexOf('function pathnameOf(url: string)');
	assert.ok(start > 0, 'pathnameOf not found');
	const end = src.indexOf('\n}', start);
	assert.ok(end > start, 'end of pathnameOf not found');
	const urlShapeJs = ts.transpileModule(urlShapeSrc, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const js = ts.transpileModule(src.slice(start, end + 2), {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const exports = {};
	new Function('exports', urlShapeJs)(exports);
	return new Function('canonicalHttpSpan', `${js}; return pathnameOf;`)(
		exports.canonicalHttpSpan,
	);
}

test('serviceWorker pathnameOf matches URL.pathname for braces, query/hash slashes, and all printable ASCII', () => {
	const pathnameOf = loadPathnameOf();
	const cases = [
		'https://example.com/a{b',
		'https://example.com/a}b',
		'https://example.com?x=a/b',
		'https://example.com#a/b',
		'https://example.com\\a/b',
		'https://example.com',
		'https://example.com/a/./b',
		'https://example.com/a/../b',
		'https://example.com/a/%2e%2e/b',
		'https://example.com/path/to/file.js?v=1#top',
	];
	for (let c = 33; c <= 126; c++) {
		cases.push(`https://example.com/a${String.fromCharCode(c)}b`);
	}
	for (const url of cases) {
		assert.equal(pathnameOf(url), new URL(url).pathname, `mismatch for ${url}`);
	}
});
