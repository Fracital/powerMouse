import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { parseRefresh } = await loadModule('src/refresh.ts');
const { acceptLanguage } = await loadModule('src/acceptLanguage.ts');

describe('src/refresh', () => {
	test('parses reload-only, separators, quotes, missing =, and NBSP/C0 whitespace', () => {
		assert.deepEqual(parseRefresh('5'), { time: '5', url: null });
		assert.deepEqual(parseRefresh(' 5.5 ; URL = "https://site.example/a" '), {
			time: '5.5',
			url: 'https://site.example/a',
		});
		assert.deepEqual(parseRefresh("0, url='https://site.example/b"), {
			time: '0',
			url: 'https://site.example/b',
		});
		assert.deepEqual(parseRefresh('3; urlhttps://site.example/c'), {
			time: '3',
			url: 'urlhttps://site.example/c',
		});
		assert.deepEqual(parseRefresh('0; url=\u00a0javascript:alert(1)'), {
			time: '0',
			url: '\u00a0javascript:alert(1)',
		});
		assert.deepEqual(parseRefresh('0; url=\x01https://site.example/d '), {
			time: '0',
			url: 'https://site.example/d',
		});
		assert.deepEqual(parseRefresh('1; url="   "'), { time: '1', url: null });
	});
});

describe('src/acceptLanguage', () => {
	test('builds weighted Accept-Language headers with base insertion, floor, and frozen cache', () => {
		assert.equal(acceptLanguage(undefined), null);
		assert.equal(acceptLanguage([]), null);
		assert.equal(acceptLanguage(['', 'en-US', 'en-US']), 'en-US,en;q=0.9');
		assert.equal(
			acceptLanguage(['en-US', 'fr', 'en']),
			'en-US,fr;q=0.9,en;q=0.8',
		);

		const many = [
			'l0',
			'l1',
			'l2',
			'l3',
			'l4',
			'l5',
			'l6',
			'l7',
			'l8',
			'l9',
			'l10',
		];
		assert.equal(
			acceptLanguage(many),
			'l0,l1;q=0.9,l2;q=0.8,l3;q=0.7,l4;q=0.6,l5;q=0.5,l6;q=0.4,l7;q=0.3,l8;q=0.2,l9;q=0.1,l10;q=0.1',
		);

		const frozen = Object.freeze(['de-AT', 'ja']);
		assert.equal(acceptLanguage(frozen), 'de-AT,de;q=0.9,ja;q=0.8');
		assert.equal(acceptLanguage(frozen), 'de-AT,de;q=0.9,ja;q=0.8');
	});
});
