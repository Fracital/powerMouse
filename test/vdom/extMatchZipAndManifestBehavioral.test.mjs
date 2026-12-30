import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}ext-match-zip-manifest-entry.mjs`;
const bundle = `${outDir}ext-match-zip-manifest.mjs`;

writeFileSync(
	entry,
	`export { patternToRegExp, matchesPattern, matchesAny, matchesGlobs, scriptMatches, hostPermitted } from ${JSON.stringify(`${root}src/extensions/match.ts`)};
export { readZip } from ${JSON.stringify(`${root}src/extensions/zip.ts`)};
export { parseLooseJson, parseManifest, normalizeMessages, localeChain, specialMessages, getMessage, localize, pickIcon } from ${JSON.stringify(`${root}src/extensions/manifest.ts`)};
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
	patternToRegExp,
	matchesPattern,
	matchesAny,
	matchesGlobs,
	scriptMatches,
	hostPermitted,
	readZip,
	parseLooseJson,
	parseManifest,
	normalizeMessages,
	localeChain,
	specialMessages,
	getMessage,
	localize,
	pickIcon,
} = await import(pathToFileURL(bundle).href);

function buildZip(files) {
	const enc = new TextEncoder();
	const locals = [];
	const centrals = [];
	let offset = 0;

	for (const file of files) {
		const nameBytes = enc.encode(file.name);
		const raw = file.data;
		const local = new Uint8Array(30 + nameBytes.length + raw.length);
		const lv = new DataView(local.buffer);
		lv.setUint32(0, 0x04034b50, true);
		lv.setUint16(8, file.flags ?? 0, true);
		lv.setUint16(10, file.method ?? 0, true);
		lv.setUint32(18, raw.length, true);
		lv.setUint32(22, file.size ?? raw.length, true);
		lv.setUint16(26, nameBytes.length, true);
		local.set(nameBytes, 30);
		local.set(raw, 30 + nameBytes.length);
		locals.push(local);

		const central = new Uint8Array(46 + nameBytes.length);
		const cv = new DataView(central.buffer);
		cv.setUint32(0, 0x02014b50, true);
		cv.setUint16(8, file.flags ?? 0, true);
		cv.setUint16(10, file.method ?? 0, true);
		cv.setUint32(20, raw.length, true);
		cv.setUint32(24, file.size ?? raw.length, true);
		cv.setUint16(28, nameBytes.length, true);
		cv.setUint32(42, offset, true);
		central.set(nameBytes, 46);
		centrals.push(central);
		offset += local.length;
	}

	const centralSize = centrals.reduce((sum, c) => sum + c.length, 0);
	const eocd = new Uint8Array(22);
	const ev = new DataView(eocd.buffer);
	ev.setUint32(0, 0x06054b50, true);
	ev.setUint16(10, files.length, true);
	ev.setUint32(12, centralSize, true);
	ev.setUint32(16, offset, true);

	const out = new Uint8Array(offset + centralSize + eocd.length);
	let at = 0;
	for (const part of [...locals, ...centrals, eocd]) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

test('extensions/match matches patterns, globs, scripts, and host permissions', () => {
	assert.equal(patternToRegExp('invalid'), null);
	assert.equal(patternToRegExp('http:///foo'), null);
	assert.equal(patternToRegExp('https://a.*.example/*'), null);
	assert.ok(patternToRegExp('file:///tmp/*'));
	assert.equal(
		matchesPattern(
			'https://*.example.com/a/*',
			'https://sub.example.com:8443/a/b?c=1#frag',
		),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/*', 'https://example.com/test'),
		true,
	);
	assert.equal(matchesAny(['<all_urls>'], 'http://example.org/'), true);
	assert.equal(matchesAny(['<all_urls>'], 'not-a-url'), false);
	assert.equal(
		matchesGlobs(
			['*://example.com/?*'],
			['*secret*'],
			'https://example.com/a1',
		),
		true,
	);
	assert.equal(
		matchesGlobs(
			['*://example.com/?*'],
			['*secret*'],
			'https://example.com/secret',
		),
		false,
	);
	assert.equal(
		scriptMatches(
			{
				matches: ['*://example.com/*'],
				exclude_matches: ['*://example.com/admin/*'],
				include_globs: ['*ok*'],
			},
			'https://example.com/page?ok=1',
		),
		true,
	);
	assert.equal(
		scriptMatches(
			{
				matches: ['*://example.com/*'],
				exclude_matches: ['*://example.com/admin/*'],
			},
			'https://example.com/admin/settings',
		),
		false,
	);
	assert.equal(
		hostPermitted(
			['storage', 'https://api.example.com/*'],
			'https://api.example.com/v1',
		),
		true,
	);
	assert.equal(
		hostPermitted(
			['storage', 'https://api.example.com/*'],
			'https://other.example.com/v1',
		),
		false,
	);
});

test('extensions/zip reads stored and deflated entries and rejects bad archives', async () => {
	assert.throws(() => readZip(new Uint8Array(10)), /not a zip/);

	const rawText = new TextEncoder().encode('hello stomp zip');
	const deflateStream = new Blob([rawText])
		.stream()
		.pipeThrough(new CompressionStream('deflate-raw'));
	const deflated = new Uint8Array(
		await new Response(deflateStream).arrayBuffer(),
	);

	const archive = buildZip([
		{ name: 'dir/', data: new Uint8Array(0), method: 0 },
		{ name: 'plain.txt', data: rawText, method: 0 },
		{ name: 'packed.txt', data: deflated, method: 8, size: rawText.length },
	]);
	const entries = readZip(archive);
	assert.equal(entries.length, 2);
	assert.equal(entries[0].name, 'plain.txt');
	assert.equal(entries[1].name, 'packed.txt');
	assert.equal(
		new TextDecoder().decode(await entries[0].read()),
		'hello stomp zip',
	);
	assert.equal(
		new TextDecoder().decode(await entries[1].read()),
		'hello stomp zip',
	);

	assert.throws(
		() => readZip(buildZip([{ name: 'enc.txt', data: rawText, flags: 1 }])),
		/encrypted/,
	);
	assert.throws(
		() => readZip(buildZip([{ name: 'bad.txt', data: rawText, method: 99 }])),
		/unsupported compression 99/,
	);
});

test('extensions/manifest parses loose JSON, manifests, messages, localization, and icons', () => {
	const loose =
		'\ufeff// header\n{ "name": "Demo", /* c */ "manifest_version": 3, "url": "https://a//b", }';
	assert.deepEqual(parseLooseJson(loose), {
		name: 'Demo',
		manifest_version: 3,
		url: 'https://a//b',
	});
	assert.equal(parseManifest(loose).name, 'Demo');
	assert.throws(() => parseManifest('{}'), /no "name"/);
	assert.throws(
		() => parseManifest('{"name":"X","manifest_version":9}'),
		/manifest_version 9/,
	);

	assert.deepEqual(localeChain('en', 'en-US'), ['en_US', 'en']);
	const catalogs = [
		normalizeMessages({
			Greet: {
				message: 'Hi $USER$ ($$1) $2',
				placeholders: { user: { content: '$1' } },
			},
		}),
	];
	const special = specialMessages('abc', 'en_US');
	assert.equal(
		getMessage(catalogs, 'greet', ['Ada', 'ok'], special),
		'Hi Ada ($1) ok',
	);
	assert.equal(
		getMessage(catalogs, '@@extension_id', undefined, special),
		'abc',
	);
	assert.equal(
		localize('__MSG_greet__ __MSG_missing__', catalogs, special),
		'Hi  ($1)  __MSG_missing__',
	);

	assert.equal(pickIcon(undefined), null);
	assert.equal(pickIcon('icon.png'), 'icon.png');
	assert.equal(
		pickIcon({ 16: 'a.png', 48: 'b.png', 128: 'c.png' }, 32),
		'b.png',
	);
	assert.equal(pickIcon({ 16: 'a.png', 24: 'b.png' }, 64), 'b.png');
});
