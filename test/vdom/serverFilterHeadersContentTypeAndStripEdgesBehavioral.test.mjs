import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadFilterHeaders() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					REDIRECT_STATUSES,
					locationURL,
					filterResponseHeaders,
				} from './src/server/filterHeaders.ts';
				export { default as StompURL } from './src/StompURL.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

test('filterResponseHeaders strips isolation, reporting, and proxy-binding headers', async () => {
	const { filterResponseHeaders, StompURL } = await loadFilterHeaders();
	const url = new StompURL(
		'https://example.com/doc',
		{ type: 'plain', key: '' },
		'/stomp/',
	);
	const raw = new Headers({
		'content-security-policy': "default-src 'self'",
		'content-security-policy-report-only': "default-src 'none'",
		'cross-origin-resource-policy': 'same-origin',
		'cross-origin-opener-policy': 'same-origin',
		'cross-origin-embedder-policy': 'require-corp',
		'document-isolation-policy': 'isolate-and-require-corp',
		'origin-agent-cluster': '?1',
		'strict-transport-security': 'max-age=31536000',
		'clear-site-data': '"cookies"',
		'speculation-rules': '"/rules.json"',
		'integrity-policy': 'blocked-destinations=(script)',
		'set-login': 'logged-in',
		'activate-storage-access': 'load',
		'use-as-dictionary': 'match="/app/*"',
		'permissions-policy': 'camera=()',
		'report-to': 'default',
		nel: '{"max_age":60}',
		'set-cookie': 'a=1',
		'x-content-type-options': 'nosniff',
		'access-control-allow-origin': '*',
		'x-custom': 'keep',
	});

	const out = filterResponseHeaders(raw, 200, url, (r) => r.url.href);
	for (const removed of [
		'content-security-policy',
		'content-security-policy-report-only',
		'cross-origin-resource-policy',
		'cross-origin-opener-policy',
		'cross-origin-embedder-policy',
		'document-isolation-policy',
		'origin-agent-cluster',
		'strict-transport-security',
		'clear-site-data',
		'speculation-rules',
		'integrity-policy',
		'set-login',
		'activate-storage-access',
		'use-as-dictionary',
		'permissions-policy',
		'report-to',
		'nel',
		'set-cookie',
		'x-content-type-options',
	]) {
		assert.equal(out.has(removed), false, `expected ${removed} stripped`);
	}
	assert.equal(out.get('access-control-allow-origin'), '*');
	assert.equal(out.get('x-custom'), 'keep');
});

test('filterResponseHeaders deduplicates Content-Type with charset and quote rules', async () => {
	const { filterResponseHeaders, StompURL } = await loadFilterHeaders();
	const url = new StompURL(
		'https://example.com/asset',
		{ type: 'plain', key: '' },
		'/stomp/',
	);
	const filterCt = (ct) =>
		filterResponseHeaders(
			new Headers({ 'content-type': ct }),
			200,
			url,
			(r) => r.url.href,
		).get('content-type');

	assert.equal(
		filterCt('application/octet-stream, application/javascript'),
		'application/javascript',
	);
	assert.equal(filterCt('*/*, text/html'), 'text/html');
	assert.equal(filterCt('invalid, also-bad'), 'invalid');
	assert.equal(
		filterCt('text/html; charset=iso-8859-1, text/html'),
		'text/html;charset=iso-8859-1',
	);
	assert.equal(
		filterCt('text/html; charset=iso-8859-1, application/json'),
		'application/json',
	);
	assert.equal(
		filterCt('text/plain; param="a, b"'),
		'text/plain; param="a, b"',
	);
});

test('filterResponseHeaders rewrites Location only for redirect statuses and locationURL escapes high bytes', async () => {
	const { REDIRECT_STATUSES, locationURL, filterResponseHeaders, StompURL } =
		await loadFilterHeaders();
	const url = new StompURL(
		'https://example.com/from',
		{ type: 'plain', key: '' },
		'/stomp/',
	);

	for (const status of REDIRECT_STATUSES) {
		const out = filterResponseHeaders(
			new Headers({ location: '/next' }),
			status,
			url,
			(r) => `proxied:${r.url.href}`,
		);
		assert.equal(out.get('location'), 'proxied:https://example.com/next');
	}

	for (const status of [200, 201, 204]) {
		const out = filterResponseHeaders(
			new Headers({ location: '/next' }),
			status,
			url,
			(r) => `proxied:${r.url.href}`,
		);
		assert.equal(out.get('location'), '/next');
	}

	const escaped = locationURL('/p/\xff', new URL('https://example.com/'));
	assert.equal(escaped?.href, 'https://example.com/p/%FF');
	assert.equal(
		locationURL('http://[invalid', new URL('https://example.com/')),
		null,
	);
});
