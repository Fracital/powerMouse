import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadMatch() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseOrigin, topHostOf } from './src/extensions/dnr/match.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('parseOrigin and topHostOf match URL fallback semantics on fast and non-canonical inputs', async () => {
	const { parseOrigin, topHostOf } = await loadMatch();

	// Fast canonical http/https hosts.
	assert.equal(parseOrigin('https://example.com/path?a=1#h'), 'example.com');
	assert.equal(parseOrigin('http://sub.example.org/'), 'sub.example.org');
	assert.equal(parseOrigin('https://api.service.io'), 'api.service.io');

	// Non-canonical inputs fall back to URL parsing accurately.
	assert.equal(parseOrigin('https://EXAMPLE.COM/path'), 'example.com');
	assert.equal(
		parseOrigin('https://sub.example.com:8443/path'),
		'sub.example.com',
	);
	assert.equal(
		parseOrigin('https://user:pass@example.com/path'),
		'example.com',
	);
	assert.equal(parseOrigin('http://127.0.0.1:8080/'), '127.0.0.1');
	assert.equal(
		parseOrigin('https://xn--bcher-kva.example/'),
		'xn--bcher-kva.example',
	);
	assert.equal(
		parseOrigin(`chrome-extension://${'a'.repeat(32)}/popup.html`),
		'a'.repeat(32),
	);

	// Opaque and invalid origins return null.
	assert.equal(parseOrigin(null), null);
	assert.equal(parseOrigin(undefined), null);
	assert.equal(parseOrigin(''), null);
	assert.equal(parseOrigin('null'), null);
	assert.equal(parseOrigin('data:text/html,hi'), null);
	assert.equal(parseOrigin('about:blank'), null);
	assert.equal(parseOrigin('not-a-url'), null);

	// topHostOf uses fast path for canonical main_frame URLs and falls back safely.
	assert.equal(
		topHostOf({ type: 'main_frame', url: 'https://news.example.com/article' }),
		'news.example.com',
	);
	assert.equal(
		topHostOf({ type: 'main_frame', url: 'https://NEWS.EXAMPLE.COM:444/a' }),
		'news.example.com',
	);
	assert.equal(topHostOf({ type: 'main_frame', url: ':::bad:::' }), '');
	assert.equal(
		topHostOf({
			type: 'script',
			url: 'https://cdn.example.net/app.js',
			topUrl: 'https://app.example.com/home',
			initiator: 'https://other.example.org',
		}),
		'app.example.com',
	);
	assert.equal(
		topHostOf({
			type: 'script',
			url: 'https://cdn.example.net/app.js',
			topUrl: 'about:blank',
			initiator: 'https://init.example.org/p',
		}),
		'init.example.org',
	);
});
