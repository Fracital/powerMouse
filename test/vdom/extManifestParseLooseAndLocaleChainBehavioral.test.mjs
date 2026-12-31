import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					localeChain,
					parseLooseJson,
					pickIcon,
				} from './src/extensions/manifest.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('parseLooseJson strips BOM, comments, and trailing commas while keeping comment text inside strings', () => {
	const input =
		'\uFEFF{\n  // line comment\n  "url": "https://a.test/*not-a-comment*/",\n  /* block comment */\n  "list": [1, 2, ],\n}';
	assert.deepEqual(mod.parseLooseJson(input), {
		url: 'https://a.test/*not-a-comment*/',
		list: [1, 2],
	});
});

test('localeChain and pickIcon resolve fallback order and nearest icon size', () => {
	assert.deepEqual(mod.localeChain('en', 'pt-BR'), ['pt_BR', 'pt', 'en']);
	assert.deepEqual(mod.localeChain('en_US', 'en-US'), ['en_US', 'en']);
	assert.deepEqual(mod.localeChain(undefined, 'fr-CA'), ['fr_CA', 'fr']);

	assert.equal(mod.pickIcon(undefined, 32), null);
	assert.equal(mod.pickIcon('solo.png', 48), 'solo.png');
	assert.equal(
		mod.pickIcon({ 16: 'a.png', 32: 'b.png', 128: 'c.png' }, 32),
		'b.png',
	);
	assert.equal(
		mod.pickIcon({ 16: 'a.png', 48: 'b.png', 128: 'c.png' }, 24),
		'b.png',
	);
	assert.equal(mod.pickIcon({ 16: 'a.png', 24: 'b.png' }, 64), 'b.png');
});
