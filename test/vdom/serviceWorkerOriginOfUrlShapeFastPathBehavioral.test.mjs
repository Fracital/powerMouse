import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadOriginOf() {
	const urlShapeSrc = readFileSync(`${rootDir}/src/urlShape.ts`, 'utf8');
	const swSrc = readFileSync(`${rootDir}/src/server/serviceWorker.ts`, 'utf8');
	assert.doesNotMatch(swSrc, /function parseCanonicalHost\(/);
	const start = swSrc.indexOf('function originOf(url: string)');
	assert.ok(start > 0, 'originOf not found');
	const end = swSrc.indexOf('\n}', start);
	assert.ok(end > start, 'end of originOf not found');
	const urlShapeJs = ts.transpileModule(urlShapeSrc, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const fnJs = ts.transpileModule(swSrc.slice(start, end + 2), {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const exports = {};
	new Function('exports', urlShapeJs)(exports);
	return new Function('fastCanonicalOrigin', `${fnJs}; return originOf;`)(
		exports.fastCanonicalOrigin,
	);
}

test('serviceWorker originOf delegates to fastCanonicalOrigin and matches URL.origin on all cases', () => {
	const originOf = loadOriginOf();
	const cases = [
		'https://example.com',
		'https://example.com/a/b?c=1#d',
		'http://sub.example.org/x',
		'HTTPS://EXAMPLE.COM:443/path',
		'http://example.com:8080/path',
		'https://127.0.0.1/path',
		'https://user:pass@example.com/path',
		'wss://socket.example/live',
		'ws://socket.example:9000/live',
		'https://xn--bcher-kva.example/book',
		'blob:https://example.com/550e8400-e29b-41d4-a716-446655440000',
	];
	for (const url of cases) {
		assert.equal(originOf(url), new URL(url).origin, `mismatch for ${url}`);
	}
	assert.throws(() => originOf('https://xn--/a'), TypeError);
	assert.throws(() => originOf('not-a-url'), TypeError);
});
