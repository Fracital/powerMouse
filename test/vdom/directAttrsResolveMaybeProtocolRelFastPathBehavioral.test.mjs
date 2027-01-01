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
const { resolveMaybe } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('resolveMaybe protocol-relative fast path matches new URL() for canonical and fallback URLs', () => {
	const httpsBase = 'https://www.example.com/app/page.html';
	const httpBase = 'http://www.example.com/app/page.html';

	assert.equal(
		resolveMaybe('//cdn.example.com/assets/app.js?v=1#top', httpsBase),
		'https://cdn.example.com/assets/app.js?v=1#top',
	);
	assert.equal(
		resolveMaybe('//static.example.org/font.woff2', httpBase),
		'http://static.example.org/font.woff2',
	);

	// Fallbacks normalize identically via new URL()
	assert.equal(
		resolveMaybe('//CDN.EXAMPLE.COM/img.png', httpsBase),
		'https://cdn.example.com/img.png',
	);
	assert.equal(
		resolveMaybe('//cdn.example.com:443/img.png', httpsBase),
		'https://cdn.example.com/img.png',
	);
	assert.equal(
		resolveMaybe('//cdn.example.com/a/../b.png', httpsBase),
		'https://cdn.example.com/b.png',
	);
	assert.equal(
		resolveMaybe('//cdn.example.com', httpsBase),
		'https://cdn.example.com/',
	);
	assert.equal(
		resolveMaybe('/local/logo.svg', httpsBase),
		'https://www.example.com/local/logo.svg',
	);
	assert.equal(
		resolveMaybe('https://other.example.com/x.js', httpsBase),
		'https://other.example.com/x.js',
	);
	assert.equal(resolveMaybe('javascript:alert(1)', httpsBase), null);
});
