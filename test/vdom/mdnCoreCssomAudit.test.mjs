import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });

const domCorePath = `${outDir}mdn-core-audit-dom.mjs`;
const cssomPath = `${outDir}mdn-core-audit-cssom.mjs`;

const htmlElementsPath = `${outDir}mdn-core-audit-html.mjs`;

const canvasPath = `${outDir}mdn-core-audit-canvas.mjs`;

const webglPath = `${outDir}mdn-core-audit-webgl.mjs`;

const eventsPath = `${outDir}mdn-core-audit-events.mjs`;

await Promise.all([
	esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument, VirtualMutationObserver } from './src/vdom/VirtualDOM.ts';",
				"export * from './src/vdom/mdnDomCore.ts';",
			].join('\n'),
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: domCorePath,
		logLevel: 'silent',
	}),
	esbuild.build({
		entryPoints: [`${root}src/vdom/mdnCssomObservers.ts`],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: cssomPath,
		logLevel: 'silent',
	}),
	esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument, VirtualMutationObserver } from './src/vdom/VirtualDOM.ts';",
				"export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';",
			].join('\n'),
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: htmlElementsPath,
		logLevel: 'silent',
	}),
	esbuild.build({
		entryPoints: [`${root}src/vdom/mdnCanvasGraphics.ts`],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: canvasPath,
		logLevel: 'silent',
	}),
	esbuild.build({
		entryPoints: [`${root}src/vdom/mdnWebGlSvg.ts`],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: webglPath,
		logLevel: 'silent',
	}),
	esbuild.build({
		stdin: {
			contents: [
				"export { VirtualEvent } from './src/vdom/VirtualDOM.ts';",
				"export { VirtualUIEvent, VirtualMouseEvent, VirtualMessageEvent, VirtualStorageEvent } from './src/vdom/mdnEvents.ts';",
			].join('\n'),
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		outfile: eventsPath,
		logLevel: 'silent',
	}),
]);

const {
	VirtualEvent,
	VirtualMessageEvent,
	VirtualMouseEvent,
	VirtualStorageEvent,
	VirtualUIEvent,
} = await import(pathToFileURL(eventsPath).href);

const {
	VirtualSVGCircleElement,
	VirtualSVGLength,
	VirtualSVGPointList,
	VirtualSVGRectElement,
	VirtualSVGTextElement,
	VirtualSVGTransformList,
	VirtualWebGL2RenderingContext,
	VirtualWebGLRenderingContext,
} = await import(pathToFileURL(webglPath).href);

const {
	VirtualDOMPoint,
	VirtualDOMPointReadOnly,
	VirtualHTMLCanvasElement,
	VirtualOffscreenCanvas,
} = await import(pathToFileURL(canvasPath).href);

const { VirtualDocument: HtmlDocument, createHtmlElementForTag } = await import(
	pathToFileURL(htmlElementsPath).href
);

const {
	VirtualAbortController,
	VirtualAbortSignal,
	VirtualDocument,
	VirtualDOMParser,
	VirtualDOMRect,
	VirtualDOMRectReadOnly,
	VirtualMutationObserver,
	VirtualNodeFilter,
	VirtualRange,
	VirtualTreeWalker,
} = await import(pathToFileURL(domCorePath).href);
const {
	VirtualCSSStyleDeclaration,
	VirtualCSSStyleSheet,
	VirtualFontFace,
	VirtualIntersectionObserver,
	VirtualMediaList,
	VirtualMediaQueryList,
	VirtualMediaQueryListEvent,
	VirtualPerformanceObserver,
	VirtualResizeObserver,
} = await import(pathToFileURL(cssomPath).href);

describe('mdnDomCore & mdnCssomObservers audit fixes', () => {
	test('VirtualCSSMediaRule mutations invalidate parentStyleSheet._rawCssText', () => {
		const sheet = new VirtualCSSStyleSheet();
		sheet.replaceSync('@media (min-width: 1px) { .a { color: red; } }');
		assert.equal(typeof sheet._rawCssText, 'string');

		const mediaRule = sheet.cssRules[0];
		mediaRule.insertRule('.b { color: blue; }', 1);
		assert.equal(sheet._rawCssText, null);

		sheet._rawCssText = 'stale';
		mediaRule.deleteRule(0);
		assert.equal(sheet._rawCssText, null);

		sheet._rawCssText = 'stale';
		mediaRule.conditionText = '(min-width: 500px)';
		assert.equal(sheet._rawCssText, null);
		assert.equal(mediaRule.conditionText, '(min-width: 500px)');
	});

	test('VirtualMediaQueryList.evaluate still dispatches change listeners when onchange throws', () => {
		const mql = new VirtualMediaQueryList('(min-width: 600px)', {
			width: 400,
			height: 800,
		});
		const seen = [];
		const boom = new Error('onchange boom');
		mql.onchange = () => {
			throw boom;
		};
		mql.addEventListener('change', (ev) => seen.push(ev.matches));

		assert.throws(
			() => mql.evaluate({ width: 800, height: 800 }),
			(err) => err === boom,
		);
		assert.deepEqual(seen, [true]);
	});

	test('VirtualAbortSignal._abort still dispatches abort listeners and AbortSignal.any when onabort throws', () => {
		const c1 = new VirtualAbortController();
		const c2 = new VirtualAbortController();
		const anySig = VirtualAbortSignal.any([c1.signal, c2.signal]);
		const seen = [];
		const boom = new Error('onabort boom');

		c1.signal.onabort = () => {
			throw boom;
		};
		c1.signal.addEventListener('abort', () => seen.push('listener'));

		assert.throws(
			() => c1.abort('stop'),
			(err) => err === boom,
		);
		assert.deepEqual(seen, ['listener']);
		assert.equal(anySig.aborted, true);
		assert.equal(anySig.reason, 'stop');
	});

	test('VirtualTreeWalker.parentNode and previousNode never step onto or filter root', () => {
		const doc = new VirtualDocument();
		const rootEl = doc.createElement('div');
		const child = doc.createElement('span');
		rootEl.appendChild(child);
		doc.appendChild(rootEl);

		const seen = [];
		const walker = new VirtualTreeWalker(
			rootEl,
			VirtualNodeFilter.SHOW_ELEMENT,
			(node) => {
				seen.push(node.localName);
				return VirtualNodeFilter.FILTER_ACCEPT;
			},
		);
		walker.currentNode = child;

		assert.equal(walker.parentNode(), null);
		assert.equal(walker.currentNode, child);
		assert.equal(walker.previousNode(), null);
		assert.equal(walker.currentNode, child);
		assert.deepEqual(seen, []);
	});

	test('VirtualCSSMediaRule.media mutations invalidate parentStyleSheet._rawCssText', () => {
		const sheet = new VirtualCSSStyleSheet();
		sheet.replaceSync('@media screen { .a { color: red; } }');
		const mediaRule = sheet.cssRules[0];

		mediaRule.media.appendMedium('print');
		assert.equal(sheet._rawCssText, null);
		assert.equal(mediaRule.conditionText, 'screen, print');

		sheet._rawCssText = 'stale';
		mediaRule.media.deleteMedium('print');
		assert.equal(sheet._rawCssText, null);
		assert.equal(mediaRule.conditionText, 'screen');

		sheet._rawCssText = 'stale';
		mediaRule.media.mediaText = '(min-width: 768px)';
		assert.equal(sheet._rawCssText, null);
		assert.equal(mediaRule.conditionText, '(min-width: 768px)');
	});

	test('CSS insertRule and deleteRule reject NaN/Infinity and truncate fractional indices', () => {
		const sheet = new VirtualCSSStyleSheet();
		sheet.replaceSync(
			'.a { color: red; } @media screen { .b { color: blue; } }',
		);
		const mediaRule = sheet.cssRules[1];

		assert.throws(() => sheet.insertRule('.x {}', NaN), {
			name: 'IndexSizeError',
		});
		assert.throws(() => sheet.insertRule('.x {}', Infinity), {
			name: 'IndexSizeError',
		});
		assert.throws(() => sheet.deleteRule(NaN), { name: 'IndexSizeError' });
		assert.throws(() => mediaRule.deleteRule(NaN), { name: 'IndexSizeError' });
		assert.throws(() => mediaRule.insertRule('.y {}', Infinity), {
			name: 'IndexSizeError',
		});

		const inserted = sheet.insertRule('.c { color: green; }', 1.9);
		assert.equal(inserted, 1);
		assert.equal(sheet.cssRules.length, 3);
		assert.equal(sheet.cssRules[1].selectorText, '.c');
	});

	test('VirtualResizeObserver.observe preserves state for same box and clamps NaN dimensions', () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		let calls = 0;
		const ro = new VirtualResizeObserver(() => {
			calls++;
		});

		ro.observe(el);
		ro.notifyResize(el, { width: 100, height: 50 });
		assert.equal(calls, 1);

		// Re-observing with the same box must not reset lastWidth/lastHeight.
		ro.observe(el);
		ro.notifyResize(el, { width: 100, height: 50 });
		assert.equal(calls, 1);

		// NaN dimensions clamp to 0 so repeated notifications do not loop.
		ro.notifyResize(el, { width: NaN, height: Infinity });
		assert.equal(calls, 2);
		ro.notifyResize(el, { width: NaN, height: Infinity });
		assert.equal(calls, 2);
	});

	test('VirtualCSSStyleDeclaration.item normalizes non-finite indices to 0 per WebIDL', () => {
		const style = new VirtualCSSStyleDeclaration(null, 'color: red;');
		assert.equal(style.item(0), 'color');
		assert.equal(style.item(NaN), 'color');
		assert.equal(style.item(Infinity), 'color');
		assert.equal(style.item(-Infinity), 'color');
		assert.equal(style.item(-1), '');
	});

	test('VirtualRange.surroundContents rejects ancestor newParent without mutating DOM', () => {
		const doc = new VirtualDocument();
		const parent = doc.createElement('div');
		const text = doc.createTextNode('hello world');
		parent.appendChild(text);
		doc.appendChild(parent);

		const range = new VirtualRange(doc);
		range.setStart(text, 0);
		range.setEnd(text, 5);

		assert.throws(() => range.surroundContents(parent), {
			name: 'HierarchyRequestError',
		});
		assert.equal(parent.childNodes.length, 1);
		assert.equal(text.data, 'hello world');
	});

	test('VirtualHTMLSelectElement and VirtualHTMLTextAreaElement normalize non-finite size/length/maxLength/minLength', () => {
		const doc = new HtmlDocument();
		const select = createHtmlElementForTag(doc, 'select');
		select.appendChild(createHtmlElementForTag(doc, 'option'));

		select.size = Infinity;
		assert.equal(select.getAttribute('size'), '0');
		select.length = Infinity;
		assert.equal(select.length, 0);

		const textarea = createHtmlElementForTag(doc, 'textarea');
		textarea.maxLength = NaN;
		assert.equal(textarea.getAttribute('maxlength'), '0');
		textarea.minLength = Infinity;
		assert.equal(textarea.getAttribute('minlength'), '0');
		assert.throws(
			() => {
				textarea.maxLength = -1;
			},
			{ name: 'IndexSizeError' },
		);
		assert.throws(
			() => {
				textarea.minLength = -1;
			},
			{ name: 'IndexSizeError' },
		);
	});

	test('input.size, img.width/height, and video.width/height handle non-finite values', () => {
		const doc = new HtmlDocument();
		const input = createHtmlElementForTag(doc, 'input');
		assert.throws(
			() => {
				input.size = NaN;
			},
			{ name: 'IndexSizeError' },
		);
		assert.throws(
			() => {
				input.size = Infinity;
			},
			{ name: 'IndexSizeError' },
		);

		const img = createHtmlElementForTag(doc, 'img');
		img.width = Infinity;
		img.height = NaN;
		assert.equal(img.getAttribute('width'), '0');
		assert.equal(img.getAttribute('height'), '0');

		const video = createHtmlElementForTag(doc, 'video');
		video.width = Infinity;
		video.height = -5;
		assert.equal(video.getAttribute('width'), '0');
		assert.equal(video.getAttribute('height'), '0');
	});

	test('VirtualHTMLTableElement.insertRow and deleteRow reject NaN/Infinity and truncate fractions', () => {
		const doc = new HtmlDocument();
		const table = createHtmlElementForTag(doc, 'table');
		const first = table.insertRow(0);
		assert.equal(table.rows.length, 1);

		assert.throws(() => table.insertRow(NaN), { name: 'IndexSizeError' });
		assert.throws(() => table.insertRow(Infinity), { name: 'IndexSizeError' });
		assert.throws(() => table.deleteRow(NaN), { name: 'IndexSizeError' });
		assert.throws(() => table.deleteRow(Infinity), { name: 'IndexSizeError' });

		const second = table.insertRow(1.9);
		assert.equal(table.rows.length, 2);
		assert.equal(table.rows[0], first);
		assert.equal(table.rows[1], second);

		table.deleteRow(0.9);
		assert.equal(table.rows.length, 1);
		assert.equal(table.rows[0], second);
	});

	test('VirtualHTMLSelectElement.selectedIndex and item handle non-finite and fractional indices', () => {
		const doc = new HtmlDocument();
		const select = createHtmlElementForTag(doc, 'select');
		const o0 = createHtmlElementForTag(doc, 'option');
		const o1 = createHtmlElementForTag(doc, 'option');
		select.appendChild(o0);
		select.appendChild(o1);

		select.selectedIndex = NaN;
		assert.equal(select.selectedIndex, 0);
		select.selectedIndex = 1.9;
		assert.equal(select.selectedIndex, 1);

		assert.equal(select.item(1.9), o1);
		assert.equal(select.item(NaN), o0);
		assert.equal(select.item(Infinity), o0);
		assert.equal(select.item(-1), null);
	});

	test('VirtualHTMLTextAreaElement.rows/cols normalize non-finite values and _reset clears selectionDirection', () => {
		const doc = new HtmlDocument();
		const textarea = createHtmlElementForTag(doc, 'textarea');
		textarea.rows = Infinity;
		textarea.cols = NaN;
		assert.equal(textarea.getAttribute('rows'), '2');
		assert.equal(textarea.getAttribute('cols'), '20');

		textarea.value = 'abcdef';
		textarea.setSelectionRange(1, 4, 'backward');
		assert.equal(textarea.selectionDirection, 'backward');
		textarea._reset();
		assert.equal(textarea.selectionDirection, 'none');
	});

	test('VirtualHTMLInputElement._reset clears selectionDirection', () => {
		const doc = new HtmlDocument();
		const input = createHtmlElementForTag(doc, 'input');
		input.value = 'abcdef';
		input.setSelectionRange(1, 4, 'forward');
		assert.equal(input.selectionDirection, 'forward');
		input._reset();
		assert.equal(input.selectionDirection, 'none');
	});

	test('VirtualMediaList.item and VirtualAttributeTokenList.item handle non-finite and fractional indices', () => {
		const media = new VirtualMediaList('screen, print');
		assert.equal(media.item(0.9), 'screen');
		assert.equal(media.item(NaN), null);
		assert.equal(media.item(Infinity), null);

		const doc = new HtmlDocument();
		const a = createHtmlElementForTag(doc, 'a');
		a.setAttribute('rel', 'noopener noreferrer');
		assert.equal(a.relList.item(1.9), 'noreferrer');
		assert.equal(a.relList.item(NaN), null);
		assert.equal(a.relList.item(Infinity), null);
	});

	test('VirtualOffscreenCanvas width/height normalize non-finite values without RangeError', () => {
		const canvas = new VirtualOffscreenCanvas(10, 10);
		canvas.width = Infinity;
		assert.equal(canvas.width, 0);
		canvas.height = NaN;
		assert.equal(canvas.height, 0);
		canvas.width = -5;
		assert.equal(canvas.width, 0);

		const ctorOffscreen = new VirtualOffscreenCanvas(Infinity, NaN);
		assert.equal(ctorOffscreen.width, 0);
		assert.equal(ctorOffscreen.height, 0);

		const ctorCanvas = new VirtualHTMLCanvasElement(NaN, -10);
		assert.equal(ctorCanvas.width, 0);
		assert.equal(ctorCanvas.height, 0);
	});

	test('VirtualWebGLRenderingContext.bufferData sets INVALID_VALUE for non-finite size', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const gl = new VirtualWebGLRenderingContext(canvas);
		const buf = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, buf);

		gl.bufferData(gl.ARRAY_BUFFER, Infinity, gl.STATIC_DRAW);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.bufferData(gl.ARRAY_BUFFER, NaN, gl.STATIC_DRAW);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	});

	test('VirtualWebGLRenderingContext viewport, scissor, and renderbufferStorage reject non-finite dimensions', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const gl = new VirtualWebGLRenderingContext(canvas);

		gl.viewport(0, 0, NaN, 16);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.scissor(0, 0, 16, Infinity);
		assert.equal(gl.getError(), gl.INVALID_VALUE);

		const rb = gl.createRenderbuffer();
		gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
		gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA4, Infinity, 16);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA4, 16, NaN);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	});

	test('VirtualWebGLRenderingContext bufferSubData and texImage2D reject non-finite values', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const gl = new VirtualWebGLRenderingContext(canvas);
		const buf = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, buf);
		gl.bufferData(gl.ARRAY_BUFFER, 16, gl.STATIC_DRAW);

		gl.bufferSubData(gl.ARRAY_BUFFER, NaN, new Uint8Array(4));
		assert.equal(gl.getError(), gl.INVALID_VALUE);

		const tex = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, tex);
		gl.texImage2D(
			gl.TEXTURE_2D,
			0,
			gl.RGBA,
			Infinity,
			4,
			0,
			gl.RGBA,
			gl.UNSIGNED_BYTE,
			null,
		);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	});

	test('VirtualWebGLRenderingContext texSubImage2D and readPixels reject non-finite values', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const gl = new VirtualWebGLRenderingContext(canvas);
		const tex = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, tex);
		gl.texImage2D(
			gl.TEXTURE_2D,
			0,
			gl.RGBA,
			4,
			4,
			0,
			gl.RGBA,
			gl.UNSIGNED_BYTE,
			null,
		);

		gl.texSubImage2D(
			gl.TEXTURE_2D,
			0,
			0,
			0,
			Infinity,
			4,
			gl.RGBA,
			gl.UNSIGNED_BYTE,
			new Uint8Array(64),
		);
		assert.equal(gl.getError(), gl.INVALID_VALUE);

		gl.readPixels(0, 0, NaN, 4, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64));
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.readPixels(
			0,
			0,
			4,
			Infinity,
			gl.RGBA,
			gl.UNSIGNED_BYTE,
			new Uint8Array(64),
		);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	});

	test('VirtualWebGLRenderingContext copyTexImage2D and copyTexSubImage2D reject non-finite dimensions', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const gl = new VirtualWebGLRenderingContext(canvas);
		const tex = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, tex);

		gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, Infinity, 4, 0);
		assert.equal(gl.getError(), gl.INVALID_VALUE);

		gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, 4, NaN);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	});

	test('VirtualWebGL drawArrays, drawElements, and texStorage2D reject non-finite values', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const gl = new VirtualWebGL2RenderingContext(canvas);

		gl.drawArrays(gl.TRIANGLES, NaN, 3);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.drawElements(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, Infinity);
		assert.equal(gl.getError(), gl.INVALID_VALUE);

		const tex = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, tex);
		gl.texStorage2D(gl.TEXTURE_2D, Infinity, gl.RGBA8, 4, 4);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, NaN, 4);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	});

	test('VirtualWebGL compressedTexImage2D and texStorage3D reject non-finite dimensions', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const gl = new VirtualWebGL2RenderingContext(canvas);
		const tex = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_2D, tex);

		gl.compressedTexImage2D(
			gl.TEXTURE_2D,
			0,
			0x83f0,
			Infinity,
			4,
			0,
			new Uint8Array(8),
		);
		assert.equal(gl.getError(), gl.INVALID_VALUE);

		const tex3d = gl.createTexture();
		gl.bindTexture(gl.TEXTURE_3D, tex3d);
		gl.texStorage3D(gl.TEXTURE_3D, 1, gl.RGBA8, 4, 4, NaN);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.texStorage3D(gl.TEXTURE_3D, Infinity, gl.RGBA8, 4, 4, 4);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	});

	test('VirtualWebGLRenderingContext.lineWidth rejects non-finite values', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const gl = new VirtualWebGLRenderingContext(canvas);
		gl.lineWidth(NaN);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.lineWidth(Infinity);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	});

	test('VirtualWebGLRenderingContext.depthRange rejects non-finite values', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const gl = new VirtualWebGLRenderingContext(canvas);
		gl.depthRange(NaN, 1);
		assert.equal(gl.getError(), gl.INVALID_OPERATION);
		gl.depthRange(0, Infinity);
		assert.equal(gl.getError(), gl.INVALID_OPERATION);
	});

	test('VirtualWebGL vertexAttribPointer, vertexAttribDivisor, and instanced draws reject non-finite values', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const gl = new VirtualWebGL2RenderingContext(canvas);

		gl.vertexAttribPointer(0, 4, gl.FLOAT, false, NaN, 0);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 0, Infinity);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.vertexAttribDivisor(0, NaN);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.drawArraysInstanced(gl.TRIANGLES, 0, 3, Infinity);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
		gl.drawElementsInstanced(gl.TRIANGLES, 3, gl.UNSIGNED_SHORT, 0, NaN);
		assert.equal(gl.getError(), gl.INVALID_VALUE);
	});

	test('Canvas2D gradient constructors throw TypeError for non-finite arguments', () => {
		const canvas = new VirtualOffscreenCanvas(16, 16);
		const ctx = canvas.getContext('2d');
		assert.throws(() => ctx.createLinearGradient(NaN, 0, 10, 10), TypeError);
		assert.throws(
			() => ctx.createRadialGradient(0, 0, Infinity, 0, 0, 5),
			TypeError,
		);
		assert.throws(() => ctx.createConicGradient(0, NaN, 0), TypeError);
	});

	test('VirtualEvent.initEvent resets flags, updates metadata, and ignores dispatching events', () => {
		const ev = new VirtualEvent('old', { bubbles: false, cancelable: true });
		ev.stopPropagation();
		ev.stopImmediatePropagation();
		ev.preventDefault();
		ev.initEvent('new', true, false);
		assert.equal(ev.type, 'new');
		assert.equal(ev.bubbles, true);
		assert.equal(ev.cancelable, false);
		assert.equal(ev.defaultPrevented, false);
		assert.equal(ev.cancelBubble, false);
		assert.equal(ev.isTrusted, false);

		ev._eventPhase = 2;
		ev.initEvent('ignored', false, true);
		assert.equal(ev.type, 'new');

		const ui = new VirtualUIEvent('old');
		ui.initUIEvent('scroll', true, true, null, 3.9);
		assert.equal(ui.type, 'scroll');
		assert.equal(ui.bubbles, true);
		assert.equal(ui.detail, 3);

		const mouse = new VirtualMouseEvent('old');
		mouse.initMouseEvent('click', true, true, null, 1, 10, 20, 30, 40);
		assert.equal(mouse.type, 'click');
		assert.equal(mouse.bubbles, true);
		assert.equal(mouse.clientX, 30);

		const msg = new VirtualMessageEvent('old');
		msg.initMessageEvent('message', false, false, 'hi', 'https://a.test');
		assert.equal(msg.type, 'message');
		assert.equal(msg.data, 'hi');

		const st = new VirtualStorageEvent('old');
		st.initStorageEvent('storage', true, false, 'k', 'v1', 'v2');
		assert.equal(st.type, 'storage');
		assert.equal(st.bubbles, true);
		assert.equal(st.key, 'k');
	});

	test('VirtualRange rejects DocumentType nodes with InvalidNodeTypeError', () => {
		const doc = new VirtualDocument();
		const doctype = {
			nodeType: 10,
			parentNode: doc,
			childNodes: [],
			ownerDocument: doc,
		};
		const range = new VirtualRange(doc);
		for (const fn of [
			() => range.setStart(doctype, 0),
			() => range.setEnd(doctype, 0),
			() => range.selectNodeContents(doctype),
			() => range.comparePoint(doctype, 0),
			() => range.isPointInRange(doctype, 0),
		]) {
			assert.throws(fn, (err) => err.name === 'InvalidNodeTypeError');
		}
	});

	test('VirtualDOMParser XML rejects duplicate attributes and skips root comments', () => {
		const parser = new VirtualDOMParser();
		const errDoc = parser.parseFromString('<a x="1" x="2"/>', 'text/xml');
		assert.equal(errDoc.documentElement?.localName, 'parsererror');
		assert.match(errDoc.documentElement?.textContent ?? '', /duplicate/i);

		const okDoc = parser.parseFromString('<!-- c --><root/>', 'text/xml');
		assert.equal(okDoc.documentElement?.localName, 'root');
		assert.equal(okDoc.childNodes.length, 1);
	});

	test('mdnEvents constructors coerce null init dicts to empty objects', () => {
		assert.equal(new VirtualUIEvent('scroll', null).detail, 0);
		assert.equal(new VirtualMouseEvent('click', null).clientX, 0);
		assert.equal(new VirtualMessageEvent('message', null).data, null);
		assert.equal(new VirtualStorageEvent('storage', null).key, null);
		assert.equal(new VirtualCSSStyleSheet(null).disabled, false);
	});

	test('W61/W65/W67 helpers coerce null init and point dicts', () => {
		assert.equal(VirtualDOMRectReadOnly.fromRect(null).width, 0);
		assert.equal(VirtualDOMRect.fromRect(null).height, 0);
		assert.equal(VirtualDOMPointReadOnly.fromPoint(null).w, 1);
		assert.equal(VirtualDOMPoint.fromPoint(null).x, 0);
		assert.equal(new VirtualMediaQueryListEvent('change', null).media, '');
		assert.equal(new VirtualFontFace('Inter', 'url(x)', null).weight, 'normal');
		const io = new VirtualIntersectionObserver(() => {}, null);
		assert.equal(io.root, null);
		const doc = new VirtualDocument();
		const ro = new VirtualResizeObserver(() => {});
		ro.observe(doc.createElement('div'), null);
		const circle = new VirtualSVGCircleElement(doc);
		assert.equal(circle.isPointInFill(null), false);
		assert.equal(circle.isPointInStroke(null), false);
		const rect = new VirtualSVGRectElement(doc);
		assert.equal(rect.isPointInFill(null), false);
		assert.equal(rect.isPointInStroke(null), false);
		const text = new VirtualSVGTextElement(doc);
		assert.equal(text.getCharNumAtPosition(null), -1);
	});

	test('SVG list classes reject NaN/Infinity indices and truncate fractions', () => {
		const tList = new VirtualSVGTransformList([{ id: 't0' }, { id: 't1' }]);
		const pList = new VirtualSVGPointList([{ x: 1 }, { x: 2 }]);
		for (const list of [tList, pList]) {
			assert.equal(list.getItem(1.9), list.getItem(1));
			for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
				assert.throws(() => list.getItem(bad), { name: 'IndexSizeError' });
				assert.throws(() => list.replaceItem({}, bad), {
					name: 'IndexSizeError',
				});
				assert.throws(() => list.removeItem(bad), { name: 'IndexSizeError' });
			}
			list.insertItemBefore({ inserted: true }, Number.NaN);
			assert.equal(list.getItem(0).inserted, true);
		}
	});

	test('VirtualRange._checkOffset coerces offset once on out-of-bounds throw', () => {
		const doc = new VirtualDocument();
		const text = doc.createTextNode('abc');
		const range = new VirtualRange();
		let coercions = 0;
		const badOffset = {
			valueOf() {
				coercions++;
				return 99;
			},
		};
		assert.throws(() => range.setStart(text, badOffset), {
			name: 'IndexSizeError',
		});
		assert.equal(coercions, 1);
	});

	test('assertRuleIndex and contentEditable coerce inputs once on error', () => {
		const sheet = new VirtualCSSStyleSheet();
		let idxCoercions = 0;
		const badIdx = {
			valueOf() {
				idxCoercions++;
				return 99;
			},
		};
		assert.throws(() => sheet.insertRule('.a { color: red; }', badIdx), {
			name: 'IndexSizeError',
		});
		assert.equal(idxCoercions, 1);

		const htmlDoc = new HtmlDocument();
		const el = createHtmlElementForTag(htmlDoc, 'div');
		let valCoercions = 0;
		const badVal = {
			toString() {
				valCoercions++;
				return 'bogus';
			},
		};
		assert.throws(
			() => {
				el.contentEditable = badVal;
			},
			{ name: 'SyntaxError' },
		);
		assert.equal(valCoercions, 1);

		const svgLen = new VirtualSVGLength();
		let lenCoercions = 0;
		const badLen = {
			toString() {
				lenCoercions++;
				return 'bogus';
			},
		};
		assert.throws(
			() => {
				svgLen.valueAsString = badLen;
			},
			{ name: 'SyntaxError' },
		);
		assert.equal(lenCoercions, 1);
	});

	test('VirtualDOM node and classList mutations throw DOMException names', () => {
		const doc = new VirtualDocument();
		const div = doc.createElement('div');
		const other = doc.createElement('span');
		const text = doc.createTextNode('x');
		assert.throws(() => text.appendChild(other), {
			name: 'HierarchyRequestError',
		});
		assert.throws(() => div.appendChild(div), {
			name: 'HierarchyRequestError',
		});
		assert.throws(() => div.removeChild(other), { name: 'NotFoundError' });
		assert.throws(() => div.insertBefore(other, doc.createElement('p')), {
			name: 'NotFoundError',
		});
		assert.throws(() => div.classList.add('a b'), {
			name: 'InvalidCharacterError',
		});
		let posCoercions = 0;
		const badPos = {
			toString() {
				posCoercions++;
				return 'nope';
			},
		};
		assert.throws(() => div.insertAdjacentHTML(badPos, '<b>x</b>'), {
			name: 'SyntaxError',
		});
		assert.throws(() => div.insertAdjacentElement(badPos, other), {
			name: 'SyntaxError',
		});
		assert.throws(() => div.insertAdjacentText(badPos, 'x'), {
			name: 'SyntaxError',
		});
		assert.equal(posCoercions, 3);
	});

	test('DOMParser and AbortSignal.timeout coerce arguments once on error', () => {
		const parser = new VirtualDOMParser();
		let mimeCoercions = 0;
		const badMime = {
			toString() {
				mimeCoercions++;
				return 'text/bogus';
			},
		};
		assert.throws(() => parser.parseFromString('<a/>', badMime), TypeError);
		assert.equal(mimeCoercions, 1);

		let msCoercions = 0;
		const badMs = {
			valueOf() {
				msCoercions++;
				return -5;
			},
		};
		assert.throws(() => VirtualAbortSignal.timeout(badMs), TypeError);
		assert.equal(msCoercions, 1);

		const range = new VirtualRange();
		let howCoercions = 0;
		const badHow = {
			valueOf() {
				howCoercions++;
				return 99;
			},
		};
		assert.throws(() => range.compareBoundaryPoints(badHow, range), {
			name: 'NotSupportedError',
		});
		assert.equal(howCoercions, 1);
	});

	test('VirtualAttributeTokenList.toggle coerces force argument as boolean', () => {
		const htmlDoc = new HtmlDocument();
		const link = createHtmlElementForTag(htmlDoc, 'link');
		assert.equal(link.relList.toggle('preload', 1), true);
		assert.equal(link.relList.contains('preload'), true);
		assert.equal(link.relList.toggle('preload', 1), true);
		assert.equal(link.relList.contains('preload'), true);
		assert.equal(link.relList.toggle('preload', 0), false);
		assert.equal(link.relList.contains('preload'), false);

		const div = htmlDoc.createElement('div');
		assert.equal(div.classList.toggle('active', 1), true);
		assert.equal(div.classList.contains('active'), true);
		assert.equal(div.classList.toggle('active', 1), true);
		assert.equal(div.classList.contains('active'), true);
		assert.equal(div.classList.toggle('active', 0), false);
		assert.equal(div.classList.contains('active'), false);
		assert.equal(div.classList.toggle('active', ''), false);
		assert.equal(div.classList.toggle('active', 'yes'), true);
		assert.equal(div.classList.contains('active'), true);

		let nameCoercions = 0;
		const attrName = {
			toString() {
				nameCoercions++;
				return 'data-flag';
			},
		};
		assert.equal(div.toggleAttribute(attrName, 1), true);
		assert.equal(nameCoercions, 1);
		assert.equal(div.hasAttribute('data-flag'), true);
		assert.equal(div.toggleAttribute('data-flag', 0), false);
		assert.equal(div.hasAttribute('data-flag'), false);
		assert.equal(div.toggleAttribute('data-flag', ''), false);
		assert.equal(div.toggleAttribute('data-flag', 'yes'), true);
		assert.equal(div.hasAttribute('data-flag'), true);
	});

	test('VirtualMutationObserver.observe coerces boolean options and null dict', () => {
		const doc = new VirtualDocument();
		const div = doc.createElement('div');
		const obs = new VirtualMutationObserver(() => {});
		assert.throws(
			() => obs.observe(div, null),
			/requires at least one of childList, attributes, or characterData/,
		);
		assert.throws(
			() => obs.observe(div, { attributes: 0, attributeOldValue: 1 }),
			/attributes cannot be false/,
		);
		assert.throws(
			() => obs.observe(div, { attributes: 0, attributeFilter: ['id'] }),
			/attributes cannot be false/,
		);
		assert.throws(
			() => obs.observe(div, { characterData: 0, characterDataOldValue: 1 }),
			/characterData cannot be false/,
		);
		obs.disconnect();
	});

	test('VirtualPerformanceObserver.observe reads options once and coerces type', () => {
		const po = new VirtualPerformanceObserver(() => {});
		let typeReads = 0;
		let typeCoercions = 0;
		const opts = {
			get type() {
				typeReads++;
				return {
					toString() {
						typeCoercions++;
						return 'mark';
					},
				};
			},
		};
		po.observe(opts);
		assert.equal(typeReads, 1);
		assert.equal(typeCoercions, 1);
		po.disconnect();
	});

	test('VirtualElement.tabIndex normalizes non-finite values to 0', () => {
		const doc = new VirtualDocument();
		const div = doc.createElement('div');
		div.tabIndex = Number.POSITIVE_INFINITY;
		assert.equal(div.getAttribute('tabindex'), '0');
		div.tabIndex = Number.NEGATIVE_INFINITY;
		assert.equal(div.getAttribute('tabindex'), '0');
		div.tabIndex = Number.NaN;
		assert.equal(div.getAttribute('tabindex'), '0');
		div.tabIndex = 2.9;
		assert.equal(div.getAttribute('tabindex'), '2');
	});
});
