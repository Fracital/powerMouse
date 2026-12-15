import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bundlePath = `${outDir}mdn-webgl-svg-bundle.mjs`;

await esbuild.build({
	stdin: {
		contents: `
			export * from './src/vdom/VirtualDOM.ts';
			export * from './src/vdom/mdnWebGlSvg.ts';
		`,
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundlePath,
	logLevel: 'silent',
});

const mod = await import(pathToFileURL(bundlePath).href);

const {
	VirtualDocument,
	VirtualWebGLObject,
	VirtualWebGLBuffer,
	VirtualWebGLFramebuffer,
	VirtualWebGLProgram,
	VirtualWebGLRenderbuffer,
	VirtualWebGLShader,
	VirtualWebGLTexture,
	VirtualWebGLUniformLocation,
	VirtualWebGLVertexArrayObject,
	VirtualWebGLActiveInfo,
	VirtualWebGLShaderPrecisionFormat,
	VirtualWebGLRenderingContext,
	VirtualWebGL2RenderingContext,
	VirtualSVGLength,
	VirtualSVGAnimatedLength,
	VirtualSVGTransform,
	VirtualSVGGraphicsElement,
	VirtualSVGGeometryElement,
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
} = mod;

function approxEqual(actual, expected, eps = 1e-3) {
	assert.ok(
		Math.abs(actual - expected) <= eps,
		`expected ${actual} to be within ${eps} of ${expected}`,
	);
}

const BASIC_VS = `
	attribute vec2 aPosition;
	attribute vec2 aTexCoord;
	uniform mat4 uModelView;
	uniform float uScale;
	void main() {
		gl_Position = uModelView * vec4(aPosition * uScale, 0.0, 1.0);
	}
`;

const BASIC_FS = `
	precision mediump float;
	uniform vec4 uColor;
	uniform sampler2D uSampler;
	void main() {
		gl_FragColor = uColor;
	}
`;

const GL2_VS = `#version 300 es
	layout(location = 0) in vec2 aPos;
	layout(location = 2) in vec4 aInstOffset;
	uniform CameraBlock {
		mat4 viewProj;
	};
	uniform uint uFlags;
	void main() {
		gl_Position = vec4(aPos + aInstOffset.xy, 0.0, 1.0);
	}
`;

const GL2_FS = `#version 300 es
	precision highp float;
	uniform vec4 uColor;
	out vec4 fragColor;
	void main() {
		fragColor = uColor;
	}
`;

function compileAndLink(gl, vsSrc, fsSrc) {
	const vs = gl.createShader(gl.VERTEX_SHADER);
	gl.shaderSource(vs, vsSrc);
	gl.compileShader(vs);
	assert.equal(gl.getShaderParameter(vs, gl.COMPILE_STATUS), true);

	const fs = gl.createShader(gl.FRAGMENT_SHADER);
	gl.shaderSource(fs, fsSrc);
	gl.compileShader(fs);
	assert.equal(gl.getShaderParameter(fs, gl.COMPILE_STATUS), true);

	const program = gl.createProgram();
	gl.attachShader(program, vs);
	gl.attachShader(program, fs);
	gl.linkProgram(program);
	assert.equal(gl.getProgramParameter(program, gl.LINK_STATUS), true);
	return { vs, fs, program };
}

describe('WebGLRenderingContext state machine', () => {
	test('context metadata, parameters, capabilities, and error queue', () => {
		const gl = new VirtualWebGLRenderingContext({ width: 64, height: 32 });
		assert.equal(gl.drawingBufferWidth, 64);
		assert.equal(gl.drawingBufferHeight, 32);
		assert.equal(gl.getError(), gl.NO_ERROR);
		assert.equal(gl.isContextLost(), false);

		const attrs = gl.getContextAttributes();
		assert.equal(attrs.alpha, true);
		assert.equal(attrs.depth, true);

		assert.equal(gl.isEnabled(gl.BLEND), false);
		gl.enable(gl.BLEND);
		assert.equal(gl.isEnabled(gl.BLEND), true);
		assert.equal(gl.getParameter(gl.BLEND), true);
		gl.disable(gl.BLEND);
		assert.equal(gl.isEnabled(gl.BLEND), false);

		gl.viewport(4, 8, 32, 16);
		assert.deepEqual(Array.from(gl.getParameter(gl.VIEWPORT)), [4, 8, 32, 16]);

		// Invalid viewport sets INVALID_VALUE and clears on read
		gl.viewport(0, 0, -1, 10);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		assert.equal(gl.getError(), gl.NO_ERROR);

		const exts = gl.getSupportedExtensions();
		assert.ok(Array.isArray(exts));
		assert.ok(exts.includes('WEBGL_lose_context'));
		assert.ok(exts.includes('OES_vertex_array_object'));

		const loseExt = gl.getExtension('WEBGL_lose_context');
		loseExt.loseContext();
		assert.equal(gl.isContextLost(), true);
		assert.equal(gl.getError(), gl.CONTEXT_LOST_WEBGL);
		loseExt.restoreContext();
		assert.equal(gl.isContextLost(), false);
		assert.equal(gl.getError(), gl.NO_ERROR);
	});

	test('shader compilation, failure logs, precision format, and program linking', () => {
		const gl = new VirtualWebGLRenderingContext({ width: 16, height: 16 });
		const badShader = gl.createShader(gl.VERTEX_SHADER);
		assert.ok(badShader instanceof VirtualWebGLShader);
		assert.ok(badShader instanceof VirtualWebGLObject);
		gl.shaderSource(badShader, 'invalid glsl without main');
		gl.compileShader(badShader);
		assert.equal(gl.getShaderParameter(badShader, gl.COMPILE_STATUS), false);
		assert.ok(gl.getShaderInfoLog(badShader).includes('ERROR'));

		const prec = gl.getShaderPrecisionFormat(gl.FRAGMENT_SHADER, gl.HIGH_FLOAT);
		assert.ok(prec instanceof VirtualWebGLShaderPrecisionFormat);
		assert.equal(prec.precision, 23);

		const { vs, fs, program } = compileAndLink(gl, BASIC_VS, BASIC_FS);
		assert.ok(program instanceof VirtualWebGLProgram);
		assert.equal(gl.isProgram(program), true);
		assert.equal(gl.getAttachedShaders(program).length, 2);
		assert.equal(gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES), 2);
		assert.equal(gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS), 4);

		const activeAttr = gl.getActiveAttrib(program, 0);
		assert.ok(activeAttr instanceof VirtualWebGLActiveInfo);
		assert.equal(activeAttr.name, 'aPosition');
		assert.equal(activeAttr.type, gl.FLOAT_VEC2);

		gl.validateProgram(program);
		assert.equal(gl.getProgramParameter(program, gl.VALIDATE_STATUS), true);

		gl.useProgram(program);
		assert.equal(gl.getParameter(gl.CURRENT_PROGRAM), program);

		const uScale = gl.getUniformLocation(program, 'uScale');
		const uColor = gl.getUniformLocation(program, 'uColor');
		const uMv = gl.getUniformLocation(program, 'uModelView');
		assert.ok(uScale instanceof VirtualWebGLUniformLocation);
		assert.equal(gl.getUniformLocation(program, 'uMissing'), null);

		gl.uniform1f(uScale, 2.5);
		assert.equal(gl.getUniform(program, uScale), 2.5);

		gl.uniform4f(uColor, 1, 0.5, 0.25, 1);
		assert.deepEqual(
			Array.from(gl.getUniform(program, uColor)),
			[1, 0.5, 0.25, 1],
		);

		const mat = new Float32Array(16);
		mat[0] = 1;
		mat[5] = 1;
		mat[10] = 1;
		mat[15] = 1;
		gl.uniformMatrix4fv(uMv, false, mat);
		assert.equal(gl.getUniform(program, uMv)[15], 1);

		gl.detachShader(program, vs);
		gl.detachShader(program, fs);
		gl.deleteShader(vs);
		gl.deleteShader(fs);
		assert.equal(gl.isShader(vs), false);
	});

	test('clearColor, scissor, colorMask, drawArrays, drawElements, and readPixels', () => {
		const gl = new VirtualWebGLRenderingContext({ width: 16, height: 16 });
		gl.viewport(0, 0, 16, 16);
		gl.clearColor(0, 0, 1, 1);
		gl.clear(gl.COLOR_BUFFER_BIT);

		const px = new Uint8Array(4);
		gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
		assert.deepEqual(Array.from(px), [0, 0, 255, 255]);

		// Scissor clear only updates bottom-left 4x4 region
		gl.enable(gl.SCISSOR_TEST);
		gl.scissor(0, 0, 4, 4);
		gl.clearColor(1, 0, 0, 1);
		gl.clear(gl.COLOR_BUFFER_BIT);
		gl.disable(gl.SCISSOR_TEST);

		gl.readPixels(2, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
		assert.deepEqual(Array.from(px), [255, 0, 0, 255]);
		gl.readPixels(10, 10, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
		assert.deepEqual(Array.from(px), [0, 0, 255, 255]);

		// Draw a fullscreen triangle in green using drawArrays
		const { program } = compileAndLink(gl, BASIC_VS, BASIC_FS);
		gl.useProgram(program);
		const uColor = gl.getUniformLocation(program, 'uColor');
		gl.uniform4f(uColor, 0, 1, 0, 1);

		const vbo = gl.createBuffer();
		assert.ok(vbo instanceof VirtualWebGLBuffer);
		gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
		assert.equal(gl.isBuffer(vbo), true);
		const verts = new Float32Array([-1, -1, 3, -1, -1, 3]);
		gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
		assert.equal(gl.getBufferParameter(gl.ARRAY_BUFFER, gl.BUFFER_SIZE), 24);

		const loc = gl.getAttribLocation(program, 'aPosition');
		gl.enableVertexAttribArray(loc);
		gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
		gl.drawArrays(gl.TRIANGLES, 0, 3);

		gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
		assert.deepEqual(Array.from(px), [0, 255, 0, 255]);

		// Draw with drawElements in yellow
		gl.uniform4f(uColor, 1, 1, 0, 1);
		const ebo = gl.createBuffer();
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
		gl.bufferData(
			gl.ELEMENT_ARRAY_BUFFER,
			new Uint16Array([0, 1, 2]),
			gl.STATIC_DRAW,
		);
		gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0);

		gl.readPixels(8, 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
		assert.deepEqual(Array.from(px), [255, 255, 0, 255]);
		assert.equal(gl.getError(), gl.NO_ERROR);
	});
});

describe('WebGL2RenderingContext VAOs, textures, framebuffers, and syncs', () => {
	test('VAO state isolation, buffer copy/readback, and instancing', () => {
		const gl = new VirtualWebGL2RenderingContext({ width: 16, height: 16 });
		assert.ok(gl.getParameter(gl.VERSION).includes('WebGL 2.0'));

		const { program } = compileAndLink(gl, GL2_VS, GL2_FS);
		assert.equal(gl.getAttribLocation(program, 'aPos'), 0);
		assert.equal(gl.getAttribLocation(program, 'aInstOffset'), 2);
		assert.equal(gl.getUniformBlockIndex(program, 'CameraBlock'), 0);
		gl.uniformBlockBinding(program, 0, 3);
		assert.equal(
			gl.getActiveUniformBlockParameter(program, 0, gl.UNIFORM_BLOCK_BINDING),
			3,
		);

		const vao1 = gl.createVertexArray();
		const vao2 = gl.createVertexArray();
		assert.ok(vao1 instanceof VirtualWebGLVertexArrayObject);

		const buf1 = gl.createBuffer();
		const buf2 = gl.createBuffer();

		gl.bindVertexArray(vao1);
		assert.equal(gl.isVertexArray(vao1), true);
		assert.equal(gl.getParameter(gl.VERTEX_ARRAY_BINDING), vao1);
		gl.bindBuffer(gl.ARRAY_BUFFER, buf1);
		gl.bufferData(
			gl.ARRAY_BUFFER,
			new Float32Array([1, 2, 3, 4]),
			gl.STATIC_DRAW,
		);
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
		gl.vertexAttribDivisor(2, 1);

		gl.bindVertexArray(vao2);
		assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_ENABLED), false);
		assert.equal(gl.getVertexAttrib(2, gl.VERTEX_ATTRIB_ARRAY_DIVISOR), 0);

		gl.bindVertexArray(vao1);
		assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_ENABLED), true);
		assert.equal(gl.getVertexAttrib(0, gl.VERTEX_ATTRIB_ARRAY_STRIDE), 8);
		assert.equal(gl.getVertexAttrib(2, gl.VERTEX_ATTRIB_ARRAY_DIVISOR), 1);

		// copyBufferSubData + getBufferSubData
		gl.bindBuffer(gl.COPY_READ_BUFFER, buf1);
		gl.bindBuffer(gl.COPY_WRITE_BUFFER, buf2);
		gl.bufferData(gl.COPY_WRITE_BUFFER, 16, gl.STATIC_COPY);
		gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, 0, 0, 16);

		const out = new Float32Array(4);
		gl.getBufferSubData(gl.COPY_WRITE_BUFFER, 0, out);
		assert.deepEqual(Array.from(out), [1, 2, 3, 4]);

		gl.useProgram(program);
		const uFlags = gl.getUniformLocation(program, 'uFlags');
		gl.uniform1ui(uFlags, 42);
		assert.equal(gl.getUniform(program, uFlags), 42);
		gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, 4);
		assert.equal(gl.getError(), gl.NO_ERROR);
	});

	test('offscreen framebuffer, texture attachment, renderbuffer, blit, queries, samplers, and syncs', () => {
		const gl = new VirtualWebGL2RenderingContext({ width: 8, height: 8 });
		const fbo = gl.createFramebuffer();
		const tex = gl.createTexture();
		const rbo = gl.createRenderbuffer();
		assert.ok(fbo instanceof VirtualWebGLFramebuffer);
		assert.ok(tex instanceof VirtualWebGLTexture);
		assert.ok(rbo instanceof VirtualWebGLRenderbuffer);

		gl.activeTexture(gl.TEXTURE1);
		gl.bindTexture(gl.TEXTURE_2D, tex);
		assert.equal(gl.isTexture(tex), true);
		gl.texImage2D(
			gl.TEXTURE_2D,
			0,
			gl.RGBA,
			8,
			8,
			0,
			gl.RGBA,
			gl.UNSIGNED_BYTE,
			null,
		);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
		assert.equal(
			gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER),
			gl.NEAREST,
		);
		gl.generateMipmap(gl.TEXTURE_2D);

		gl.bindRenderbuffer(gl.RENDERBUFFER, rbo);
		gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, 8, 8);
		assert.equal(
			gl.getRenderbufferParameter(gl.RENDERBUFFER, gl.RENDERBUFFER_WIDTH),
			8,
		);

		gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
		assert.equal(
			gl.checkFramebufferStatus(gl.FRAMEBUFFER),
			gl.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT,
		);
		gl.framebufferTexture2D(
			gl.FRAMEBUFFER,
			gl.COLOR_ATTACHMENT0,
			gl.TEXTURE_2D,
			tex,
			0,
		);
		gl.framebufferRenderbuffer(
			gl.FRAMEBUFFER,
			gl.DEPTH_ATTACHMENT,
			gl.RENDERBUFFER,
			rbo,
		);
		assert.equal(
			gl.checkFramebufferStatus(gl.FRAMEBUFFER),
			gl.FRAMEBUFFER_COMPLETE,
		);
		assert.equal(
			gl.getFramebufferAttachmentParameter(
				gl.FRAMEBUFFER,
				gl.COLOR_ATTACHMENT0,
				gl.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME,
			),
			tex,
		);

		// Clear FBO to magenta and read back
		gl.clearColor(1, 0, 1, 1);
		gl.clear(gl.COLOR_BUFFER_BIT);
		const px = new Uint8Array(4);
		gl.readPixels(3, 3, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
		assert.deepEqual(Array.from(px), [255, 0, 255, 255]);

		// Blit FBO to default framebuffer
		gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
		gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
		gl.blitFramebuffer(0, 0, 8, 8, 0, 0, 8, 8, gl.COLOR_BUFFER_BIT, gl.NEAREST);
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
		assert.deepEqual(Array.from(px), [255, 0, 255, 255]);

		// Sampler, Query, Sync, TransformFeedback
		const sampler = gl.createSampler();
		gl.bindSampler(0, sampler);
		gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
		assert.equal(
			gl.getSamplerParameter(sampler, gl.TEXTURE_MAG_FILTER),
			gl.NEAREST,
		);

		const query = gl.createQuery();
		gl.beginQuery(gl.ANY_SAMPLES_PASSED, query);
		assert.equal(gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY), query);
		gl.endQuery(gl.ANY_SAMPLES_PASSED);
		assert.equal(gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE), true);

		const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
		assert.equal(gl.isSync(sync), true);
		assert.equal(gl.clientWaitSync(sync, 0, 0), gl.ALREADY_SIGNALED);
		assert.equal(gl.getSyncParameter(sync, gl.SYNC_STATUS), gl.SIGNALED);
		gl.deleteSync(sync);
		assert.equal(gl.isSync(sync), false);

		const tf = gl.createTransformFeedback();
		gl.bindTransformFeedback(gl.TRANSFORM_FEEDBACK, tf);
		assert.equal(gl.isTransformFeedback(tf), true);
		gl.beginTransformFeedback(gl.TRIANGLES);
		gl.pauseTransformFeedback();
		gl.resumeTransformFeedback();
		gl.endTransformFeedback();

		assert.equal(gl.getError(), gl.NO_ERROR);
	});
});

describe('SVG DOM lengths, elements, geometry, viewBox, and transforms', () => {
	test('VirtualSVGLength and VirtualSVGAnimatedLength unit conversions', () => {
		const len = new VirtualSVGLength('2in');
		assert.equal(len.unitType, VirtualSVGLength.SVG_LENGTHTYPE_IN);
		approxEqual(len.value, 192);
		assert.equal(len.valueAsString, '2in');

		len.convertToSpecifiedUnits(VirtualSVGLength.SVG_LENGTHTYPE_PX);
		assert.equal(len.unitType, VirtualSVGLength.SVG_LENGTHTYPE_PX);
		approxEqual(len.valueInSpecifiedUnits, 192);

		len.newValueSpecifiedUnits(VirtualSVGLength.SVG_LENGTHTYPE_CM, 2.54);
		approxEqual(len.value, 96);

		let reflected = '';
		const anim = new VirtualSVGAnimatedLength('10px', (s) => {
			reflected = s;
		});
		anim.baseVal.value = 25;
		assert.equal(reflected, '25px');
		assert.equal(anim.animVal.value, 25);
	});

	test('SVGPathElement getTotalLength, getPointAtLength, isPointInFill, isPointInStroke, and getBBox', () => {
		const doc = new VirtualDocument();
		const path = new VirtualSVGPathElement(doc, 100);
		assert.ok(path instanceof VirtualSVGGeometryElement);
		assert.ok(path instanceof VirtualSVGGraphicsElement);

		// 100x50 rectangle path
		path.setAttribute('d', 'M 0 0 L 100 0 L 100 50 L 0 50 Z');
		path.setAttribute('stroke-width', '4');

		approxEqual(path.getTotalLength(), 300);
		const pStart = path.getPointAtLength(0);
		approxEqual(pStart.x, 0);
		approxEqual(pStart.y, 0);

		const pMid = path.getPointAtLength(125);
		approxEqual(pMid.x, 100);
		approxEqual(pMid.y, 25);

		assert.equal(path.isPointInFill({ x: 50, y: 25 }), true);
		assert.equal(path.isPointInFill({ x: 150, y: 25 }), false);
		assert.equal(path.isPointInStroke({ x: 50, y: 1 }), true);
		assert.equal(path.isPointInStroke({ x: 50, y: 25 }), false);

		const bbox = path.getBBox();
		approxEqual(bbox.x, 0);
		approxEqual(bbox.y, 0);
		approxEqual(bbox.width, 100);
		approxEqual(bbox.height, 50);

		// Quadratic & cubic Bezier + arc commands
		path.setAttribute(
			'd',
			'M 0 0 Q 50 0 100 0 C 120 0 140 0 160 0 A 10 10 0 0 1 180 0',
		);
		approxEqual(path.getTotalLength(), 160 + Math.PI * 10, 0.2);
	});

	test('SVGCircleElement, SVGRectElement, SVGLineElement, and SVGPolygonElement geometry', () => {
		const doc = new VirtualDocument();

		const circle = new VirtualSVGCircleElement(doc, 200);
		circle.setAttribute('cx', '50');
		circle.setAttribute('cy', '50');
		circle.setAttribute('r', '20');
		circle.setAttribute('stroke-width', '4');
		approxEqual(circle.getTotalLength(), 2 * Math.PI * 20);
		const cPt0 = circle.getPointAtLength(0);
		approxEqual(cPt0.x, 70);
		approxEqual(cPt0.y, 50);
		const cPtHalf = circle.getPointAtLength(Math.PI * 20);
		approxEqual(cPtHalf.x, 30);
		approxEqual(cPtHalf.y, 50);
		assert.equal(circle.isPointInFill({ x: 55, y: 55 }), true);
		assert.equal(circle.isPointInFill({ x: 80, y: 50 }), false);
		assert.equal(circle.isPointInStroke({ x: 71, y: 50 }), true);
		const cBox = circle.getBBox();
		approxEqual(cBox.x, 30);
		approxEqual(cBox.width, 40);

		const rect = new VirtualSVGRectElement(doc, 201);
		rect.setAttribute('x', '10');
		rect.setAttribute('y', '20');
		rect.setAttribute('width', '40');
		rect.setAttribute('height', '30');
		approxEqual(rect.getTotalLength(), 140);
		assert.equal(rect.isPointInFill({ x: 25, y: 35 }), true);
		assert.equal(rect.isPointInFill({ x: 5, y: 35 }), false);
		const rPt = rect.getPointAtLength(40);
		approxEqual(rPt.x, 50);
		approxEqual(rPt.y, 20);

		const line = new VirtualSVGLineElement(doc, 202);
		line.setAttribute('x1', '0');
		line.setAttribute('y1', '0');
		line.setAttribute('x2', '30');
		line.setAttribute('y2', '40');
		line.setAttribute('stroke-width', '2');
		approxEqual(line.getTotalLength(), 50);
		const lMid = line.getPointAtLength(25);
		approxEqual(lMid.x, 15);
		approxEqual(lMid.y, 20);
		assert.equal(line.isPointInFill({ x: 15, y: 20 }), false);
		assert.equal(line.isPointInStroke({ x: 15, y: 20 }), true);
		assert.equal(line.isPointInStroke({ x: 0, y: 40 }), false);

		const poly = new VirtualSVGPolygonElement(doc, 203);
		poly.setAttribute('points', '0,0 100,0 100,100 0,100');
		assert.equal(poly.points.numberOfItems, 4);
		approxEqual(poly.getTotalLength(), 400);
		assert.equal(poly.isPointInFill({ x: 50, y: 50 }), true);
		assert.equal(poly.isPointInFill({ x: 150, y: 50 }), false);
	});

	test('SVGSVGElement viewBox, transforms, CTM, group, defs, use, and text', () => {
		const doc = new VirtualDocument();
		const svg = createSvgElementForTag(doc, 'svg', 300);
		assert.ok(svg instanceof VirtualSVGSVGElement);
		svg.setAttribute('width', '200');
		svg.setAttribute('height', '100');
		svg.setAttribute('viewBox', '0 0 100 50');

		assert.equal(svg.viewBox.baseVal.width, 100);
		assert.equal(svg.viewBox.baseVal.height, 50);

		// Factory methods & animation clock
		const pt = svg.createSVGPoint();
		pt.x = 5;
		pt.y = 6;
		assert.equal(pt.x, 5);
		svg.pauseAnimations();
		assert.equal(svg.animationsPaused(), true);
		svg.setCurrentTime(12.5);
		assert.equal(svg.getCurrentTime(), 12.5);
		svg.unpauseAnimations();
		assert.equal(svg.animationsPaused(), false);

		// Defs + Use
		const defs = createSvgElementForTag(doc, 'defs', 301);
		assert.ok(defs instanceof VirtualSVGDefsElement);
		const tplRect = createSvgElementForTag(doc, 'rect', 302);
		tplRect.setAttribute('id', 'box');
		tplRect.setAttribute('width', '20');
		tplRect.setAttribute('height', '10');
		defs.appendChild(tplRect);
		svg.appendChild(defs);

		const use = createSvgElementForTag(doc, 'use', 303);
		assert.ok(use instanceof VirtualSVGUseElement);
		use.setAttribute('href', '#box');
		use.setAttribute('x', '5');
		use.setAttribute('y', '7');
		svg.appendChild(use);
		const useBox = use.getBBox();
		approxEqual(useBox.x, 5);
		approxEqual(useBox.y, 7);
		approxEqual(useBox.width, 20);
		approxEqual(useBox.height, 10);

		// Group with transform + child rect -> verify CTM includes viewBox scale (2x) + group translate + child scale
		const g = createSvgElementForTag(doc, 'g', 304);
		assert.ok(g instanceof VirtualSVGGElement);
		g.setAttribute('transform', 'translate(10, 5)');
		const child = createSvgElementForTag(doc, 'rect', 305);
		child.setAttribute('id', 'target');
		child.setAttribute('x', '0');
		child.setAttribute('y', '0');
		child.setAttribute('width', '10');
		child.setAttribute('height', '10');
		child.setAttribute('transform', 'scale(2)');
		g.appendChild(child);
		svg.appendChild(g);

		assert.equal(svg.getElementById('target'), child);

		const ctm = child.getCTM();
		// viewBox scales by 2, group translates by (10, 5) -> e=20, f=10, child scales by 2 -> a=4, d=4
		const mapped = ctm.transformPoint({ x: 1, y: 1 });
		approxEqual(mapped.x, 24);
		approxEqual(mapped.y, 14);

		// TransformList manipulation & consolidation
		const tList = g.transform.baseVal;
		assert.equal(tList.numberOfItems, 1);
		const extra = new VirtualSVGTransform();
		extra.setTranslate(5, 0);
		tList.appendItem(extra);
		assert.equal(tList.numberOfItems, 2);
		const consolidated = tList.consolidate();
		approxEqual(consolidated.matrix.e, 15);

		// Text element metrics
		const text = createSvgElementForTag(doc, 'text', 306);
		assert.ok(text instanceof VirtualSVGTextElement);
		text.setAttribute('x', '10');
		text.setAttribute('y', '20');
		text.setAttribute('font-size', '10');
		text.textContent = 'Hello';
		svg.appendChild(text);
		assert.equal(text.getNumberOfChars(), 5);
		approxEqual(text.getComputedTextLength(), 30);
		approxEqual(text.getSubStringLength(1, 3), 18);
		approxEqual(text.getStartPositionOfChar(2).x, 22);
		approxEqual(text.getEndPositionOfChar(2).x, 28);
		assert.equal(text.getCharNumAtPosition({ x: 25, y: 18 }), 2);

		// Intersection / enclosure checks
		const queryRect = svg.createSVGRect();
		queryRect.x = 0;
		queryRect.y = 0;
		queryRect.width = 15;
		queryRect.height = 15;
		assert.equal(svg.checkEnclosure(child, queryRect), true);
		assert.ok(svg.getIntersectionList(queryRect).includes(child));
	});
});
