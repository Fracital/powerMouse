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

test('worker XHR strips fragments without URL clones and worker Permissions/ServiceWorkerGlobal reuse fastCanonicalOrigin', async () => {
	const xhrSrc = readFileSync(
		'src/inject/worker/modules/XMLHttpRequest.ts',
		'utf8',
	);
	const permSrc = readFileSync(
		'src/inject/worker/modules/Permissions.ts',
		'utf8',
	);
	const swgSrc = readFileSync(
		'src/inject/worker/modules/ServiceWorkerGlobal.ts',
		'utf8',
	);

	assert.equal(xhrSrc.includes('const shown = new URL(target.href);'), false);
	assert.equal(xhrSrc.includes('const plain = new URL(target.href);'), false);
	assert.equal(xhrSrc.includes("shownHref.indexOf('#')"), true);
	assert.equal(xhrSrc.includes("plainHref.indexOf('#')"), true);
	assert.equal(permSrc.includes('fastCanonicalOrigin('), true);
	assert.equal(swgSrc.includes('fastCanonicalOrigin('), true);

	// Differential parity for hash stripping on serialized URL.href.
	const urls = [
		'https://user:pass@example.test/path?q=1#frag',
		'https://user:pass@example.test/path?q=1',
		'https://example.test/path#',
		'https://example.test/path#a#b',
	];
	for (const raw of urls) {
		const target = new URL(raw);
		const href = target.href;
		const hash = href.indexOf('#');
		const fast = hash === -1 ? href : href.slice(0, hash);
		const expected = new URL(href);
		expected.hash = '';
		assert.equal(fast, expected.href, `hash strip mismatch for ${raw}`);
	}

	const { fastCanonicalOrigin } = await loadUrlShape();
	assert.equal(
		fastCanonicalOrigin('https://example.test/sub'),
		'https://example.test',
	);
	assert.equal(fastCanonicalOrigin('https://xn--99999999/a'), null);
	assert.equal(fastCanonicalOrigin('https://EXAMPLE.TEST/a'), null);
});
