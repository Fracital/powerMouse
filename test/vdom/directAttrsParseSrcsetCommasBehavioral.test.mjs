import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadAttrs() {
	const result = await esbuild.build({
		entryPoints: ['src/direct/attrs.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { parseSrcset } = await loadAttrs();

describe('direct/attrs parseSrcset comma handling (E810)', () => {
	test('preserves internal commas in CDN URLs and strips trailing commas on data URLs', () => {
		const cdn = parseSrcset(
			'https://cdn.ex.com/w_100,h_100/a.jpg 1x, https://cdn.ex.com/w_200,h_200/a.jpg 2x',
			'https://ex.com/',
		);
		assert.deepEqual(cdn, [
			{ url: 'https://cdn.ex.com/w_100,h_100/a.jpg', descriptor: '1x' },
			{ url: 'https://cdn.ex.com/w_200,h_200/a.jpg', descriptor: '2x' },
		]);

		const dataTrailing = parseSrcset(
			'data:image/png;base64,AAA, b.png 2x',
			'https://ex.com/',
		);
		assert.deepEqual(dataTrailing, [
			{ url: 'data:image/png;base64,AAA', descriptor: '' },
			{ url: 'https://ex.com/b.png', descriptor: '2x' },
		]);

		const compact = parseSrcset('a.jpg 1x,b.jpg 2x', 'https://ex.com/');
		assert.deepEqual(compact, [
			{ url: 'https://ex.com/a.jpg', descriptor: '1x' },
			{ url: 'https://ex.com/b.jpg', descriptor: '2x' },
		]);
	});
});
