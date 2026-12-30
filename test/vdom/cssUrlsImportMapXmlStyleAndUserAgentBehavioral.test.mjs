import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function load(entry) {
	const out = await esbuild.build({
		entryPoints: [path.join(root, entry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('cssURL serializes CSS url() tokens, escapes, and detects local URLs', async () => {
	const { cssURLValue, isLocalURL, serializeCSSURL } =
		await load('src/cssURL.ts');

	assert.equal(isLocalURL('#grad'), true);
	assert.equal(isLocalURL('https://a.test/#grad'), false);
	assert.equal(
		cssURLValue('https://a.test/a"b\\c\n'),
		'url("https://a.test/a\\"b\\\\c\\a ")',
	);
	assert.equal(serializeCSSURL("url('a.png')"), 'url("a.png")');
	assert.equal(serializeCSSURL('url(a\\20 b.png)'), 'url("a b.png")');
	assert.equal(serializeCSSURL('url(a\\0000 b.png)'), 'url("a\uFFFDb.png")');
	assert.equal(serializeCSSURL('none'), 'none');
});

test('cssURLs preserves tokens, rewrites raw CSS url() values idempotently, and restores them', async () => {
	const [
		{ preserveValue, originalOf, rewriteCSSValueURLs, restoreCSSValueURLs },
		{ default: StompURL },
		Codecs,
	] = await Promise.all([
		load('src/cssURLs.ts'),
		load('src/StompURL.ts'),
		load('src/Codecs.ts'),
	]);

	const base = new StompURL(
		'https://a.test/dir/page.html',
		new Codecs.Base64Codec(''),
		'/stomp/tab1/',
	);

	assert.equal(
		preserveValue('data:image/png;base64,abc', 'url(x)'),
		'data:image/png;base64,abc',
	);
	assert.equal(preserveValue('/r#old', 'url(x)'), '/r#old');
	assert.equal(preserveValue('/r#url(a)', 'url(b)'), '/r#url(b)');

	const rewritten = rewriteCSSValueURLs(
		'url(img.png), url(#mask), url(data:image/gif;base64,R0lGODlh), u\\72l("two.png")',
		base,
	);
	assert.ok(rewritten.includes('/stomp/tab1/binary/'));
	assert.ok(rewritten.includes('url(#mask)'));
	assert.ok(rewritten.includes('url(data:image/gif;base64,R0lGODlh)'));

	const twice = rewriteCSSValueURLs(rewritten, base);
	assert.equal(twice, rewritten);

	const restored = restoreCSSValueURLs(rewritten);
	assert.equal(
		restored,
		'url("img.png"), url(#mask), url(data:image/gif;base64,R0lGODlh), url("two.png")',
	);

	const parsed = originalOf('/stomp/tab1/binary/abc#url(%22foo.png%22)');
	assert.deepEqual(parsed, { url: 'foo.png', token: 'url("foo.png")' });
});

test('importMap routes exact and prefix entries, leaves scopes keys and integrity alone, and is idempotent', async () => {
	const [
		{ rewriteImportMap, routeModulePrefix },
		{ default: StompURL },
		Codecs,
	] = await Promise.all([
		load('src/importMap.ts'),
		load('src/StompURL.ts'),
		load('src/Codecs.ts'),
	]);

	const config = {
		directory: '/stomp/tab1/',
		scope: '/stomp/',
		codec: new Codecs.Base64Codec(''),
	};
	const base = new StompURL(
		'https://app.test/',
		config.codec,
		config.directory,
	);

	assert.ok(
		routeModulePrefix(new URL('https://esm.sh/react-dom/'), base).startsWith(
			'/stomp/tab1/modmap/',
		),
	);
	assert.equal(rewriteImportMap('{bad json', base, config), '{bad json');

	const raw = JSON.stringify({
		imports: {
			react: 'https://esm.sh/react',
			'react-dom/': 'https://esm.sh/react-dom/',
			mismatch: 'https://esm.sh/dir/',
		},
		scopes: {
			'https://app.test/sub/': {
				pkg: '/local/pkg.js',
			},
		},
		integrity: {
			'https://esm.sh/react': 'sha256-abc',
		},
	});
	const once = rewriteImportMap(raw, base, config);
	const out = JSON.parse(once);
	assert.ok(out.imports.react.startsWith('/stomp/tab1/js:'));
	assert.ok(out.imports['react-dom/'].startsWith('/stomp/tab1/modmap/'));
	assert.equal(out.imports.mismatch, 'https://esm.sh/dir/');
	assert.ok(
		out.scopes['https://app.test/sub/'].pkg.startsWith('/stomp/tab1/js:'),
	);
	assert.equal(out.integrity['https://esm.sh/react'], 'sha256-abc');
	assert.equal(rewriteImportMap(once, base, config), once);
});

test('xmlStylesheet parses pseudo-attributes, decodes entities, classifies kinds, and maps href', async () => {
	const { pseudoAttributes, stylesheetKind, mapStylesheetHref } = await load(
		'src/xmlStylesheet.ts',
	);

	assert.equal(pseudoAttributes('href="a"type="b"'), null);
	assert.equal(pseudoAttributes('href="a" href="b"'), null);
	const attrs = pseudoAttributes('href="a&amp;b&#x20;c" type="text/xsl"');
	assert.ok(attrs);
	assert.equal(attrs.get('href').value, 'a&b c');
	assert.equal(stylesheetKind('href="s.css"'), 'css');
	assert.equal(stylesheetKind('href="s.xsl" type="text/xsl"'), 'xsl');
	assert.equal(stylesheetKind('href="s.css" alternate="yes"'), null);
	assert.equal(
		stylesheetKind('href="s.css" alternate="yes" title="Alt"'),
		'css',
	);
	assert.equal(
		stylesheetKind('href="s.bin" type="application/octet-stream"'),
		null,
	);

	assert.equal(
		mapStylesheetHref('type="text/css" href="a.css"', (h) => `${h}?x="1"&y=2`),
		'type="text/css" href="a.css?x=&quot;1&quot;&amp;y=2"',
	);
});

test('userAgent normalizes HeadlessChrome and builds desktop/mobile identities', async () => {
	const { normalizeHeadlessUA, normalizeHeadlessBrand, userAgentIdentity } =
		await load('src/userAgent.ts');

	assert.equal(
		normalizeHeadlessUA('Mozilla/5.0 HeadlessChrome/158.0.0.0 Safari/537.36'),
		'Mozilla/5.0 Chrome/158.0.0.0 Safari/537.36',
	);
	assert.equal(normalizeHeadlessBrand('HeadlessChrome'), 'Google Chrome');
	assert.throws(() => userAgentIdentity('Firefox/150.0'), TypeError);

	const desktop = userAgentIdentity(
		'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/158.0.1.2 Safari/537.36',
	);
	assert.equal(desktop.major, '158');
	assert.equal(desktop.fullVersion, '158.0.1.2');
	assert.equal(desktop.mobile, false);
	assert.equal(desktop.uaPlatform, 'Linux');
	assert.equal(desktop.architecture, 'x86');
	assert.equal(desktop.bitness, '64');
	assert.deepEqual(desktop.formFactors, ['Desktop']);

	const mobile = userAgentIdentity(
		'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile Safari/537.36',
	);
	assert.equal(mobile.mobile, true);
	assert.equal(mobile.uaPlatform, 'Android');
	assert.equal(mobile.platform, 'Linux armv8l');
	assert.deepEqual(mobile.formFactors, ['Mobile']);
});
