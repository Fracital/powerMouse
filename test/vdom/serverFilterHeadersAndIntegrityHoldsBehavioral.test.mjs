import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { locationURL, browserBytes } from './src/server/filterHeaders.ts';
				export { integrityHolds } from './src/server/integrity.ts';
				export { BYTES_MARKER } from './src/transport/messages.ts';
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

function sriMark(alg, bytes) {
	const b64url = crypto
		.createHash(alg)
		.update(bytes)
		.digest('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');
	return `${alg.slice(3)}-${b64url}`;
}

test('locationURL and browserBytes handle ASCII, UTF-8, raw 0xFF, and filename* precedence', async () => {
	const { locationURL, browserBytes, BYTES_MARKER } = await loadModules();
	const base = new URL('https://example.com/dir/page');

	assert.equal(
		locationURL('/next?a=1', base)?.href,
		'https://example.com/next?a=1',
	);
	assert.equal(
		locationURL('/caf\xc3\xa9', base)?.href,
		'https://example.com/caf%C3%A9',
	);
	assert.equal(
		locationURL('/raw\xff', base)?.href,
		'https://example.com/raw%FF',
	);
	assert.equal(locationURL('http://[bad', base), null);

	// filename* drops non-ASCII raw filename.
	const h1 = new Headers({
		'content-disposition':
			'attachment; filename="\xff"; filename*=UTF-8\'\'keep.bin',
	});
	browserBytes(h1, new URL('https://example.com/fallback.bin'), false);
	assert.equal(
		h1.get('content-disposition'),
		"attachment; filename*=UTF-8''keep.bin",
	);
	assert.ok((h1.get('server-timing') ?? '').includes(BYTES_MARKER));

	// RFC 8187 escaping for non-ASCII UTF-8 and '()* characters.
	const rawName = String.fromCharCode(
		...new TextEncoder().encode("a'()*b\u00e9"),
	);
	const h2 = new Headers({
		'content-disposition': `attachment; filename="${rawName}"`,
	});
	browserBytes(h2, new URL('https://example.com/dl'), false);
	assert.equal(
		h2.get('content-disposition'),
		"attachment; filename*=UTF-8''a%27%28%29%2Ab%C3%A9",
	);
});

test('integrityHolds checks empty marks, strongest algorithm precedence, and multi-digest lists', async () => {
	const { integrityHolds } = await loadModules();
	const payload = new TextEncoder().encode('hello sri');
	const other = new TextEncoder().encode('tampered');

	assert.equal(await integrityHolds(payload, ''), true);
	assert.equal(await integrityHolds(payload, 'invalid.mark'), true);

	const good256 = sriMark('sha256', payload);
	const bad256 = sriMark('sha256', other);
	const good384 = sriMark('sha384', payload);
	const bad384 = sriMark('sha384', other);
	const good512 = sriMark('sha512', payload);
	const bad512 = sriMark('sha512', other);

	assert.equal(await integrityHolds(payload, good256), true);
	assert.equal(await integrityHolds(payload, bad256), false);
	assert.equal(await integrityHolds(payload, good384), true);
	assert.equal(await integrityHolds(payload, good512), true);

	// Strongest algorithm alone decides.
	assert.equal(await integrityHolds(payload, `${good256}.${bad384}`), false);
	assert.equal(await integrityHolds(payload, `${bad256}.${good384}`), true);

	// Multiple digests at the strongest rank allow any match.
	assert.equal(await integrityHolds(payload, `${bad512}.${good512}`), true);
	assert.equal(await integrityHolds(payload, `${bad512}.${bad512}`), false);
});
