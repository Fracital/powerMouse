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

const { capitalizeHeader, capitalizeHeaders, rewriteLinkHeader } =
	await loadModule('src/headers.ts');
const { normalizeHeadlessBrand, normalizeHeadlessUA, userAgentIdentity } =
	await loadModule('src/userAgent.ts');

describe('src/headers capitalization and rewriteLinkHeader', () => {
	test('preserves duplicate Set-Cookie headers with standard casing', () => {
		assert.equal(capitalizeHeader('content-type'), 'Content-Type');
		assert.equal(capitalizeHeader('x-custom-foo'), 'x-custom-foo');
		const headers = new Headers();
		headers.append('set-cookie', 'a=1');
		headers.append('set-cookie', 'b=2');
		headers.set('content-type', 'text/html');
		const raw = capitalizeHeaders(headers);
		assert.deepEqual(raw, [
			['Content-Type', 'text/html'],
			['Set-Cookie', 'a=1'],
			['Set-Cookie', 'b=2'],
		]);
	});

	test('rewriteLinkHeader strips integrity only on rewritten entries', () => {
		const input =
			'</app.js>; rel=preload; as=script; integrity="sha384-AbC", </logo.png>; rel=preload; as=image; integrity="sha384-XyZ"';
		const out = rewriteLinkHeader(input, (target, params, raw) => {
			if (params.as === 'script') {
				assert.equal(raw.integrity, 'sha384-AbC');
				return { href: `/proxied${target}`, rewritten: true };
			}
			return { href: `/bin${target}`, rewritten: false };
		});
		assert.equal(
			out,
			'</proxied/app.js>; rel=preload; as=script,</bin/logo.png>; rel=preload; as=image; integrity="sha384-XyZ"',
		);
	});
});

describe('src/userAgent headless normalization and identity', () => {
	test('normalizes HeadlessChrome tokens and derives Desktop/Android identities', () => {
		assert.equal(
			normalizeHeadlessUA('Mozilla/5.0 HeadlessChrome/158.0.0.0 Safari/537.36'),
			'Mozilla/5.0 Chrome/158.0.0.0 Safari/537.36',
		);
		assert.equal(normalizeHeadlessBrand('HeadlessChrome'), 'Google Chrome');

		const desktop = userAgentIdentity(
			'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/158.0.0.0 Safari/537.36',
		);
		assert.equal(desktop.uaPlatform, 'Linux');
		assert.equal(desktop.mobile, false);
		assert.deepEqual(desktop.formFactors, ['Desktop']);
		assert.equal(desktop.major, '158');

		const mobile = userAgentIdentity(
			'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile Safari/537.36',
		);
		assert.equal(mobile.uaPlatform, 'Android');
		assert.equal(mobile.mobile, true);
		assert.deepEqual(mobile.formFactors, ['Mobile']);

		assert.throws(
			() => userAgentIdentity('Mozilla/5.0 Firefox/128.0'),
			(err) => err instanceof TypeError,
		);
	});
});
