import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}server-cors-charset-entry.mjs`;
const bundle = `${outDir}server-cors-charset.mjs`;

writeFileSync(
	entry,
	`export { unsafeHeaderNames, needsPreflight, corsCheck, exposedHeaders, safelistedHeaders, timingAllowed, preflightAllows, preflightCached, corpBlocks } from ${JSON.stringify(`${root}src/server/cors.ts`)};
export { decodeText, sniffCharset, documentEncoding, xmlEncoding, documentContentType, encodeShell, scriptEncoding, stylesheetEncoding } from ${JSON.stringify(`${root}src/server/charset.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	unsafeHeaderNames,
	needsPreflight,
	corsCheck,
	exposedHeaders,
	safelistedHeaders,
	timingAllowed,
	preflightAllows,
	preflightCached,
	corpBlocks,
	decodeText,
	sniffCharset,
	documentEncoding,
	xmlEncoding,
	documentContentType,
	encodeShell,
	scriptEncoding,
	stylesheetEncoding,
} = await import(pathToFileURL(bundle).href);

test('cors checks safelisted headers, preflight cache, exposed headers, timing, and CORP', () => {
	const ignore = (n) => n === 'cookie';
	assert.deepEqual(
		unsafeHeaderNames(
			new Headers({ accept: 'text/plain', 'x-custom': '1', cookie: 'a=1' }),
			ignore,
		),
		['x-custom'],
	);
	assert.equal(needsPreflight('GET', []), false);
	assert.equal(needsPreflight('PUT', []), true);
	assert.equal(needsPreflight('GET', ['x-custom']), true);

	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			'https://a.example',
			false,
		),
		true,
	);
	assert.equal(
		corsCheck(
			new Headers({ 'access-control-allow-origin': '*' }),
			'https://a.example',
			true,
		),
		false,
	);
	assert.equal(
		corsCheck(
			new Headers({
				'access-control-allow-origin': 'https://a.example',
				'access-control-allow-credentials': 'true',
			}),
			'https://a.example',
			true,
		),
		true,
	);

	const exposed = exposedHeaders(
		new Headers({
			'content-type': 'application/json',
			'x-show': 'yes',
			'x-hide': 'no',
			'set-cookie': 's=1',
			'access-control-expose-headers': 'X-Show, Set-Cookie',
		}),
		false,
	);
	assert.equal(exposed.get('x-show'), 'yes');
	assert.equal(exposed.get('x-hide'), null);
	assert.equal(exposed.get('set-cookie'), null);

	assert.deepEqual(
		safelistedHeaders(
			new Headers({ 'content-type': 'text/plain', 'x-extra': '1' }),
		),
		[['content-type', 'text/plain']],
	);

	assert.equal(
		timingAllowed(
			new Headers({
				'timing-allow-origin': 'https://b.example, https://a.example',
			}),
			'https://a.example',
		),
		true,
	);
	assert.equal(
		timingAllowed(
			new Headers({ 'timing-allow-origin': 'https://b.example' }),
			'https://a.example',
		),
		false,
	);

	const preRes = {
		status: 204,
		headers: new Headers({
			'access-control-allow-origin': 'https://a.example',
			'access-control-allow-methods': 'DELETE',
			'access-control-allow-headers': 'X-Custom',
			'access-control-max-age': '60',
		}),
	};
	assert.equal(
		preflightAllows(
			preRes,
			'https://a.example',
			'https://api.example/item',
			false,
			'DELETE',
			['x-custom'],
		),
		true,
	);
	assert.equal(
		preflightCached(
			'https://a.example',
			'https://api.example/item',
			false,
			'DELETE',
			['x-custom'],
		),
		true,
	);

	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-origin' }),
			'https://a.example',
			new URL('https://b.example/'),
			false,
		),
		true,
	);
	assert.equal(
		corpBlocks(
			new Headers({ 'cross-origin-resource-policy': 'same-site' }),
			'http://sub.example',
			new URL('https://api.example/'),
			true,
		),
		true,
	);
});

test('charset sniffs HTML/XML/script/CSS encodings and encodes shells cleanly', () => {
	const enc = new TextEncoder();
	assert.equal(
		documentEncoding(new Uint8Array([0xff, 0xfe, 0x61, 0x00]), null),
		'utf-16le',
	);
	assert.equal(
		sniffCharset(enc.encode('<meta charset="shift_jis">'), null),
		'shift_jis',
	);
	assert.equal(
		documentEncoding(enc.encode('<meta charset="utf-16le">'), null),
		'utf-8',
	);
	assert.equal(
		documentEncoding(enc.encode('<meta charset="x-user-defined">'), null),
		'windows-1252',
	);
	assert.equal(
		xmlEncoding(
			enc.encode('<?xml version="1.0" encoding="iso-8859-1"?>'),
			null,
		),
		'windows-1252',
	);
	assert.equal(
		documentContentType('text/html; charset=latin1', 'utf-8'),
		'text/html; charset=utf-8',
	);

	const escaped = new TextDecoder().decode(
		encodeShell('a\u00e9b', 'windows-1252'),
	);
	assert.equal(escaped, 'a\\u00e9b');
	const utf16 = encodeShell('hi', 'utf-16be');
	assert.deepEqual([...utf16], [0, 0x68, 0, 0x69]);

	assert.equal(
		scriptEncoding(new Uint8Array([0xfe, 0xff]), null, true),
		'utf-8',
	);
	assert.equal(
		scriptEncoding(enc.encode('var x=1;'), null, false, 'shift_jis'),
		'shift_jis',
	);
	assert.equal(
		stylesheetEncoding(enc.encode('@charset "shift_jis";body{}'), null),
		'shift_jis',
	);
	assert.equal(
		stylesheetEncoding(enc.encode('@charset "utf-16";body{}'), null),
		'utf-8',
	);
	assert.equal(decodeText(enc.encode('ok'), 'not-a-real-encoding'), 'ok');
});
