import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { VirtualCSS } from './src/vdom/mdnCssomObservers.ts';
				export { resumeHeap } from './src/vdom/HeapSuspend.ts';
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

test('VirtualDocument createElement/createElementNS reject invalid names and detached outerHTML/insertAdjacentHTML are safe', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();

	for (const bad of ['', '1div', 'a b', 'div>span', '-x']) {
		assert.throws(
			() => {
				doc.createElement(bad);
			},
			{ name: 'InvalidCharacterError' },
			`createElement(${JSON.stringify(bad)})`,
		);
	}

	for (const bad of ['', '1svg', 'a b']) {
		assert.throws(
			() => {
				doc.createElementNS('http://www.w3.org/2000/svg', bad);
			},
			{ name: 'InvalidCharacterError' },
			`createElementNS(${JSON.stringify(bad)})`,
		);
	}

	const el = doc.createElement('div');
	el.outerHTML = '<span>ignored</span>';
	assert.equal(el.parentNode, null);
	assert.equal(el.localName, 'div');

	el.insertAdjacentHTML('beforebegin', '<b>ignored</b>');
	el.insertAdjacentHTML('afterend', '<i>ignored</i>');
	assert.equal(el.childNodes.length, 0);

	assert.throws(
		() => {
			el.insertAdjacentHTML('bogus', '<b>x</b>');
		},
		{ name: 'SyntaxError' },
	);

	el.insertAdjacentHTML('beforeend', '<span>ok</span>');
	assert.equal(el.childNodes.length, 1);
	assert.equal(el.firstChild.localName, 'span');
});

test('VirtualCSS.escape handles NUL, lone dash, leading digits, and punctuation', async () => {
	const { VirtualCSS } = await loadModules();
	assert.equal(VirtualCSS.escape('\0'), '\uFFFD');
	assert.equal(VirtualCSS.escape('-'), '\\-');
	assert.equal(VirtualCSS.escape('0a'), '\\30 a');
	assert.equal(VirtualCSS.escape('-1b'), '-\\31 b');
	assert.equal(VirtualCSS.escape('a.b:c'), 'a\\.b\\:c');
	assert.equal(VirtualCSS.escape('a\u007fb'), 'a\\7f b');
});

test('resumeHeap handles malformed bigint, Date, and RegExp snapshot entries', async () => {
	const { VirtualDocument, resumeHeap } = await loadModules();
	const doc = new VirtualDocument();
	const globalObj = {};
	const heap = {
		version: 1,
		globals: {
			badBig: { $tag: 'bigint', v: 'not-a-bigint' },
			goodBig: { $tag: 'bigint', v: '12345678901234567890' },
			badDate: { $tag: 'ref', id: 0 },
			badRegex: { $tag: 'ref', id: 1 },
			badFlags: { $tag: 'ref', id: 2 },
		},
		objects: [
			{ k: 'date', ms: Number.NaN },
			{ k: 'regexp', source: '[unterminated', flags: 'g' },
			{ k: 'regexp', source: 'abc', flags: 'zzz' },
		],
		fnSources: {},
		domListeners: [],
		timers: [],
	};
	resumeHeap({
		heap,
		globalObject: globalObj,
		document: doc,
		evalInRealm: (code) => {
			// Minimal realm eval stub using host intrinsics.
			new Function(code)();
		},
	});
	assert.equal(globalObj.badBig, 0n);
	assert.equal(globalObj.goodBig, 12345678901234567890n);
	assert.ok(globalObj.badDate instanceof Date);
	assert.ok(Number.isNaN(globalObj.badDate.getTime()));
	assert.ok(globalObj.badRegex instanceof RegExp);
	assert.equal(globalObj.badRegex.source, '(?:)');
	assert.ok(globalObj.badFlags instanceof RegExp);
	assert.equal(globalObj.badFlags.source, '(?:)');
});
