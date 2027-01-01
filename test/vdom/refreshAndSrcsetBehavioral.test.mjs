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
const { parseSrcset, stringifySrcset } = await loadModule('src/srcset.ts');

describe('src/refresh parseRefresh', () => {
	test('parses semicolon, comma, quoted, bare url, and reload-only values', () => {
		assert.deepEqual(parseRefresh('5; url=https://a.example/next'), {
			time: '5',
			url: 'https://a.example/next',
		});
		assert.deepEqual(parseRefresh('0, URL="https://a.example/b"'), {
			time: '0',
			url: 'https://a.example/b',
		});
		assert.deepEqual(parseRefresh("3; url='https://a.example/c'"), {
			time: '3',
			url: 'https://a.example/c',
		});
		assert.deepEqual(parseRefresh('10; https://a.example/bare'), {
			time: '10',
			url: 'https://a.example/bare',
		});
		assert.deepEqual(parseRefresh('7'), { time: '7', url: null });
		assert.deepEqual(parseRefresh('5; url=   '), { time: '5', url: null });
	});
});

describe('src/srcset parseSrcset and stringifySrcset', () => {
	test('round-trips density, width, height, and CDN commas', () => {
		const input =
			'https://cdn.example/img/w_100,h_100/a.png 100w, https://cdn.example/b.png 2x, https://cdn.example/c.png, https://cdn.example/d.png 50h';
		const parsed = parseSrcset(input);
		assert.deepEqual(parsed, [
			{ url: 'https://cdn.example/img/w_100,h_100/a.png', width: 100 },
			{ url: 'https://cdn.example/b.png', density: 2 },
			{ url: 'https://cdn.example/c.png' },
			{ url: 'https://cdn.example/d.png', height: 50 },
		]);
		assert.equal(
			stringifySrcset(parsed),
			'https://cdn.example/img/w_100,h_100/a.png 100w, https://cdn.example/b.png 2x, https://cdn.example/c.png, https://cdn.example/d.png 50h',
		);
	});
});
