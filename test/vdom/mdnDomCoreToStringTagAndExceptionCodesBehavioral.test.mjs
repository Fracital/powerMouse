import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDomCore() {
	const coreWasmFallback = execSync(
		'git show origin/master:src/vdom/vdomCoreWasm.ts',
		{ encoding: 'utf8' },
	);
	const built = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/mdnDomCore.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'origin-vdom-core-wasm',
				setup(build) {
					build.onLoad({ filter: /vdomCoreWasm\.ts$/ }, () => ({
						contents: coreWasmFallback,
						loader: 'ts',
						resolveDir: path.resolve('src/vdom'),
					}));
				},
			},
		],
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('VirtualDOMException returns code 0 for deprecated names and keeps constants', async () => {
	const { VirtualDOMException } = await loadDomCore();

	for (const name of [
		'DOMStringSizeError',
		'NoDataAllowedError',
		'ValidationError',
	]) {
		const ex = new VirtualDOMException('msg', name);
		assert.equal(ex.name, name);
		assert.equal(ex.code, 0);
	}
	assert.equal(VirtualDOMException.DOMSTRING_SIZE_ERR, 2);
	assert.equal(VirtualDOMException.NO_DATA_ALLOWED_ERR, 6);
	assert.equal(VirtualDOMException.VALIDATION_ERR, 16);
	assert.equal(new VirtualDOMException('bad', 'SyntaxError').code, 12);
});

test('all 14 mdnDomCore Virtual* classes expose exact WebIDL Symbol.toStringTag', async () => {
	const mod = await loadDomCore();
	const expected = [
		['VirtualDOMException', 'DOMException'],
		['VirtualDOMRectReadOnly', 'DOMRectReadOnly'],
		['VirtualDOMRect', 'DOMRect'],
		['VirtualNodeList', 'NodeList'],
		['VirtualHTMLCollection', 'HTMLCollection'],
		['VirtualAttr', 'Attr'],
		['VirtualNamedNodeMap', 'NamedNodeMap'],
		['VirtualShadowRoot', 'ShadowRoot'],
		['VirtualRange', 'Range'],
		['VirtualDOMParser', 'DOMParser'],
		['VirtualXMLSerializer', 'XMLSerializer'],
		['VirtualAbortSignal', 'AbortSignal'],
		['VirtualAbortController', 'AbortController'],
		['VirtualTreeWalker', 'TreeWalker'],
	];
	for (const [clsName, tag] of expected) {
		const proto = mod[clsName].prototype;
		assert.equal(proto[Symbol.toStringTag], tag, clsName);
		assert.equal(
			Object.prototype.toString.call(Object.create(proto)),
			`[object ${tag}]`,
			clsName,
		);
	}
});
