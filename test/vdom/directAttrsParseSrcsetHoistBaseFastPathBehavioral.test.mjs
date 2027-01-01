import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/direct/attrs.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { parseSrcset } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('parseSrcset hoisted base origin/scheme fast path preserves exact candidate URLs and descriptors', () => {
	const base = 'https://www.example.com/blog/post.html';
	const raw =
		'/img/1x.webp 1x, //cdn.example.org/img/2x.webp 2x, https://static.example.net/img/3x.webp 3x, rel/4x.webp 4x';
	assert.deepEqual(parseSrcset(raw, base), [
		{ url: 'https://www.example.com/img/1x.webp', descriptor: '1x' },
		{ url: 'https://cdn.example.org/img/2x.webp', descriptor: '2x' },
		{ url: 'https://static.example.net/img/3x.webp', descriptor: '3x' },
		{ url: 'https://www.example.com/blog/rel/4x.webp', descriptor: '4x' },
	]);
	assert.deepEqual(
		parseSrcset('/a.png 100w,/b.png 200w', 'http://site.example/p'),
		[
			{ url: 'http://site.example/a.png', descriptor: '100w' },
			{ url: 'http://site.example/b.png', descriptor: '200w' },
		],
	);
});
