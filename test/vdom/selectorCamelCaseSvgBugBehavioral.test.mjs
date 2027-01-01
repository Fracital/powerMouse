import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('SelectorEngine matchCompound matches camelCase SVG elements in both camelCase and lowercase queries', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument('https://example.test/');
	const root = doc.createElement('div');
	root.innerHTML =
		'<svg><defs><linearGradient id="g"></linearGradient><clipPath id="c"></clipPath><filter><feGaussianBlur id="b"></feGaussianBlur></filter></defs><foreignObject id="f"><div class="in-fo"></div></foreignObject></svg>';

	for (const [camel, lower, expectedId] of [
		['foreignObject', 'foreignobject', 'f'],
		['linearGradient', 'lineargradient', 'g'],
		['clipPath', 'clippath', 'c'],
		['feGaussianBlur', 'fegaussianblur', 'b'],
	]) {
		const hitCamel = root.querySelector(camel);
		const hitLower = root.querySelector(lower);
		assert.equal(hitCamel?.id, expectedId, `failed querySelector(${camel})`);
		assert.equal(hitLower?.id, expectedId, `failed querySelector(${lower})`);
		assert.equal(root.querySelectorAll(camel).length, 1);
		assert.equal(root.querySelectorAll(lower).length, 1);
	}

	// Descendant combinator through camelCase SVG element
	assert.equal(root.querySelector('foreignObject .in-fo')?.className, 'in-fo');
	assert.equal(root.querySelector('foreignobject .in-fo')?.className, 'in-fo');
});
