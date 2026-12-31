import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					GL_CONSTANTS,
					GL2_CONSTANTS,
					VirtualWebGLTexture,
					VirtualWebGLActiveInfo,
					VirtualWebGLShaderPrecisionFormat,
					VirtualWebGLUniformLocation,
					VirtualSVGSVGElement,
					VirtualSVGPathElement,
					VirtualSVGCircleElement,
					VirtualSVGRectElement,
					VirtualSVGLineElement,
					VirtualSVGPolygonElement,
					VirtualSVGGElement,
					VirtualSVGDefsElement,
					VirtualSVGUseElement,
					VirtualSVGTextElement,
					createSvgElementForTag,
				} from './src/vdom/mdnWebGlSvg.ts';
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('createSvgElementForTag maps known SVG tags case-insensitively and falls back for unknown tags', async () => {
	const mod = await loadModule();
	const doc = new mod.VirtualDocument();
	const cases = [
		['SVG', mod.VirtualSVGSVGElement],
		['Path', mod.VirtualSVGPathElement],
		['circle', mod.VirtualSVGCircleElement],
		['RECT', mod.VirtualSVGRectElement],
		['line', mod.VirtualSVGLineElement],
		['polygon', mod.VirtualSVGPolygonElement],
		['g', mod.VirtualSVGGElement],
		['defs', mod.VirtualSVGDefsElement],
		['use', mod.VirtualSVGUseElement],
		['text', mod.VirtualSVGTextElement],
	];
	let id = 10;
	for (const [tag, Ctor] of cases) {
		const el = mod.createSvgElementForTag(doc, tag, id++);
		assert.ok(
			el instanceof Ctor,
			`expected ${tag} to instantiate ${Ctor.name}`,
		);
		assert.equal(el.tagName.toLowerCase(), tag.toLowerCase());
	}
	const fallback = mod.createSvgElementForTag(doc, 'feGaussianBlur', id);
	assert.equal(fallback.tagName.toLowerCase(), 'fegaussianblur');
});

test('WebGL constants and descriptor objects initialize expected defaults', async () => {
	const {
		GL_CONSTANTS,
		GL2_CONSTANTS,
		VirtualWebGLTexture,
		VirtualWebGLActiveInfo,
		VirtualWebGLShaderPrecisionFormat,
		VirtualWebGLUniformLocation,
	} = await loadModule();

	assert.equal(GL_CONSTANTS.STATIC_DRAW, 0x88e4);
	assert.equal(GL2_CONSTANTS.TEXTURE_WRAP_R, 0x8072);

	const tex = new VirtualWebGLTexture({}, 7);
	assert.equal(tex._id, 7);
	assert.equal(
		tex._params.get(GL_CONSTANTS.TEXTURE_MIN_FILTER),
		GL_CONSTANTS.NEAREST_MIPMAP_LINEAR,
	);
	assert.equal(tex._params.get(GL2_CONSTANTS.TEXTURE_MAX_LEVEL), 1000);

	const info = new VirtualWebGLActiveInfo('uColor', 1, GL_CONSTANTS.FLOAT_VEC4);
	assert.equal(info.name, 'uColor');
	assert.equal(info.size, 1);

	const prec = new VirtualWebGLShaderPrecisionFormat(127, 127, 23);
	assert.equal(prec.precision, 23);

	const loc = new VirtualWebGLUniformLocation({}, 'uTime', 2, 0x1406, 1);
	assert.equal(loc._index, 2);
	assert.equal(loc._name, 'uTime');
});
