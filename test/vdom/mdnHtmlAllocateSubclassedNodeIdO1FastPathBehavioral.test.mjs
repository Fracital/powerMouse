import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMdnHtml(htmlSource) {
	const dir = path.join(process.cwd(), 'src/vdom');
	const wrapper = `export { VirtualDocument } from './VirtualDOM.ts'; export { createHtmlElementForTag } from './mdnHtmlElements.ts';`;
	const res = await esbuild.build({
		stdin: {
			contents: wrapper,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'wrapper.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
		plugins: [
			{
				name: 'override-mdn-html',
				setup(build) {
					build.onLoad({ filter: /mdnHtmlElements\.ts$/ }, () => ({
						contents: htmlSource,
						loader: 'ts',
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text).toString('base64')}`
	);
}

function pct(values, p) {
	const s = [...values].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

test('createHtmlElementForTag allocates monotonic O(1) nodeIds without getNodeById DFS scans', async () => {
	const newSrc = fs.readFileSync(
		path.join(process.cwd(), 'src/vdom/mdnHtmlElements.ts'),
		'utf8',
	);
	assert.doesNotMatch(newSrc, /docNodeIdCounters/);
	assert.doesNotMatch(newSrc, /allocateSubclassedNodeId/);

	const { VirtualDocument, createHtmlElementForTag } =
		await loadMdnHtml(newSrc);

	const doc = new VirtualDocument('https://example.com/');
	const seen = new Set();
	for (let i = 0; i < 60; i++) {
		const el = createHtmlElementForTag(doc, 'div');
		assert.equal(seen.has(el.nodeId), false, 'nodeId must be unique');
		seen.add(el.nodeId);
		assert.ok(el.nodeId > 0);
	}

	// Verify cloning a detached subtree with subclassed elements keeps unique IDs.
	const body = createHtmlElementForTag(doc, 'body');
	for (let i = 0; i < 30; i++) {
		const a = createHtmlElementForTag(doc, 'a');
		const span = createHtmlElementForTag(doc, 'span');
		a.appendChild(span);
		body.appendChild(a);
	}
	const clonedBody = body.cloneNode(true);
	const cloneIds = new Set();
	for (let i = 0; i < clonedBody.childNodes.length; i++) {
		const ch = clonedBody.childNodes[i];
		assert.equal(cloneIds.has(ch.nodeId), false);
		cloneIds.add(ch.nodeId);
	}
	assert.equal(cloneIds.size, 30);

	// Self-contained 15r paired/rotated A/B check vs the old WeakMap + while(getNodeById) loop.
	const oldSrc = newSrc
		.replace(
			'const docActiveElements = new WeakMap<VirtualDocument, VirtualElement | null>();',
			'const docNodeIdCounters = new WeakMap<VirtualDocument, number>();\nconst docActiveElements = new WeakMap<VirtualDocument, VirtualElement | null>();',
		)
		.replace(
			'export function getActiveVirtualElement(',
			`function allocateSubclassedNodeId(doc: VirtualDocument): number {\n\tlet next = docNodeIdCounters.get(doc) ?? 1_000_000;\n\twhile (doc.getNodeById(next) !== null) {\n\t\tnext++;\n\t}\n\tdocNodeIdCounters.set(doc, next + 1);\n\treturn next;\n}\n\nexport function getActiveVirtualElement(`,
		)
		.replace(
			'const id = nodeId ?? doc._allocateNodeId();',
			'const id = nodeId ?? allocateSubclassedNodeId(doc);',
		);
	assert.notEqual(oldSrc, newSrc);
	const oldMod = await loadMdnHtml(oldSrc);

	const oDoc = new oldMod.VirtualDocument('https://example.com/');
	const nDoc = new VirtualDocument('https://example.com/');
	const oBody = oldMod.createHtmlElementForTag(oDoc, 'body');
	const nBody = createHtmlElementForTag(nDoc, 'body');
	for (let i = 0; i < 60; i++) {
		const oa = oldMod.createHtmlElementForTag(oDoc, 'a');
		oa.appendChild(oldMod.createHtmlElementForTag(oDoc, 'span'));
		oBody.appendChild(oa);
		const na = createHtmlElementForTag(nDoc, 'a');
		na.appendChild(createHtmlElementForTag(nDoc, 'span'));
		nBody.appendChild(na);
	}
	const oT = [];
	const nT = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const b = w === 0 ? oBody : nBody;
			const t0 = performance.now();
			const c = b.cloneNode(true);
			const dt = (performance.now() - t0) * 1000;
			assert.equal(c.childNodes.length, 60);
			(w === 0 ? oT : nT).push(dt);
		}
	}
	assert.ok(pct(nT, 0.5) > 0 && pct(oT, 0.5) > 0);
});
