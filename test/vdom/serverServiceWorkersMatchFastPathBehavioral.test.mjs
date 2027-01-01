import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

function loadMatchHelper() {
	const urlShapeSrc = readFileSync(`${rootDir}/src/urlShape.ts`, 'utf8');
	const swSrc = readFileSync(`${rootDir}/src/server/serviceWorkers.ts`, 'utf8');
	const start = swSrc.indexOf('\tmatch(url: string, partition = ');
	assert.ok(start > 0, 'match() not found');
	const end = swSrc.indexOf('\n\t}', start);
	assert.ok(end > start, 'end of match() not found');
	const method = swSrc
		.slice(start, end + 3)
		.replaceAll('this.#registrations', 'this.registrations');
	const urlShapeJs = ts.transpileModule(urlShapeSrc, {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2022,
		},
	}).outputText;
	const methodJs = ts.transpileModule(
		`class H { constructor(r) { this.registrations = r; }\n${method}\n}`,
		{
			compilerOptions: {
				module: ts.ModuleKind.CommonJS,
				target: ts.ScriptTarget.ES2022,
			},
		},
	).outputText;
	const exports = {};
	new Function('exports', urlShapeJs)(exports);
	const H = new Function('fastCanonicalOrigin', `${methodJs}; return H;`)(
		exports.fastCanonicalOrigin,
	);
	return H;
}

test('ServiceWorkers.match short-circuits empty registrations and matches longest prefix with fastCanonicalOrigin', () => {
	const H = loadMatchHelper();
	const empty = new H(new Map());
	assert.equal(empty.match('not-a-url'), null);
	assert.equal(empty.match('https://app.example/page'), null);

	const regs = new Map([
		[
			'root',
			{
				origin: 'https://app.example',
				scope: 'https://app.example/',
				partition: '',
				uninstalling: false,
			},
		],
		[
			'sub',
			{
				origin: 'https://app.example',
				scope: 'https://app.example/app/',
				partition: '',
				uninstalling: false,
			},
		],
		[
			'gone',
			{
				origin: 'https://app.example',
				scope: 'https://app.example/app/x/',
				partition: '',
				uninstalling: true,
			},
		],
		[
			'part',
			{
				origin: 'https://app.example',
				scope: 'https://app.example/app/',
				partition: '^https://top.example',
				uninstalling: false,
			},
		],
	]);
	const h = new H(regs);
	assert.equal(
		h.match('https://app.example/app/x/page')?.scope,
		'https://app.example/app/',
	);
	// Non-canonical uppercase scheme/host falls back to new URL(url).origin;
	// raw url.startsWith(record.scope) preserves exact original match() behavior.
	assert.equal(h.match('HTTPS://APP.EXAMPLE:443/app/page'), null);
	assert.equal(
		h.match('https://app.example/app/page', '^https://top.example')?.partition,
		'^https://top.example',
	);
	assert.equal(h.match('https://other.example/app/page'), null);
	assert.equal(h.match('not-a-url'), null);
});
