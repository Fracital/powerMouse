import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSelectorEngine() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/SelectorEngine.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('SelectorEngine rejects empty unquoted attribute values with SyntaxError', async () => {
	const { parseSelectorList } = await loadSelectorEngine();

	assert.throws(() => parseSelectorList('[a=]'), SyntaxError);
	assert.throws(() => parseSelectorList('[a~=]'), SyntaxError);
	assert.throws(() => parseSelectorList('[a= ]'), SyntaxError);

	// [a= i] is valid: value is the ident "i" with default case sensitivity.
	const identI = parseSelectorList('[a= i]');
	assert.equal(identI[0].compounds[0].attrs[0].value, 'i');
	assert.equal(identI[0].compounds[0].attrs[0].caseInsensitive, false);

	// Quoted empty attribute values remain valid.
	const doubleQuoted = parseSelectorList('[a=""]');
	assert.equal(doubleQuoted[0].compounds[0].attrs[0].value, '');
	const singleQuoted = parseSelectorList("[a='']");
	assert.equal(singleQuoted[0].compounds[0].attrs[0].value, '');
});
