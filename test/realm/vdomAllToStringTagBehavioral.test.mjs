import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVdom() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('all 18 missing exported Virtual* classes in VirtualDOM expose Symbol.toStringTag', async () => {
	const mod = await loadVdom();

	const expected = [
		['VirtualAnimation', 'Animation'],
		['VirtualComment', 'Comment'],
		['VirtualCustomEvent', 'CustomEvent'],
		['VirtualDocument', 'Document'],
		['VirtualDocumentFragment', 'DocumentFragment'],
		['VirtualDocumentTimeline', 'DocumentTimeline'],
		['VirtualElement', 'Element'],
		['VirtualEvent', 'Event'],
		['VirtualEventTarget', 'EventTarget'],
		['VirtualKeyframeEffect', 'KeyframeEffect'],
		['VirtualMutationObserver', 'MutationObserver'],
		['VirtualNode', 'Node'],
		['VirtualSVGAnimatedString', 'SVGAnimatedString'],
		['VirtualShadowRoot', 'ShadowRoot'],
		['VirtualStyleDeclaration', 'CSSStyleDeclaration'],
		['VirtualText', 'Text'],
		['VirtualToggleEvent', 'ToggleEvent'],
		['VirtualTokenList', 'DOMTokenList'],
	];

	for (const [clsName, tag] of expected) {
		const Ctor = mod[clsName];
		assert.equal(typeof Ctor, 'function', `Missing export ${clsName}`);
		assert.equal(Ctor.prototype[Symbol.toStringTag], tag, clsName);
	}

	const doc = new mod.VirtualDocument();
	const el = doc.createElement('div');
	assert.equal(Object.prototype.toString.call(doc), '[object Document]');
	assert.equal(Object.prototype.toString.call(el), '[object Element]');
	assert.equal(
		Object.prototype.toString.call(el.classList),
		'[object DOMTokenList]',
	);
	assert.equal(
		Object.prototype.toString.call(el.style),
		'[object CSSStyleDeclaration]',
	);
	assert.equal(
		Object.prototype.toString.call(doc.createTextNode('hi')),
		'[object Text]',
	);
	assert.equal(
		Object.prototype.toString.call(doc.createComment('c')),
		'[object Comment]',
	);
	assert.equal(
		Object.prototype.toString.call(doc.createDocumentFragment()),
		'[object DocumentFragment]',
	);
});
