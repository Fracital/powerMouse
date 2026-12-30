import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSvg() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualSVGTransform, VirtualSVGSVGElement } from './src/vdom/mdnWebGlSvg.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualSVGTransform and VirtualSVGSVGElement ignore non-finite transform/viewBox math', async () => {
	const { VirtualDocument, VirtualSVGTransform, VirtualSVGSVGElement } =
		await loadSvg();

	const t = new VirtualSVGTransform();
	t.setRotate(45, 0, 0);
	for (const bad of [NaN, Infinity, -Infinity]) {
		t.setRotate(bad, 0, 0);
		assert.equal(t.angle, 45);
		t.setRotate(30, bad, 0);
		assert.equal(t.angle, 45);
		t.setSkewX(bad);
		assert.equal(t.angle, 45);
		t.setSkewY(bad);
		assert.equal(t.angle, 45);
	}

	const doc = new VirtualDocument();
	const svg = new VirtualSVGSVGElement(doc);
	svg.setAttribute('width', '300');
	svg.setAttribute('height', '150');
	svg.setAttribute('viewBox', '0 0 1e-308 1e-308');
	const m = svg._getViewBoxTransformMatrix();
	assert.equal(m.a, 1);
	assert.equal(m.d, 1);
	assert.equal(m.e, 0);
	assert.equal(m.f, 0);
});
