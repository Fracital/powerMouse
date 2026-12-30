import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualSVGPreserveAspectRatio,
					VirtualSVGPointList,
					VirtualSVGTransform,
					VirtualSVGTransformList,
				} from './src/vdom/mdnWebGlSvg.ts';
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

test('VirtualSVGPreserveAspectRatio, VirtualSVGPointList, and VirtualSVGTransformList behave accurately', async () => {
	const {
		VirtualSVGPreserveAspectRatio,
		VirtualSVGPointList,
		VirtualSVGTransform,
		VirtualSVGTransformList,
	} = await loadModules();

	const par = new VirtualSVGPreserveAspectRatio();
	assert.equal(
		par.align,
		VirtualSVGPreserveAspectRatio.SVG_PRESERVEASPECTRATIO_XMIDYMID,
	);
	assert.equal(
		par.meetOrSlice,
		VirtualSVGPreserveAspectRatio.SVG_MEETORSLICE_MEET,
	);

	const pl = new VirtualSVGPointList();
	const p = { x: 3, y: 4 };
	pl.appendItem(p);
	assert.equal(pl.numberOfItems, 1);
	assert.equal(pl.getItem(0).x, 3);
	pl.clear();
	assert.equal(pl.numberOfItems, 0);

	const tl = new VirtualSVGTransformList();
	const t = new VirtualSVGTransform();
	t.setTranslate(10, 20);
	tl.appendItem(t);
	assert.equal(tl.numberOfItems, 1);
	assert.equal(tl.consolidate().matrix.e, 10);
	assert.equal(tl.consolidate().matrix.f, 20);
});
