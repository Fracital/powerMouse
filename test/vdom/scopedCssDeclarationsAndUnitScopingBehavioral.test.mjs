import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCSS() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/ScopedCSS.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('parseDeclarations handles !important case, data URIs, quoted semicolons, and custom properties', async () => {
	const { parseDeclarations } = await loadScopedCSS();

	const decls = parseDeclarations(
		'color: red !important; background: blue !IMPORTANT; ' +
			'background-image: url(data:image/svg+xml;utf8,<svg/>); ' +
			'content: "a;b"; --My-Token:  1px solid ;',
	);

	assert.equal(decls.length, 5);
	assert.deepEqual(decls[0], {
		property: 'color',
		value: 'red',
		important: true,
	});
	assert.deepEqual(decls[1], {
		property: 'background',
		value: 'blue',
		important: true,
	});
	assert.equal(decls[2].property, 'background-image');
	assert.equal(decls[2].value, 'url(data:image/svg+xml;utf8,<svg/>)');
	assert.equal(decls[2].important, false);
	assert.deepEqual(decls[3], {
		property: 'content',
		value: '"a;b"',
		important: false,
	});
	assert.equal(decls[4].property, '--My-Token');
	assert.equal(decls[4].value, '1px solid');
	assert.equal(decls[4].important, false);
});

test('scopeRemUnitsInValue rewrites rem values while leaving strings, urls, and identifiers untouched', async () => {
	const { scopeRemUnitsInValue } = await loadScopedCSS();

	const out = scopeRemUnitsInValue('1.5rem 2rem');
	assert.match(out, /--vdom-rem/);
	assert.match(out, /1\.5/);
	assert.match(out, /2/);

	const custom = scopeRemUnitsInValue('2rem', '10px');
	assert.match(custom, /10px/);

	assert.equal(scopeRemUnitsInValue('"2rem"'), '"2rem"');
	assert.equal(scopeRemUnitsInValue('url(foo-2rem.png)'), 'url(foo-2rem.png)');
	assert.equal(scopeRemUnitsInValue('theorem'), 'theorem');
	assert.equal(scopeRemUnitsInValue('16px solid black'), '16px solid black');
});

test('scopeViewportUnitsInValue rewrites viewport units while leaving strings, urls, and identifiers untouched', async () => {
	const { scopeViewportUnitsInValue } = await loadScopedCSS();

	const out = scopeViewportUnitsInValue('100vw 50vh');
	assert.notEqual(out, '100vw 50vh');
	assert.match(out, /100/);
	assert.match(out, /50/);

	assert.equal(scopeViewportUnitsInValue('"100vw"'), '"100vw"');
	assert.equal(
		scopeViewportUnitsInValue('url(hero-100vh.png)'),
		'url(hero-100vh.png)',
	);
	assert.equal(scopeViewportUnitsInValue('my100vwIdent'), 'my100vwIdent');
	assert.equal(scopeViewportUnitsInValue('12px auto'), '12px auto');
});
