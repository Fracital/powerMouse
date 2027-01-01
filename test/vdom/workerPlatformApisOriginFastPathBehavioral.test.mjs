import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadNormalizeContext() {
	const urlShapeSrc = readFileSync(`${rootDir}/src/urlShape.ts`, 'utf8');
	const src = readFileSync(`${rootDir}/src/vdom/WorkerPlatformApis.ts`, 'utf8');
	const start = src.indexOf('function normalizeOriginContext(');
	const fnStart =
		start > 0
			? start
			: src.lastIndexOf(
					'\nfunction ',
					src.indexOf('let origin = trimmedOrigin;'),
				);
	assert.ok(fnStart > 0, 'origin normalizing function not found');
	const end = src.indexOf('\n}', fnStart);
	const urlShapeJs = ts.transpileModule(urlShapeSrc, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const fnSrc = src.slice(fnStart, end + 2);
	const fnNameMatch = fnSrc.match(/function\s+([A-Za-z0-9_]+)\s*\(/);
	assert.ok(fnNameMatch, 'function name not found');
	const fnJs = ts.transpileModule(fnSrc, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const exports = {};
	new Function('exports', urlShapeJs)(exports);
	return new Function(
		'fastCanonicalOrigin',
		`${fnJs}; return ${fnNameMatch[1]};`,
	)(exports.fastCanonicalOrigin);
}

test('WorkerPlatformApis origin normalizer reuses fastCanonicalOrigin and preserves opaque tokens', () => {
	const normalize = loadNormalizeContext();

	assert.deepEqual(
		normalize('https://app.example/page', 'https://app.example'),
		{
			url: 'https://app.example/page',
			origin: 'https://app.example',
		},
	);
	assert.deepEqual(
		normalize('https://app.example/page', 'https://app.example/other'),
		{
			url: 'https://app.example/page',
			origin: 'https://app.example',
		},
	);
	assert.deepEqual(
		normalize('https://app.example/page', 'HTTPS://APP.EXAMPLE:443'),
		{
			url: 'https://app.example/page',
			origin: 'https://app.example',
		},
	);
	assert.deepEqual(normalize('https://app.example/page', 'null'), {
		url: 'https://app.example/page',
		origin: 'null',
	});
	assert.deepEqual(
		normalize('https://app.example/page', 'wss://live.example/ws'),
		{
			url: 'https://app.example/page',
			origin: 'wss://live.example',
		},
	);
});
