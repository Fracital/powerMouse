import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadNormalizeEdgeBundleUrl() {
	const urlShapeSrc = readFileSync(`${rootDir}/src/urlShape.ts`, 'utf8');
	const sfSrc = readFileSync(`${rootDir}/src/vdom/ShadowFrame.ts`, 'utf8');
	const start = sfSrc.indexOf('function normalizeEdgeBundleUrl(');
	assert.ok(start > 0, 'normalizeEdgeBundleUrl not found');
	const end = sfSrc.indexOf('\n}', start);
	assert.ok(end > start, 'end of normalizeEdgeBundleUrl not found');
	const urlShapeJs = ts.transpileModule(urlShapeSrc, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const fnJs = ts.transpileModule(sfSrc.slice(start, end + 2), {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const exports = {};
	new Function('exports', urlShapeJs)(exports);
	return new Function(
		'fastHttpStripHash',
		`${fnJs}; return normalizeEdgeBundleUrl;`,
	)(exports.fastHttpStripHash);
}

test('ShadowFrame normalizeEdgeBundleUrl reuses fastHttpStripHash and matches URL fallback', () => {
	const normalize = loadNormalizeEdgeBundleUrl();

	assert.equal(normalize(''), '');
	assert.equal(normalize('   '), '');
	assert.equal(
		normalize('https://cdn.example/assets/app.js?v=1#frag'),
		'https://cdn.example/assets/app.js?v=1',
	);
	assert.equal(
		normalize(
			'  https://cdn.example/assets/app.js#top  ',
			'https://other.example/',
		),
		'https://cdn.example/assets/app.js',
	);
	assert.equal(normalize('https://cdn.example#top'), 'https://cdn.example/');
	assert.equal(
		normalize('/rel/script.js#h', 'https://app.example/dir/index.html'),
		'https://app.example/rel/script.js',
	);
	assert.equal(
		normalize('https://cdn.example/a/%2e%2e/b#x'),
		'https://cdn.example/b',
	);
	assert.equal(normalize('http://[::1#frag'), 'http://[::1');
});
