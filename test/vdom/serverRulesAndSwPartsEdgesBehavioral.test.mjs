import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export { compileRules, applyHeaderRule } from './src/server/rules.ts';
		export { swPart } from './src/server/swParts.ts';
	`;
	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-rules-swparts.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`
	);
}

test('rules: compileRules URLPattern/missing/invalid skip, case-insensitive method/site, and applyHeaderRule', async () => {
	const { compileRules, applyHeaderRule } = await loadModules();

	const prevPattern = globalThis.URLPattern;
	const prevWarn = console.warn;
	const warnings = [];
	console.warn = (...args) => warnings.push(args.join(' '));

	class FakeURLPattern {
		constructor(pattern) {
			if (pattern === 'bad[[') throw new SyntaxError('invalid pattern');
			this.prefix = pattern.replace(/\*$/, '');
		}
		test(input) {
			return input.startsWith(this.prefix);
		}
	}

	try {
		// Missing URLPattern skips url rules with a warning, preserves non-url rules
		delete globalThis.URLPattern;
		const noPat = compileRules([
			{ match: { url: 'https://a.example/*' }, action: 'block' },
			{
				match: {
					method: ['post'],
					destination: ['script'],
					site: ['A.EXAMPLE'],
				},
				action: 'block',
			},
		]);
		assert.equal(noPat.length, 1);
		assert.equal(noPat[0].index, 1);
		assert.equal(warnings.length, 1);
		assert.equal(
			noPat[0].matches(
				new URL('https://x.example/'),
				'POST',
				'script',
				'a.example',
			),
			true,
		);
		assert.equal(
			noPat[0].matches(
				new URL('https://x.example/'),
				'GET',
				'script',
				'a.example',
			),
			false,
		);
		assert.equal(
			noPat[0].matches(
				new URL('https://x.example/'),
				'POST',
				'image',
				'a.example',
			),
			false,
		);
		assert.equal(
			noPat[0].matches(
				new URL('https://x.example/'),
				'POST',
				'script',
				'b.example',
			),
			false,
		);

		// Invalid URLPattern skips only the broken rule
		globalThis.URLPattern = FakeURLPattern;
		const withPat = compileRules([
			{ match: { url: 'bad[[' }, action: 'block' },
			{ match: { url: 'https://api.example/*' }, action: 'block' },
		]);
		assert.equal(withPat.length, 1);
		assert.equal(withPat[0].index, 1);
		assert.equal(
			withPat[0].matches(
				new URL('https://api.example/v1'),
				'GET',
				'empty',
				'api.example',
			),
			true,
		);
		assert.equal(
			withPat[0].matches(
				new URL('https://other.example/v1'),
				'GET',
				'empty',
				'other.example',
			),
			false,
		);

		// applyHeaderRule handles undefined, set, delete, inherited keys, and invalid values
		const headers = new Headers({ 'x-del': 'gone', 'x-keep': 'ok' });
		applyHeaderRule(headers, undefined);
		const changes = Object.create({ 'x-proto': 'ignored' });
		changes['x-del'] = null;
		changes['x-set'] = 'val';
		changes['bad header'] = 'oops';
		changes['x-crlf'] = 'a\r\nb';
		applyHeaderRule(headers, changes);
		assert.equal(headers.get('x-del'), null);
		assert.equal(headers.get('x-set'), 'val');
		assert.equal(headers.get('x-keep'), 'ok');
		assert.equal(headers.get('x-proto'), null);
	} finally {
		if (prevPattern === undefined) delete globalThis.URLPattern;
		else globalThis.URLPattern = prevPattern;
		console.warn = prevWarn;
	}
});

test('swParts: extracts named parts, unescapes comment close markers, and throws on missing part', async () => {
	const { swPart } = await loadModules();
	const prevHolder = globalThis.__stompSwParts;

	// Build a holder function whose comment follows build.js swPartsHolder format
	globalThis.__stompSwParts = new Function(
		'/*\u0002alpha\u0003hello *\u0001/ world\u0002beta\u0003second*/',
	);

	try {
		assert.equal(swPart('alpha'), 'hello */ world');
		assert.equal(swPart('beta'), 'second');
		assert.throws(() => swPart('missing'), /carries no part 'missing'/);
	} finally {
		if (prevHolder === undefined) delete globalThis.__stompSwParts;
		else globalThis.__stompSwParts = prevHolder;
	}
});
