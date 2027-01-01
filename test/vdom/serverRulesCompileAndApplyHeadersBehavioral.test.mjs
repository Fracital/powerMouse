import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { compileRules, applyHeaderRule } from './src/server/rules.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('compileRules handles case-insensitive method/site, destination, and URLPattern skip/throw', async () => {
	const { compileRules } = await loadBundle();
	const originalPattern = globalThis.URLPattern;
	const originalWarn = console.warn;
	const warnings = [];
	console.warn = (msg) => warnings.push(String(msg));

	try {
		// Missing URLPattern skips only rules with match.url and warns once per skipped rule
		delete globalThis.URLPattern;
		const missingCompiled = compileRules([
			{ match: { url: 'https://a.example/*' }, action: 'block' },
			{
				match: {
					method: ['post', 'PuT'],
					destination: ['script'],
					site: ['Example.COM'],
				},
				action: { headers: { 'x-ok': '1' } },
			},
		]);
		assert.equal(missingCompiled.length, 1);
		assert.equal(missingCompiled[0].index, 1);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /https:\/\/a\.example\/\*/);
		assert.match(warnings[0], /URLPattern is not available/);

		const target = new URL('https://example.com/app.js');
		assert.equal(
			missingCompiled[0].matches(target, 'post', 'script', 'EXAMPLE.com'),
			true,
		);
		assert.equal(
			missingCompiled[0].matches(target, 'PUT', 'script', 'example.com'),
			true,
		);
		assert.equal(
			missingCompiled[0].matches(target, 'GET', 'script', 'example.com'),
			false,
		);
		assert.equal(
			missingCompiled[0].matches(target, 'POST', 'document', 'example.com'),
			false,
		);
		assert.equal(
			missingCompiled[0].matches(target, 'POST', 'script', 'other.com'),
			false,
		);

		// Invalid pattern throws and is skipped; valid pattern matches url.href
		warnings.length = 0;
		globalThis.URLPattern = class MockURLPattern {
			constructor(input) {
				if (input === 'bad[') throw new SyntaxError('invalid pattern');
				this.prefix = input;
			}
			test(href) {
				return href.startsWith(this.prefix);
			}
		};
		const patternCompiled = compileRules([
			{ match: { url: 'bad[' }, action: 'block' },
			{ match: { url: 'https://cdn.example/' }, action: 'block' },
		]);
		assert.equal(patternCompiled.length, 1);
		assert.equal(patternCompiled[0].index, 1);
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /bad\[/);
		assert.equal(
			patternCompiled[0].matches(
				new URL('https://cdn.example/a.js'),
				'GET',
				'script',
				'cdn.example',
			),
			true,
		);
		assert.equal(
			patternCompiled[0].matches(
				new URL('https://other.example/a.js'),
				'GET',
				'script',
				'other.example',
			),
			false,
		);
	} finally {
		if (originalPattern === undefined) delete globalThis.URLPattern;
		else globalThis.URLPattern = originalPattern;
		console.warn = originalWarn;
	}
});

test('applyHeaderRule sets, deletes on null, skips inherited keys, and propagates Headers TypeError', async () => {
	const { applyHeaderRule } = await loadBundle();
	const headers = new Headers({
		'x-keep': 'yes',
		'x-drop': 'bye',
		'x-replace': 'old',
	});

	applyHeaderRule(headers, undefined);
	assert.equal(headers.get('x-keep'), 'yes');

	const proto = { 'x-inherited': 'nope' };
	const changes = Object.create(proto);
	changes['x-drop'] = null;
	changes['x-replace'] = 'new';
	changes['x-add'] = 'added';
	applyHeaderRule(headers, changes);

	assert.equal(headers.get('x-keep'), 'yes');
	assert.equal(headers.has('x-drop'), false);
	assert.equal(headers.get('x-replace'), 'new');
	assert.equal(headers.get('x-add'), 'added');
	assert.equal(headers.has('x-inherited'), false);

	assert.throws(() => applyHeaderRule(headers, { 'bad name': 'v' }), TypeError);
	assert.throws(
		() => applyHeaderRule(headers, { 'x-crlf': 'a\r\nb' }),
		TypeError,
	);
	assert.throws(
		() => applyHeaderRule(headers, { 'bad name': null }),
		TypeError,
	);
});
