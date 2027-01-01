import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadUserAgent() {
	const result = await esbuild.build({
		entryPoints: ['src/userAgent.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { normalizeHeadlessBrand, normalizeHeadlessUA, userAgentIdentity } =
	await loadUserAgent();

describe('userAgent normalization and identity', () => {
	test('normalizeHeadlessUA and normalizeHeadlessBrand replace HeadlessChrome tokens only', () => {
		const ua =
			'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/130.0.6723.58 Safari/537.36';
		assert.equal(
			normalizeHeadlessUA(ua),
			'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.58 Safari/537.36',
		);
		assert.equal(
			normalizeHeadlessUA('Mozilla/5.0 Chrome/130.0.0.0'),
			'Mozilla/5.0 Chrome/130.0.0.0',
		);
		assert.equal(normalizeHeadlessBrand('HeadlessChrome'), 'Google Chrome');
		assert.equal(normalizeHeadlessBrand('Chromium'), 'Chromium');
	});

	test('userAgentIdentity resolves desktop Linux, mobile Android, and rejects non-Chrome UAs', () => {
		const desktop = userAgentIdentity(
			'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130.0.6723.58 Safari/537.36',
		);
		assert.equal(desktop.major, '130');
		assert.equal(desktop.fullVersion, '130.0.6723.58');
		assert.equal(desktop.platform, 'Linux x86_64');
		assert.equal(desktop.uaPlatform, 'Linux');
		assert.equal(desktop.mobile, false);
		assert.equal(desktop.architecture, 'x86');
		assert.equal(desktop.bitness, '64');
		assert.equal(desktop.wow64, false);
		assert.deepEqual(desktop.formFactors, ['Desktop']);
		assert.deepEqual(desktop.brands, [
			{ brand: 'Not/A)Brand', version: '8' },
			{ brand: 'Chromium', version: '130' },
			{ brand: 'Google Chrome', version: '130' },
		]);
		assert.deepEqual(desktop.fullVersionList, [
			{ brand: 'Not/A)Brand', version: '8.0.0.0' },
			{ brand: 'Chromium', version: '130.0.6723.58' },
			{ brand: 'Google Chrome', version: '130.0.6723.58' },
		]);

		const mobile = userAgentIdentity(
			'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/130.0.6723.58 Mobile Safari/537.36',
		);
		assert.equal(mobile.mobile, true);
		assert.equal(mobile.uaPlatform, 'Android');
		assert.equal(mobile.platform, 'Linux armv8l');
		assert.equal(mobile.platformVersion, '10.0.0');
		assert.equal(mobile.architecture, '');
		assert.equal(mobile.bitness, '');
		assert.deepEqual(mobile.formFactors, ['Mobile']);

		assert.throws(
			() => userAgentIdentity('Mozilla/5.0 Firefox/130.0'),
			TypeError,
		);
	});
});
