import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualSVGNumber,
					VirtualSVGAnimatedNumber,
					VirtualSVGAnimatedString,
					VirtualSVGAngle,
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

test('VirtualSVG value wrappers and VirtualSVGAngle unit conversions work accurately', async () => {
	const {
		VirtualSVGNumber,
		VirtualSVGAnimatedNumber,
		VirtualSVGAnimatedString,
		VirtualSVGAngle,
	} = await loadModules();

	const num = new VirtualSVGNumber(5);
	assert.equal(num.value, 5);
	num.value = 12;
	assert.equal(num.value, 12);

	const animNum = new VirtualSVGAnimatedNumber(12);
	assert.equal(animNum.baseVal, 12);
	animNum.baseVal = 20;
	assert.equal(animNum.baseVal, 20);

	const animStr = new VirtualSVGAnimatedString('a');
	assert.equal(animStr.baseVal, 'a');
	animStr.baseVal = 'b';
	assert.equal(animStr.baseVal, 'b');

	const ang = new VirtualSVGAngle();
	ang.newValueSpecifiedUnits(VirtualSVGAngle.SVG_ANGLETYPE_DEG, 180);
	assert.equal(ang.value, 180);
	assert.equal(ang.unitType, VirtualSVGAngle.SVG_ANGLETYPE_DEG);
	assert.equal(ang.valueAsString, '180deg');
});
