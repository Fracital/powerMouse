import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}rewrite-css-html-edge-entry.mjs`;
const bundle = `${outDir}rewrite-css-html-edge.mjs`;

writeFileSync(
	entry,
	`export { modifyCSS, rewriteCSSValueURLs, restoreCSSValueURLs } from ${JSON.stringify(`${root}src/rewriteCSS.ts`)};
export { isXMLDocumentMime } from ${JSON.stringify(`${root}src/rewriteHTML.ts`)};
export { modifyRefresh, parseRefresh } from ${JSON.stringify(`${root}src/refresh.ts`)};
export { default as StompURL } from ${JSON.stringify(`${root}src/StompURL.ts`)};
export { parseConfig } from ${JSON.stringify(`${root}src/config.ts`)};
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
	modifyCSS,
	rewriteCSSValueURLs,
	isXMLDocumentMime,
	modifyRefresh,
	parseRefresh,
	StompURL,
	parseConfig,
} = await import(pathToFileURL(bundle).href);

const rawConfig = {
	directory: '/stomp/',
	codec: 'generic',
};
const config = parseConfig(rawConfig, 'k');
const page = new StompURL(
	'https://example.test/dir/page.html',
	config.codec,
	'/stomp/',
);

test('rewriteCSSValueURLs handles quoted commas, escaped parens, special schemes, and empty values', () => {
	assert.equal(rewriteCSSValueURLs('', page), '');
	assert.equal(rewriteCSSValueURLs('1px solid red', page), '1px solid red');

	const multi = rewriteCSSValueURLs(
		'url("a,b.png"), url(\'c\\)d.png\'), url(#grad)',
		page,
	);
	assert.match(multi, /\/stomp\/binary\//);
	assert.match(multi, /url\(#grad\)/);

	const dataUrl = rewriteCSSValueURLs('url(data:image/png;base64,AA==)', page);
	assert.equal(dataUrl, 'url(data:image/png;base64,AA==)');

	const blobUrl = rewriteCSSValueURLs(
		'url(blob:https://example.test/1234)',
		page,
	);
	assert.equal(
		blobUrl,
		'url("blob:https://example.test/1234#url(blob:https://example.test/1234)")',
	);

	const jsUrl = rewriteCSSValueURLs('url("javascript:alert(1)")', page);
	assert.match(jsUrl, /^url\("javascript:alert\(1\)#url\(/);
});

test('modifyCSS handles lazy declarationList fast-path, nested @media/@layer, and malformed comments', () => {
	const plain = 'color: red; display: block;';
	assert.equal(modifyCSS(plain, page, 'declarationList'), plain);

	const nested =
		'@layer base { @media (min-width: 600px) { .bg { background: url("/img/bg.png"); } } }';
	const rewritten = modifyCSS(nested, page, 'stylesheet');
	assert.match(rewritten, /@layer base/);
	assert.match(rewritten, /@media \(min-width: 600px\)/);
	assert.match(rewritten, /\/stomp\/binary\//);

	const unclosed = '.a { color: red; /* unclosed comment';
	assert.doesNotThrow(() => modifyCSS(unclosed, page, 'stylesheet'));
});

test('isXMLDocumentMime matches exact XML types and valid +xml suffixes', () => {
	assert.equal(isXMLDocumentMime('image/svg+xml'), true);
	assert.equal(isXMLDocumentMime('application/xhtml+xml'), true);
	assert.equal(isXMLDocumentMime('text/xml'), true);
	assert.equal(isXMLDocumentMime('application/xml'), true);
	assert.equal(isXMLDocumentMime('application/rss+xml'), true);
	assert.equal(isXMLDocumentMime('application/atom+xml'), true);

	assert.equal(isXMLDocumentMime('text/html'), false);
	assert.equal(isXMLDocumentMime('text/plain'), false);
	assert.equal(isXMLDocumentMime(''), false);
	assert.equal(isXMLDocumentMime('application/+xml'), false);
});

test('parseRefresh and modifyRefresh handle valid, quoted, malformed, and javascript URLs', () => {
	const parsed = parseRefresh('0; url=https://other.test/next');
	assert.equal(parsed.time, '0');
	assert.equal(parsed.url, 'https://other.test/next');

	const quoted = parseRefresh("5;url='relative/page?a=1&b=2'");
	assert.equal(quoted.time, '5');
	assert.equal(quoted.url, 'relative/page?a=1&b=2');

	assert.deepEqual(parseRefresh(''), { time: '', url: null });
	assert.deepEqual(parseRefresh('abc'), { time: 'abc', url: null });
	assert.deepEqual(parseRefresh('0;'), { time: '0', url: null });

	const rewritten = modifyRefresh(
		'2; url=https://other.test/next',
		page,
		config,
	);
	assert.match(rewritten, /^2; ?url=/i);
	assert.match(rewritten, /\/stomp\/html\//);

	assert.doesNotThrow(() =>
		modifyRefresh('3; url=javascript:alert(1)', page, config),
	);
});
