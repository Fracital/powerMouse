import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFilterHeaders() {
	const entry = path.resolve('src/server/filterHeaders.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('browserBytes records non-ASCII values in server-timing and skips site server-timing', async () => {
	const { browserBytes } = await loadFilterHeaders();
	const url = new URL('https://example.com/files/report.pdf');

	const asciiOnly = new Headers({ 'x-ok': 'plain-ascii' });
	browserBytes(asciiOnly, url, false);
	assert.equal(asciiOnly.get('server-timing'), null);

	const h = new Headers({
		'x-latin': 'caf\u00e9',
		'server-timing': 'app;desc="caf\u00e9"',
	});
	browserBytes(h, url, false);
	const st = h.get('server-timing') || '';
	assert.ok(st.includes('x-latin:caf%E9'), `unexpected server-timing: ${st}`);
	assert.ok(!st.includes('server-timing:'));
});

test('browserBytes normalizes Content-Disposition filename*, invalid UTF-8 fallback, and navigation defaults', async () => {
	const { browserBytes } = await loadFilterHeaders();

	// Non-ASCII UTF-8 filename rewritten to RFC 8187 filename* (escaping ', (, ), *)
	const utf8NameBytes = Buffer.from("a'b(c)*caf\u00e9.txt", 'utf8').toString(
		'latin1',
	);
	const h1 = new Headers({
		'content-disposition': `attachment; filename="${utf8NameBytes}"`,
	});
	browserBytes(h1, new URL('https://example.com/dl'), false);
	assert.equal(
		h1.get('content-disposition'),
		"attachment; filename*=UTF-8''a%27b%28c%29%2Acaf%C3%A9.txt",
	);
	assert.ok((h1.get('server-timing') || '').includes('content-disposition:'));

	// Invalid UTF-8 bytes fall back to URL path segment
	const h2 = new Headers({
		'content-disposition': 'attachment; filename="\xff\xfe.bin"',
	});
	browserBytes(h2, new URL('https://example.com/path/fallback.zip'), false);
	assert.equal(
		h2.get('content-disposition'),
		"attachment; filename*=UTF-8''fallback.zip",
	);

	// filename* present alongside raw non-ASCII filename drops raw filename
	const h3 = new Headers({
		'content-disposition':
			'attachment; filename="caf\u00e9.txt"; filename*=UTF-8\'\'caf%C3%A9.txt',
	});
	browserBytes(h3, new URL('https://example.com/dl'), false);
	assert.equal(
		h3.get('content-disposition'),
		"attachment; filename*=UTF-8''caf%C3%A9.txt",
	);

	// Attachment without filename: navigation adds URL name, subresource does not
	const hNav = new Headers({ 'content-disposition': 'attachment' });
	browserBytes(hNav, new URL('https://example.com/dir/doc.pdf'), true);
	assert.equal(
		hNav.get('content-disposition'),
		"attachment; filename*=UTF-8''doc.pdf",
	);

	const hSub = new Headers({ 'content-disposition': 'attachment' });
	browserBytes(hSub, new URL('https://example.com/dir/doc.pdf'), false);
	assert.equal(hSub.get('content-disposition'), 'attachment');
});
