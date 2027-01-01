import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadHelpers() {
	const urlShapeSrc = readFileSync(`${rootDir}/src/urlShape.ts`, 'utf8');
	const workerSrc = readFileSync(`${rootDir}/src/vdom/vdomWorker.ts`, 'utf8');
	const dStart = workerSrc.indexOf('function deriveOrigin(');
	const dEnd = workerSrc.indexOf('\n}', dStart);
	const hStart = workerSrc.indexOf('function isSameDocumentHashLink(');
	const hEnd = workerSrc.indexOf('\n}', hStart);
	assert.ok(dStart > 0 && dEnd > dStart, 'deriveOrigin not found');
	assert.ok(hStart > 0 && hEnd > hStart, 'isSameDocumentHashLink not found');

	const urlShapeJs = ts.transpileModule(urlShapeSrc, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const fnJs = ts.transpileModule(
		`${workerSrc.slice(dStart, dEnd + 2)}\n${workerSrc.slice(hStart, hEnd + 2)}`,
		{
			compilerOptions: {
				module: ts.ModuleKind.CommonJS,
				target: ts.ScriptTarget.ES2022,
			},
		},
	).outputText;
	const exports = {};
	new Function('exports', urlShapeJs)(exports);
	return new Function(
		'fastCanonicalOrigin',
		'fastHttpStripHash',
		`${fnJs}; return { deriveOrigin, isSameDocumentHashLink };`,
	)(exports.fastCanonicalOrigin, exports.fastHttpStripHash);
}

test('vdomWorker deriveOrigin reuses fastCanonicalOrigin and preserves opaque/explicit fallback', () => {
	const { deriveOrigin } = loadHelpers();

	assert.equal(
		deriveOrigin('https://a.example/x', 'https://explicit.example'),
		'https://explicit.example',
	);
	assert.equal(
		deriveOrigin('https://app.example/path?a=1'),
		'https://app.example',
	);
	assert.equal(deriveOrigin('wss://live.example/ws'), 'wss://live.example');
	assert.equal(
		deriveOrigin('HTTPS://APP.EXAMPLE:443/path'),
		'https://app.example',
	);
	assert.equal(deriveOrigin('data:text/html,hi'), 'null');
	assert.equal(deriveOrigin('not-a-url'), 'null');
});

test('vdomWorker isSameDocumentHashLink reuses fastHttpStripHash and handles trailing ?', () => {
	const { isSameDocumentHashLink } = loadHelpers();

	assert.equal(
		isSameDocumentHashLink(
			'#top',
			'https://app.example/p#top',
			'https://app.example/p',
		),
		true,
	);
	assert.equal(
		isSameDocumentHashLink(
			'/p',
			'https://app.example/p',
			'https://app.example/p',
		),
		false,
	);
	assert.equal(
		isSameDocumentHashLink(
			'/p?a=1#s2',
			'https://app.example/p?a=1#s2',
			'https://app.example/p?a=1#s1',
		),
		true,
	);
	assert.equal(
		isSameDocumentHashLink(
			'/p?a=2#s2',
			'https://app.example/p?a=2#s2',
			'https://app.example/p?a=1#s1',
		),
		false,
	);
	// trailing '?' yields empty search in URL()
	assert.equal(
		isSameDocumentHashLink(
			'/p?#h',
			'https://app.example/p?#h',
			'https://app.example/p#old',
		),
		true,
	);
	// non-canonical fallback
	assert.equal(
		isSameDocumentHashLink(
			'HTTPS://APP.EXAMPLE:443/p#h',
			'HTTPS://APP.EXAMPLE:443/p#h',
			'https://app.example/p',
		),
		true,
	);
});
