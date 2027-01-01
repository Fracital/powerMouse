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
					filterNativeRequestHeaders,
					browserBytes,
				} from './src/server/filterHeaders.ts';
				export { BYTES_MARKER } from './src/transport/messages.ts';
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

test('filterNativeRequestHeaders clones headers and runs additionalFilter', async () => {
	const { filterNativeRequestHeaders, StompURL } = await loadFilterHeaders();
	const url = new StompURL(
		'https://example.com/img.png',
		{ type: 'plain', key: '' },
		'/stomp/',
	);
	const orig = new Headers({ accept: 'image/*', 'x-one': '1' });

	const out = filterNativeRequestHeaders(orig, url, (_raw, filtered, u) => {
		filtered.set('x-url', u.url.hostname);
	});
	assert.equal(out.get('accept'), 'image/*');
	assert.equal(out.get('x-one'), '1');
	assert.equal(out.get('x-url'), 'example.com');
	assert.equal(orig.has('x-url'), false);
});

test('browserBytes rewrites non-ASCII Content-Disposition and encodes RFC 8187 attr-chars', async () => {
	const { browserBytes, BYTES_MARKER } = await loadFilterHeaders();

	// UTF-8 bytes for "cafe\u0301 (a)*'.txt" -> Latin-1 byte string
	const rawUtf8 = new TextEncoder().encode("caf\u00e9 (a)*'.txt");
	const byteStr = String.fromCharCode(...rawUtf8);
	const headers = new Headers({
		'content-disposition': `attachment; filename="${byteStr}"`,
		'x-non-ascii': 'a\xffb',
		'server-timing': 'site;desc="\xff"',
	});

	browserBytes(headers, new URL('https://example.com/download'), false);
	const cd = headers.get('content-disposition');
	assert.equal(
		cd,
		"attachment; filename*=UTF-8''caf%C3%A9%20%28a%29%2A%27.txt",
	);

	const st = headers.get('server-timing') ?? '';
	assert.ok(st.includes(`${BYTES_MARKER};desc=`));
	assert.ok(st.includes('content-disposition:'));
	assert.ok(st.includes('x-non-ascii:a%FFb'));
	// Site's own server-timing must not be mirrored into the BYTES_MARKER list.
	assert.equal(st.includes('server-timing:'), false);
});

test('browserBytes handles invalid UTF-8 fallback, filename* precedence, and navigation defaults', async () => {
	const { browserBytes } = await loadFilterHeaders();

	// Invalid UTF-8 bytes fall back to URL path segment.
	const bad = new Headers({
		'content-disposition': 'attachment; filename="\xff\xfe"',
	});
	browserBytes(bad, new URL('https://example.com/files/report.pdf'), false);
	assert.equal(
		bad.get('content-disposition'),
		"attachment; filename*=UTF-8''report.pdf",
	);

	// Trailing slash falls back to hostname.
	const badRoot = new Headers({
		'content-disposition': 'attachment; filename="\xff"',
	});
	browserBytes(badRoot, new URL('https://files.example.org/'), false);
	assert.equal(
		badRoot.get('content-disposition'),
		"attachment; filename*=UTF-8''files.example.org",
	);

	// Existing filename* drops non-ASCII raw filename while keeping ASCII filename.
	const withExt = new Headers({
		'content-disposition':
			'attachment; filename="\xff"; filename*=UTF-8\'\'ok.txt',
	});
	browserBytes(withExt, new URL('https://example.com/'), false);
	assert.equal(
		withExt.get('content-disposition'),
		"attachment; filename*=UTF-8''ok.txt",
	);

	// Missing filename gets URL name only for navigations.
	const nav = new Headers({ 'content-disposition': 'attachment' });
	browserBytes(nav, new URL('https://example.com/archive.zip'), true);
	assert.equal(
		nav.get('content-disposition'),
		"attachment; filename*=UTF-8''archive.zip",
	);

	const sub = new Headers({ 'content-disposition': 'attachment' });
	browserBytes(sub, new URL('https://example.com/archive.zip'), false);
	assert.equal(sub.get('content-disposition'), 'attachment');
});
