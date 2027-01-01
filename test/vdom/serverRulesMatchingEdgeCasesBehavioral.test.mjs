import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRules() {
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

test('compileRules handles empty match, empty filter arrays, empty list, and action preservation', async () => {
	const { compileRules } = await loadRules();

	assert.deepEqual(compileRules([]), []);

	const action = { redirect: 'https://dest.example/ok' };
	const compiled = compileRules([
		{ match: {}, action: 'block' },
		{ match: { method: [] }, action },
		{ match: { destination: [] }, action: 'block' },
		{ match: { site: [] }, action: 'block' },
		{
			match: { method: ['GET'], destination: ['document'], site: ['a.test'] },
			action,
		},
	]);

	assert.equal(compiled.length, 5);
	const u = new URL('https://a.test/page');

	// Empty match object matches everything
	assert.equal(compiled[0].index, 0);
	assert.equal(compiled[0].action, 'block');
	assert.equal(compiled[0].matches(u, 'DELETE', 'fetch', 'any.site'), true);

	// Empty filter arrays match nothing
	assert.equal(compiled[1].matches(u, 'GET', 'document', 'a.test'), false);
	assert.equal(compiled[2].matches(u, 'GET', 'document', 'a.test'), false);
	assert.equal(compiled[3].matches(u, 'GET', 'document', 'a.test'), false);

	// Uppercase method and lowercase site fast paths match cleanly
	assert.equal(compiled[4].index, 4);
	assert.equal(compiled[4].action, action);
	assert.equal(compiled[4].matches(u, 'GET', 'document', 'a.test'), true);
	assert.equal(compiled[4].matches(u, 'get', 'document', 'A.TEST'), true);
	assert.equal(compiled[4].matches(u, 'GET', 'DOCUMENT', 'a.test'), false);
});

test('compileRules preserves original indices when multiple URLPattern rules are skipped', async () => {
	const { compileRules } = await loadRules();
	const originalPattern = globalThis.URLPattern;
	const originalWarn = console.warn;
	const warnings = [];
	console.warn = (msg) => warnings.push(String(msg));

	try {
		globalThis.URLPattern = class TestPattern {
			constructor(input) {
				if (input.startsWith('!')) throw new TypeError('rejected');
				this.re = new RegExp(input);
			}
			test(href) {
				return this.re.test(href);
			}
		};

		const compiled = compileRules([
			{ match: { url: '!one' }, action: 'block' },
			{ match: { url: '^https://ok\\.example/' }, action: 'block' },
			{ match: { url: '!two' }, action: 'block' },
			{ match: { method: ['HEAD'] }, action: 'block' },
		]);

		assert.equal(warnings.length, 2);
		assert.deepEqual(
			compiled.map((r) => r.index),
			[1, 3],
		);
		assert.equal(
			compiled[0].matches(
				new URL('https://ok.example/path'),
				'GET',
				'document',
				'ok.example',
			),
			true,
		);
		assert.equal(
			compiled[0].matches(
				new URL('https://no.example/path'),
				'GET',
				'document',
				'no.example',
			),
			false,
		);
		assert.equal(
			compiled[1].matches(
				new URL('https://no.example/path'),
				'HEAD',
				'document',
				'no.example',
			),
			true,
		);
	} finally {
		if (originalPattern === undefined) delete globalThis.URLPattern;
		else globalThis.URLPattern = originalPattern;
		console.warn = originalWarn;
	}
});
