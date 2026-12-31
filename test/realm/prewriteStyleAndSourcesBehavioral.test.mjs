import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPrewrite() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/prewrite.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('packStyle and unpackStyle handle threshold, identical, partial, and mostly changed styles', async () => {
	const { packStyle, unpackStyle } = await loadPrewrite();

	const small = '.a{color:red;}'.repeat(100);
	const smallOut = small.replace('red', 'blue');
	assert.equal(packStyle(small, smallOut), smallOut);
	assert.equal(unpackStyle(small, smallOut), smallOut);

	const bigSame = '.box{display:block;color:#111;margin:0;padding:4px;}'.repeat(
		400,
	);
	assert.ok(bigSame.length >= 16 * 1024);
	const packedSame = packStyle(bigSame, bigSame);
	assert.deepEqual(packedSame, [[0, bigSame.length]]);
	assert.equal(unpackStyle(bigSame, packedSame), bigSame);

	const rules = Array.from(
		{ length: 400 },
		(_, i) => `.r${i}{color:#123456;background:url(img/${i}.png);}`,
	);
	const bigSrc = rules.join('');
	const bigOut = rules
		.map((r, i) => (i % 20 === 0 ? r.replace('img/', 'proxy/img/') : r))
		.join('');
	const packedPartial = packStyle(bigSrc, bigOut);
	assert.ok(Array.isArray(packedPartial));
	assert.ok(packedPartial.length > 1);
	assert.equal(unpackStyle(bigSrc, packedPartial), bigOut);

	const bigMostlyChanged = rules
		.map((r, i) => `.changed${i}{font-size:${i}px;line-height:1.5;}`)
		.join('');
	assert.equal(packStyle(bigSrc, bigMostlyChanged), bigMostlyChanged);
	assert.equal(unpackStyle(bigSrc, bigMostlyChanged), bigMostlyChanged);
});

test('inlineSources filters script types, skips src/empty, deduplicates, and reports exact slices', async () => {
	const { inlineSources } = await loadPrewrite();

	const markup = [
		'<script>var a=1;</script>',
		'<script>var a=1;</script>',
		'<script type="module">var a=1;</script>',
		'<script type="text/javascript">var b=2;</script>',
		'<script language="javascript">var c=3;</script>',
		'<script type="application/json">{"x":1}</script>',
		'<script src="ext.js">var ignored=1;</script>',
		'<script>   </script>',
		'<style>.a{color:red}</style>',
		'<style>.a{color:red}</style>',
		'<style>  </style>',
		'<style>.b{margin:0}</style>',
	].join('\n');

	const { scripts, styles } = inlineSources(markup);
	assert.equal(scripts.length, 4);
	assert.deepEqual(
		scripts.map(([kind, source]) => [kind, source]),
		[
			['c', 'var a=1;'],
			['m', 'var a=1;'],
			['c', 'var b=2;'],
			['c', 'var c=3;'],
		],
	);
	for (const [, source, start, end] of scripts) {
		assert.equal(markup.slice(start, end), source);
	}

	assert.equal(styles.length, 2);
	assert.deepEqual(
		styles.map(([source]) => source),
		['.a{color:red}', '.b{margin:0}'],
	);
	for (const [source, start, end] of styles) {
		assert.equal(markup.slice(start, end), source);
	}
});

test('handlerSources ignores comments/raw text, deduplicates values, and skips entities/CR', async () => {
	const { handlerSources } = await loadPrewrite();

	const markup = [
		'<div ONCLICK="go(1)" onclick="dup(1)">',
		"<button onclick='go(1)' onmouseover=hover()>x</button>",
		'<!-- <div onclick="inComment()"></div> -->',
		'<script>const s = "<div onclick=\\"inScript()\\">";</script>',
		'<style>.x::after { content: " onclick=inStyle()"; }</style>',
		'<textarea onfocus="focusTa()"><div onclick="inTextarea()"></div></textarea>',
		'<title><div onclick="inTitle()"></div></title>',
		'<a onclick="a&amp;b">entity</a>',
		'<a onclick="a\rb">cr</a>',
	].join('\n');

	const found = handlerSources(markup);
	const bySource = new Map(found.map((entry) => [entry[0], entry]));

	assert.deepEqual(
		[...bySource.keys()].sort(),
		['focusTa()', 'go(1)', 'hover()'].sort(),
	);

	for (const [source, start, end, places] of found) {
		assert.equal(markup.slice(start, end), source);
		assert.ok(places.length >= 1);
	}

	assert.equal(bySource.get('go(1)')[3].length, 2);
	assert.deepEqual(
		bySource.get('go(1)')[3].map(([name]) => name),
		['onclick', 'onclick'],
	);
	assert.equal(bySource.get('hover()')[3][0][0], 'onmouseover');
	assert.equal(bySource.get('focusTa()')[3][0][0], 'onfocus');
});
