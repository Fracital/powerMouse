import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const built = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('History, Navigate, and Framing reuse fastCanonicalOrigin and reject local unguarded fastOrigin', async () => {
	const historySrc = readFileSync('src/inject/dom/modules/History.ts', 'utf8');
	const navigateSrc = readFileSync(
		'src/inject/dom/modules/Navigate.ts',
		'utf8',
	);
	const framingSrc = readFileSync('src/inject/dom/modules/Framing.ts', 'utf8');

	assert.equal(historySrc.includes('const fastOrigin ='), false);
	assert.equal(
		historySrc.includes('fastCanonicalOrigin(real) ?? new URL(real).origin'),
		true,
	);
	assert.equal(
		navigateSrc.includes(
			'(fastCanonicalOrigin(referrer) ?? new URL(referrer).origin)',
		),
		true,
	);
	assert.equal(
		framingSrc.includes('const fastOrigin = fastCanonicalOrigin(referrer);'),
		true,
	);

	const { fastCanonicalOrigin } = await loadUrlShape();
	const cases = [
		'https://example.com/path?a=1#frag',
		'http://sub.example.test/html/abc',
		'https://example.com',
		'https://example.com:8443/path',
		'https://EXAMPLE.COM/path',
		'https://xn--99999999/a',
		'https://xn--/a',
		'https://sub.xn--99999999.com/a',
		'https://user:pass@example.com/a',
		'about:blank',
	];
	for (const url of cases) {
		const fast = fastCanonicalOrigin(url);
		if (fast !== null) {
			assert.equal(fast, new URL(url).origin, `mismatch for ${url}`);
		}
	}
	assert.equal(
		fastCanonicalOrigin('https://example.com/a'),
		'https://example.com',
	);
	assert.equal(fastCanonicalOrigin('https://xn--99999999/a'), null);
	assert.equal(fastCanonicalOrigin('https://xn--/a'), null);
	assert.equal(fastCanonicalOrigin('https://sub.xn--99999999.com/a'), null);
});
