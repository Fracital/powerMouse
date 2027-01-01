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
const { resolveMaybe, parseSrcset } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('resolveMaybe and parseSrcset relative-path fast path matches new URL()', () => {
	const base = 'https://www.example.com/blog/2026/post.html?ref=a/b#top';
	assert.equal(
		resolveMaybe('img/hero.webp?v=2', base),
		'https://www.example.com/blog/2026/img/hero.webp?v=2',
	);
	assert.equal(
		resolveMaybe('hero.png', 'https://www.example.com'),
		'https://www.example.com/hero.png',
	);
	assert.equal(
		resolveMaybe('hero.png', 'https://www.example.com?q=a/b'),
		'https://www.example.com/hero.png',
	);
	// Dot segments and schemes fall through cleanly
	assert.equal(
		resolveMaybe('../up.png', base),
		'https://www.example.com/blog/up.png',
	);
	assert.equal(
		resolveMaybe('img/../ok.png', base),
		'https://www.example.com/blog/2026/ok.png',
	);
	assert.equal(resolveMaybe('mailto:test@example.com', base), null);

	const raw = 'a.webp 1x, sub/b.webp 2x, sub/c.webp?x=1 3x, ../d.webp 4x';
	assert.deepEqual(parseSrcset(raw, base), [
		{ url: 'https://www.example.com/blog/2026/a.webp', descriptor: '1x' },
		{ url: 'https://www.example.com/blog/2026/sub/b.webp', descriptor: '2x' },
		{
			url: 'https://www.example.com/blog/2026/sub/c.webp?x=1',
			descriptor: '3x',
		},
		{ url: 'https://www.example.com/blog/d.webp', descriptor: '4x' },
	]);
});
