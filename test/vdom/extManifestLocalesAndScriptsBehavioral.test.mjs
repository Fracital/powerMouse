import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadManifest() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					getMessage,
					localeChain,
					localize,
					normalizeMessages,
					parseLooseJson,
					parseManifest,
					pickIcon,
					specialMessages,
				} from './src/extensions/manifest.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('parseLooseJson and parseManifest handle BOM, comments, trailing commas, and validation errors', async () => {
	const { parseLooseJson, parseManifest } = await loadManifest();

	const parsed = parseLooseJson(
		'\uFEFF{\n// line comment\n"url": "https://a.test/*not comment*/",\n"list": [1, /* block */ 2, /* trailing */ ],\n"name": "Demo",\n}',
	);
	assert.deepEqual(parsed, {
		url: 'https://a.test/*not comment*/',
		list: [1, 2],
		name: 'Demo',
	});

	assert.throws(
		() => parseManifest('{"manifest_version": 3}'),
		/manifest\.json has no "name"/,
	);
	assert.throws(
		() => parseManifest('{"name": "X", "manifest_version": 4}'),
		/manifest_version 4; STomp runs 2 and 3/,
	);
	assert.throws(
		() => parseManifest('{invalid'),
		/manifest\.json is not valid JSON/,
	);
	assert.equal(
		parseManifest('{"name": "Ok", "manifest_version": 3}').name,
		'Ok',
	);
});

test('normalizeMessages, localeChain, specialMessages, getMessage, localize, and pickIcon', async () => {
	const {
		getMessage,
		localeChain,
		localize,
		normalizeMessages,
		pickIcon,
		specialMessages,
	} = await loadManifest();

	assert.deepEqual(localeChain('en', 'fr-CA'), ['fr_CA', 'fr', 'en']);
	assert.deepEqual(localeChain('en', 'en-US'), ['en_US', 'en']);

	const special = specialMessages('ext-id', 'en_US');
	const cat = normalizeMessages({
		Greeting: {
			message: 'Hello $USER$ ($$) $1',
			placeholders: { user: { content: '$1' } },
		},
		Ignored: { message: 123 },
	});
	assert.equal(Object.hasOwn(cat, 'ignored'), false);
	assert.equal(
		getMessage([cat], 'greeting', ['Ada'], special),
		'Hello Ada ($) Ada',
	);
	assert.equal(
		getMessage([cat], '@@extension_id', undefined, special),
		'ext-id',
	);
	assert.equal(getMessage([cat], '@@unknown', undefined, special), '');
	assert.equal(
		localize('__MSG_greeting__ __MSG_missing__', [cat], special),
		'Hello  ($)  __MSG_missing__',
	);

	assert.equal(pickIcon(undefined), null);
	assert.equal(pickIcon('icon.png'), 'icon.png');
	assert.equal(
		pickIcon({ 16: '16.png', 48: '48.png', bad: 'x.png' }, 32),
		'48.png',
	);
	assert.equal(pickIcon({ 16: '16.png', 24: '24.png' }, 64), '24.png');
});
