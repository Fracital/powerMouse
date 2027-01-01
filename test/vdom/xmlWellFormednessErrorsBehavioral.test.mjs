import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMdnDomCore() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnDomCore.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('parseXMLDocument emits parsererror for invalid comments and unescaped < in attributes', async () => {
	const { VirtualDOMParser } = await loadMdnDomCore();
	const parser = new VirtualDOMParser();

	const hasError = (xml) =>
		parser
			.parseFromString(xml, 'application/xml')
			.querySelector('parsererror') !== null;

	assert.equal(hasError('<root><!-- a -- b --></root>'), true);
	assert.equal(hasError('<root><!-- trailing ---></root>'), true);
	assert.equal(hasError('<root><!-- ok comment --></root>'), false);

	assert.equal(hasError('<root a="x<y"/>'), true);
	assert.equal(hasError('<root a="x&lt;y"/>'), false);
});
