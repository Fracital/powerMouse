import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rewrite-js-helpers-entry.mjs`;
const bundle = `${outDir}rewrite-js-helpers.mjs`;

writeFileSync(
	entry,
	`export { minified, singleExpression, cannotRewrite, rewriteImportMap, UNREWRITTEN_END, UNREWRITTEN_MODULE_END } from ${JSON.stringify(`${root}src/rewriteJS.ts`)};
export { default as StompURL } from ${JSON.stringify(`${root}src/StompURL.ts`)};
export { parseConfig } from ${JSON.stringify(`${root}src/config.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	minified,
	singleExpression,
	cannotRewrite,
	rewriteImportMap,
	StompURL,
	parseConfig,
} = await import(pathToFileURL(bundle).href);

const config = parseConfig({ directory: '/stomp/', codec: 'generic' }, 'k');
const page = new StompURL(
	'https://example.test/app/index.html',
	config.codec,
	'/stomp/',
);

test('minified distinguishes formatted multi-line scripts from minified bundles', () => {
	assert.equal(minified(''), false);
	assert.equal(minified('function add(a, b) {\n  return a + b;\n}\n'), false);
	assert.equal(minified('var x=1;'.repeat(80)), true);
});

test('singleExpression returns false cleanly when no wasm module is adopted', () => {
	assert.equal(singleExpression('1 + 2'), false);
	assert.equal(singleExpression('let x = 1;'), false);
	assert.equal(singleExpression('{{{'), false);
});

test('cannotRewrite wraps unrewritable classic and module scripts safely', () => {
	const classic = cannotRewrite('function broken( {', page, false);
	assert.equal(typeof classic, 'string');
	assert.ok(classic.length > 0);

	const mod = cannotRewrite('export broken {', page, true);
	assert.equal(typeof mod, 'string');
	assert.ok(mod.length > 0);
});

test('rewriteImportMap routes valid import maps and preserves malformed JSON', () => {
	assert.equal(rewriteImportMap('', page), '');
	assert.equal(rewriteImportMap('{not json', page), '{not json');

	const map = JSON.stringify({
		imports: {
			lodash: 'https://cdn.test/lodash.js',
			'./local.js': './mapped.js',
		},
		scopes: {
			'/sub/': {
				pkg: 'https://cdn.test/pkg.js',
			},
		},
	});
	const rewritten = rewriteImportMap(map, page);
	const parsed = JSON.parse(rewritten);
	assert.ok(parsed.imports.lodash.includes('/stomp/'));
	assert.ok(parsed.scopes);
});
