import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleMarkupPlaces() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/markupPlaces.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeClient(markupSoFar, href = 'https://app.test/page?a=1#frag') {
	return {
		markupSoFar,
		url: { url: new URL(href) },
	};
}

test('markupScriptSite strips query/hash, skips comments and non-scripts, and scans incrementally', async () => {
	const { markupScriptSite } = await bundleMarkupPlaces();
	const markup = [
		'<!-- <script>x()</script> -->',
		'<style>x()</style>',
		'<script>x()</script>',
		'  <SCRIPT type="text/javascript">x()</SCRIPT>',
	].join('\n');
	const client = makeClient(markup);

	assert.deepEqual(markupScriptSite(client, 'x()'), [
		'https://app.test/page',
		3,
		9,
	]);
	assert.deepEqual(markupScriptSite(client, 'x()'), [
		'https://app.test/page',
		4,
		34,
	]);
	assert.equal(markupScriptSite(client, 'x()'), undefined);
});

test('codePlace uses independent cursor, normalizes CR/CRLF, and treats lone CR as same line', async () => {
	const { markupScriptSite, codePlace } = await bundleMarkupPlaces();
	const markup = 'a\rb\n<script>1\r\n2\r3</script>';
	const client = makeClient(markup, 'https://app.test/doc#top');

	// First line feed is after "a\rb" -> script is on line 2 (1-based) / offset 1 (0-based)
	assert.deepEqual(codePlace(client, '1\n2\n3'), [1, 8]);
	// Independent cursor lets markupScriptSite find the same script
	assert.deepEqual(markupScriptSite(client, '1\n2\n3'), [
		'https://app.test/doc',
		2,
		9,
	]);
});

test('handlerPlace decodes character references, skips comments and rawtext, and handles quote forms', async () => {
	const { handlerPlace } = await bundleMarkupPlaces();
	const markup = [
		'<!-- <div onclick="a()"></div> -->',
		'<script>var s = "<div onclick=\\"a()\\">";</script>',
		'<div id="1" ONCLICK="a() &amp; &#x27;b&#x27; &nbsp;&#33;"></div>',
		"<button onclick='first()' onclick='second()'></button>",
		'<span onclick=bare()></span>',
	].join('\n');
	const client = makeClient(markup);

	// Line 3 (0-based line 2), end of <div ...>
	const line3Tag = '<div id="1" ONCLICK="a() &amp; &#x27;b&#x27; &nbsp;&#33;">';
	assert.deepEqual(handlerPlace(client, 'onclick', "a() & 'b' \u00a0!"), [
		2,
		line3Tag.length,
	]);

	// Duplicate onclick on <button>: only first attribute of that name matches
	assert.equal(handlerPlace(client, 'onclick', 'second()'), undefined);

	// Reset client to verify bare unquoted attribute and first-attribute match
	const client2 = makeClient(markup);
	assert.deepEqual(handlerPlace(client2, 'onclick', 'first()'), [
		3,
		"<button onclick='first()' onclick='second()'>".length,
	]);
	assert.deepEqual(handlerPlace(client2, 'onclick', 'bare()'), [
		4,
		'<span onclick=bare()>'.length,
	]);
});
