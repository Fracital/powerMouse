import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadSameOriginItem() {
	const urlShapeSrc = readFileSync(`${rootDir}/src/urlShape.ts`, 'utf8');
	const isoSrc = readFileSync(`${rootDir}/src/isolation.ts`, 'utf8');
	const start = isoSrc.indexOf('function sameOriginItem(');
	assert.ok(start > 0, 'sameOriginItem not found');
	const end = isoSrc.indexOf('\n}', start);
	assert.ok(end > start, 'end of sameOriginItem not found');
	const urlShapeJs = ts.transpileModule(urlShapeSrc, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const fnJs = ts.transpileModule(isoSrc.slice(start, end + 2), {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const exports = {};
	new Function('exports', urlShapeJs)(exports);
	return new Function('fastCanonicalOrigin', `${fnJs}; return sameOriginItem;`)(
		exports.fastCanonicalOrigin,
	);
}

test('isolation sameOriginItem reuses fastCanonicalOrigin and matches URL fallback', () => {
	const sameOriginItem = loadSameOriginItem();
	const cases = [
		['https://app.example', 'https://app.example', true],
		['https://app.example/path?a=1', 'https://app.example', true],
		['https://other.example', 'https://app.example', false],
		['HTTPS://APP.EXAMPLE:443/path', 'https://app.example', true],
		['https://app.example:8443/path', 'https://app.example', false],
		['not-a-url', 'https://app.example', false],
	];
	for (const [item, origin, expected] of cases) {
		assert.equal(
			sameOriginItem(item, origin),
			expected,
			`mismatch for item=${item} origin=${origin}`,
		);
	}
});
