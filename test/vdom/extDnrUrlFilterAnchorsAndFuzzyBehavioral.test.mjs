import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					ANCHOR_BOUNDARY,
					ANCHOR_NONE,
					ANCHOR_SUBDOMAIN,
					lowerAscii,
					matchPattern,
					parseUrlFilter,
					preparePattern,
					urlInfo,
				} from './src/extensions/dnr/urlFilter.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

function compileFilter(filter) {
	const parsed = mod.parseUrlFilter(filter);
	return mod.preparePattern(parsed.pattern, parsed.left, parsed.right);
}

function matches(filter, urlStr) {
	const info = mod.urlInfo(new URL(urlStr));
	return mod.matchPattern(
		compileFilter(filter),
		info.lower,
		info.hostBegin,
		info.hostEnd,
	);
}

test('lowerAscii and urlInfo handle uppercase, userinfo, and hostless URLs', () => {
	assert.equal(mod.lowerAscii('already-lower'), 'already-lower');
	assert.equal(mod.lowerAscii('MixedCase/Path'), 'mixedcase/path');

	const hostless = mod.urlInfo(new URL('data:text/plain,Hello'));
	assert.equal(hostless.hostBegin, 0);
	assert.equal(hostless.hostEnd, 0);

	const withUser = mod.urlInfo(new URL('https://u:p@Sub.Example.COM:8443/x'));
	assert.equal(
		withUser.spec.slice(withUser.hostBegin, withUser.hostEnd),
		'sub.example.com',
	);
});

test('matchPattern handles exact boundary, subdomain label jumping, empty patterns, and trailing separator', () => {
	// Empty patterns with and without anchors.
	assert.equal(matches('', 'https://example.com/'), true);
	assert.equal(matches('*', 'https://example.com/'), true);
	assert.equal(matches('||*', 'https://example.com/'), true);

	// Exact left + right boundary.
	assert.equal(matches('|https://a.test/|', 'https://a.test/'), true);
	assert.equal(matches('|https://a.test/|', 'https://a.test/extra'), false);

	// Subdomain anchor skips non-label substring and matches later label.
	assert.equal(
		matches('||example.com^', 'https://notexample.com.example.com/ok'),
		true,
	);
	assert.equal(matches('||example.com^', 'https://notexample.com/'), false);
	assert.equal(matches('||example.com^', 'data:text/plain,example.com'), false);

	// Left subdomain + right boundary.
	assert.equal(
		matches('||example.com/end|', 'https://sub.example.com/end'),
		true,
	);
	assert.equal(
		matches('||example.com/end|', 'https://sub.example.com/end2'),
		false,
	);

	// Trailing separator matches end-of-URL directly.
	assert.equal(matches('||example.com/api^', 'https://example.com/api'), true);
	assert.equal(
		matches('||example.com/api^', 'https://example.com/api?k=1'),
		true,
	);
	assert.equal(
		matches('||example.com/api^', 'https://example.com/apiv2'),
		false,
	);
});
