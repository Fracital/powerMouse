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

describe('direct/attrs parseSrcset semantics and parity', () => {
	test('handles comma-without-space descriptors, data: commas, and relative URLs', () => {
		const base = 'https://app.example.com/dir/page.html';
		assert.deepEqual(
			parseSrcset('a.jpg 1x,b.jpg 2x, data:image/png;base64,AAAA 3x', base),
			[
				{ url: 'https://app.example.com/dir/a.jpg', descriptor: '1x' },
				{ url: 'https://app.example.com/dir/b.jpg', descriptor: '2x' },
				{ url: 'data:image/png;base64,AAAA', descriptor: '3x' },
			],
		);
		assert.deepEqual(parseSrcset(' bare.png , next.png 640w ', base), [
			{ url: 'https://app.example.com/dir/bare.png', descriptor: '' },
			{ url: 'https://app.example.com/dir/next.png', descriptor: '640w' },
		]);
		assert.deepEqual(parseSrcset('   ,  ', base), []);
	});
});
