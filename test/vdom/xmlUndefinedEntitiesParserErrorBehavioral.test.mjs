import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDomCore() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/mdnDomCore.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('XML parser rejects undefined named HTML entities and invalid refs with parsererror', async () => {
	const { VirtualDOMParser } = await loadDomCore();
	const parser = new VirtualDOMParser();

	const valid = parser.parseFromString(
		'<root a="&amp;&lt;&gt;&apos;&quot;&#65;&#x42;">&amp;&lt;&gt;&apos;&quot;&#160;&#x20AC;</root>',
		'application/xml',
	);
	assert.equal(valid.querySelector('parsererror'), null);
	assert.equal(valid.documentElement.getAttribute('a'), '&<>\'"AB');
	assert.equal(valid.documentElement.textContent, '&<>\'"\u00a0\u20ac');

	const cdata = parser.parseFromString(
		'<root><![CDATA[&nbsp; & copy;]]></root>',
		'application/xml',
	);
	assert.equal(cdata.querySelector('parsererror'), null);
	assert.equal(cdata.documentElement.textContent, '&nbsp; & copy;');

	const badInputs = [
		'<root>&nbsp;</root>',
		'<root>&copy;</root>',
		'<root>&unknown;</root>',
		'<root a="&nbsp;"/>',
		'<root>a & b</root>',
		'<root a="1 & 2"/>',
		'<root>&#0;</root>',
		'<root>&#x;</root>',
		'<root>&;</root>',
	];
	for (const input of badInputs) {
		const doc = parser.parseFromString(input, 'application/xml');
		assert.ok(
			doc.querySelector('parsererror') !== null,
			`expected parsererror for: ${input}`,
		);
	}
});
