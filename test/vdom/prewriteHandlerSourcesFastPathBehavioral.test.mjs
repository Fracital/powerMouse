import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/prewrite.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('handlerSources matches dedup, comments, raw text, case, and multi-handler rules', async () => {
	const { handlerSources } = await loadModule();

	assert.deepEqual(handlerSources('<div><p>no handlers</p></div>'), []);
	assert.deepEqual(
		handlerSources(
			'<!-- <a onclick="x()"> --><script>a="<b onclick=y()>"</script>',
		),
		[],
	);

	const html =
		'<div id="a" ONCLICK="go()" onclick="dup()" data-x="1" onmouseover="hover()" onkeydown="go()"></div>' +
		'<button onclick="a&amp;b">skip</button>' +
		'<button onclick="a\rb">skip</button>';
	const result = handlerSources(html);
	assert.equal(result.length, 2);

	assert.equal(result[0][0], 'go()');
	assert.equal(html.slice(result[0][1], result[0][2]), 'go()');
	assert.deepEqual(
		result[0][3].map(([name]) => name),
		['onclick', 'onkeydown'],
	);

	assert.equal(result[1][0], 'hover()');
	assert.equal(html.slice(result[1][1], result[1][2]), 'hover()');
	assert.deepEqual(
		result[1][3].map(([name]) => name),
		['onmouseover'],
	);
});
