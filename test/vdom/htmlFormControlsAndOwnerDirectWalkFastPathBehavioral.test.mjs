import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadVdom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('form.elements and disconnected form= association preserve exact tree order and exclusions', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument({ url: 'https://example.com/' });
	const make = (tag) => createHtmlElementForTag(doc, tag);

	const wrap = make('div');
	const form = make('form');
	form.id = 'f1';

	const i1 = make('input');
	i1.name = 'a';
	const img = make('input');
	img.type = 'image';
	img.name = 'img';
	const sel = make('select');
	sel.name = 's';
	const ta = make('textarea');
	ta.name = 't';
	const btn = make('button');
	btn.name = 'b';
	const other = make('input');
	other.name = 'other';
	other.setAttribute('form', 'f2');

	form.appendChild(i1);
	form.appendChild(img);
	form.appendChild(sel);
	form.appendChild(ta);
	form.appendChild(btn);
	form.appendChild(other);

	const ext = make('input');
	ext.name = 'ext';
	ext.setAttribute('form', 'f1');

	wrap.appendChild(form);
	wrap.appendChild(ext);

	// Disconnected tree tests resolveFormOwner fallback walk.
	assert.deepEqual(
		Array.from(form.elements, (el) => el.name),
		['a', 's', 't', 'b', 'ext'],
	);
	assert.equal(form.elements.length, 5);
	assert.equal(ext.form, form);
	assert.equal(other.form, null);
});

test('direct stack walk beats walkElements array allocation on a 300-element form subtree', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadVdom();
	const doc = new VirtualDocument({ url: 'https://example.com/' });
	const make = (tag) => createHtmlElementForTag(doc, tag);

	const wrap = make('div');
	const form = make('form');
	form.id = 'bench-form';
	wrap.appendChild(form);
	for (let i = 0; i < 60; i++) {
		const row = make('div');
		const span = make('span');
		const inp = make('input');
		inp.name = `f${i}`;
		row.appendChild(span);
		row.appendChild(make('b'));
		row.appendChild(make('em'));
		row.appendChild(inp);
		form.appendChild(row);
	}

	const walkAlloc = (root, out = []) => {
		for (const c of root.childNodes) {
			if (c.nodeType === 1) {
				out.push(c);
				walkAlloc(c, out);
			}
		}
		return out;
	};
	const runAlloc = () => {
		let count = 0;
		for (const el of walkAlloc(wrap)) {
			if (el.localName === 'input') count++;
		}
		return count;
	};
	const runStack = () => {
		let count = 0;
		const stack = [wrap];
		while (stack.length > 0) {
			const node = stack.pop();
			if (node !== wrap && node.localName === 'input') count++;
			const children = node._childNodes;
			for (let i = children.length - 1; i >= 0; i--) {
				const child = children[i];
				if (child.nodeType === 1) stack.push(child);
			}
		}
		return count;
	};

	let sink = 0;
	for (let i = 0; i < 100; i++) {
		sink += runAlloc() + runStack() + form.elements.length;
	}
	const ta = [];
	const ts = [];
	const iters = 300;
	for (let r = 0; r < 15; r++) {
		const ma = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += runAlloc();
			return ((performance.now() - t0) * 1000) / iters;
		};
		const ms = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += runStack();
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			ta.push(ma());
			ts.push(ms());
		} else {
			ts.push(ms());
			ta.push(ma());
		}
	}
	ta.sort((a, b) => a - b);
	ts.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		ts[7] < ta[7],
		`expected stack walk p50 (${ts[7].toFixed(2)}us) < walkElements p50 (${ta[7].toFixed(2)}us)`,
	);
});
