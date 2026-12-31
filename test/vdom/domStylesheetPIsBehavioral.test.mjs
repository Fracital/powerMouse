import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleStylesheetPIs() {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, 'src/inject/dom/stylesheetPIs.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-deferred',
				setup(build) {
					build.onResolve({ filter: /^\.\/deferred$/ }, () => ({
						path: 'stub-deferred',
						namespace: 'stub-deferred',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-deferred' }, () => ({
						contents: `
							export const calls = [];
							export const settled = [];
							export function deferred(name) {
								return (client, natives) => {
									calls.push({ name, client, natives });
									return {
										pageOf: (pi) => pi._data,
										settle: (pi, data, flag) => settled.push({ pi, data, flag }),
									};
								};
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('stylesheetPIs detects xml-stylesheet PIs, caches per client, and lands fragments', async () => {
	const saved = {
		CharacterData: globalThis.CharacterData,
		Node: globalThis.Node,
		Document: globalThis.Document,
	};

	class FakeNode {
		constructor(nodeType, nodeName = '', childNodes = []) {
			this._nodeType = nodeType;
			this._nodeName = nodeName;
			this._parentNode = null;
			this._childNodes = childNodes;
		}
		get nodeType() {
			return this._nodeType;
		}
		get nodeName() {
			return this._nodeName;
		}
		get parentNode() {
			return this._parentNode;
		}
		get childNodes() {
			return this._childNodes;
		}
	}
	class FakeCharacterData extends FakeNode {
		constructor(nodeType, nodeName, data) {
			super(nodeType, nodeName);
			this._data = data;
		}
		get data() {
			return this._data;
		}
		set data(v) {
			this._data = v;
		}
	}
	class FakeDocument extends FakeNode {
		createProcessingInstruction(target, data) {
			return new FakeCharacterData(7, target, data);
		}
	}

	globalThis.Node = FakeNode;
	globalThis.CharacterData = FakeCharacterData;
	globalThis.Document = FakeDocument;

	try {
		const mod = await bundleStylesheetPIs();
		const sheetPI = new FakeCharacterData(
			7,
			'xml-stylesheet',
			'href="a.xsl" type="text/xsl"',
		);
		const otherPI = new FakeCharacterData(7, 'xml-other', 'x="1"');
		const div = new FakeNode(1, 'DIV');

		assert.equal(mod.isStylesheetPI(null), false);
		assert.equal(mod.isStylesheetPI('text'), false);
		assert.equal(mod.isStylesheetPI(div), false);
		assert.equal(mod.isStylesheetPI(otherPI), false);
		assert.equal(mod.isStylesheetPI(sheetPI), true);

		const client = {};
		const c1 = mod.stylesheetPIs(client);
		const c2 = mod.stylesheetPIs(client);
		assert.equal(c1, c2);

		// Landing a single stylesheet PI invokes settle once with pageOf data and true.
		const settled = [];
		c1.settle = (pi, data, flag) => settled.push({ pi, data, flag });
		mod.landStylesheetPIs(client, otherPI);
		assert.equal(settled.length, 0);

		mod.landStylesheetPIs(client, sheetPI);
		assert.equal(settled.length, 1);
		assert.equal(settled[0].pi, sheetPI);
		assert.equal(settled[0].data, 'href="a.xsl" type="text/xsl"');
		assert.equal(settled[0].flag, true);

		// Empty fragment does nothing.
		mod.landStylesheetPIs(client, new FakeNode(11, '#document-fragment', []));
		assert.equal(settled.length, 1);

		// Single-child fragment routes child.
		const pi2 = new FakeCharacterData(7, 'xml-stylesheet', 'href="b.xsl"');
		mod.landStylesheetPIs(
			client,
			new FakeNode(11, '#document-fragment', [pi2]),
		);
		assert.equal(settled.length, 2);
		assert.equal(settled[1].pi, pi2);

		// Multi-child fragment routes only stylesheet PIs.
		const pi3 = new FakeCharacterData(7, 'xml-stylesheet', 'href="c.xsl"');
		mod.landStylesheetPIs(
			client,
			new FakeNode(11, '#document-fragment', [div, otherPI, pi3]),
		);
		assert.equal(settled.length, 3);
		assert.equal(settled[2].pi, pi3);
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete globalThis[k];
			else globalThis[k] = v;
		}
	}
});
