import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					createSvgElementForTag,
					VirtualSVGAnimatedRect,
				} from './src/vdom/mdnWebGlSvg.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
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

test('createSvgElementForTag builds typed SVG elements and VirtualSVGAnimatedRect stores baseVal', async () => {
	const { VirtualDocument, createSvgElementForTag, VirtualSVGAnimatedRect } =
		await loadModules();
	const doc = new VirtualDocument();

	const circle = createSvgElementForTag(doc, 'circle');
	assert.equal(circle.localName, 'circle');
	circle.setAttribute('r', '10');
	assert.equal(circle.r.baseVal.value, 10);

	const rect = createSvgElementForTag(doc, 'rect');
	rect.setAttribute('width', '50');
	assert.equal(rect.width.baseVal.value, 50);

	const ar = new VirtualSVGAnimatedRect({ x: 1, y: 2, width: 30, height: 40 });
	assert.equal(ar.baseVal.width, 30);
	assert.equal(ar.baseVal.height, 40);
});
