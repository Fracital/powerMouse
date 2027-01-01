import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const shadowSrc = fs.readFileSync(
	path.join(ROOT, 'src/vdom/ShadowFrame.ts'),
	'utf8',
);

test('ShadowFrame.isChromeWebStoreUrl fast-skips non-CWS URLs and keeps exact CWS matching', () => {
	const start = shadowSrc.indexOf('\tprivate isChromeWebStoreUrl(');
	const end = shadowSrc.indexOf(
		'\n\tprivate async tryChromeWebStoreButtonFallback(',
	);
	assert.ok(start !== -1 && end > start);
	const methodSrc = shadowSrc.slice(start, end).replace('private ', '');
	assert.ok(
		methodSrc.includes("!rawUrl.includes('chromewebstore.google.com')"),
	);
	assert.ok(methodSrc.includes("!rawUrl.includes('chrome.google.com')"));

	const js = esbuild.transformSync(
		`class Probe { ${methodSrc} }\nreturn new Probe();`,
		{ loader: 'ts' },
	).code;
	const probe = new Function(js)();

	assert.equal(
		probe.isChromeWebStoreUrl('https://chromewebstore.google.com/detail/abc'),
		true,
	);
	assert.equal(
		probe.isChromeWebStoreUrl('https://chrome.google.com/webstore/detail/abc'),
		true,
	);
	assert.equal(
		probe.isChromeWebStoreUrl('https://chrome.google.com/intl/en'),
		false,
	);
	assert.equal(probe.isChromeWebStoreUrl('https://example.com/page'), false);
	assert.equal(
		probe.isChromeWebStoreUrl(
			'https://evil.test/?r=https://chromewebstore.google.com',
		),
		false,
	);
	assert.equal(
		probe.isChromeWebStoreUrl('http://chromewebstore.google.com/detail/abc'),
		false,
	);
	assert.equal(probe.isChromeWebStoreUrl('not a url'), false);
});
