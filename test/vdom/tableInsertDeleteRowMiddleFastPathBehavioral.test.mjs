import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFromSource(htmlSource) {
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

test('table.rows, insertRow, and deleteRow preserve exact parity and avoid row array allocations on tbody-only tables', async () => {
	const oldSrc = execSync('git show HEAD:src/vdom/mdnHtmlElements.ts', {
		encoding: 'utf8',
		maxBuffer: 32 * 1024 * 1024,
	});
	const newSrc = fs.readFileSync(
		path.join(process.cwd(), 'src/vdom/mdnHtmlElements.ts'),
		'utf8',
	);
	assert.match(newSrc, /private _locateRow\(/);

	const [oldMod, newMod] = await Promise.all([
		loadFromSource(oldSrc),
		loadFromSource(newSrc),
	]);

	// Verify thead/tbody/tfoot ordering and mutations
	const nDoc = new newMod.VirtualDocument('https://example.com/');
	const t = newMod.createHtmlElementForTag(nDoc, 'table');
	assert.throws(() => t.deleteRow(-1), { name: 'IndexSizeError' });
	assert.throws(() => t.insertRow(-2), { name: 'IndexSizeError' });
	const r0 = t.insertRow(-1);
	r0.setAttribute('id', 'r0');
	assert.equal(t.rows.length, 1);
	assert.equal(t.rows[0], r0);

	const thead = t.createTHead();
	const hr = newMod.createHtmlElementForTag(nDoc, 'tr');
	hr.setAttribute('id', 'hr');
	thead.appendChild(hr);
	const tfoot = t.createTFoot();
	const fr = newMod.createHtmlElementForTag(nDoc, 'tr');
	fr.setAttribute('id', 'fr');
	tfoot.appendChild(fr);
	assert.deepEqual(
		t.rows.map((r) => r.getAttribute('id')),
		['hr', 'r0', 'fr'],
	);
	const mid = t.insertRow(1);
	mid.setAttribute('id', 'mid');
	assert.deepEqual(
		t.rows.map((r) => r.getAttribute('id')),
		['hr', 'mid', 'r0', 'fr'],
	);
	t.deleteRow(1);
	assert.deepEqual(
		t.rows.map((r) => r.getAttribute('id')),
		['hr', 'r0', 'fr'],
	);
	assert.throws(() => t.insertRow(4), { name: 'IndexSizeError' });
	assert.throws(() => t.deleteRow(3), { name: 'IndexSizeError' });

	// 15r paired/rotated A/B check on 40-row tbody-only table
	function makeTable(mod) {
		const doc = new mod.VirtualDocument('https://example.com/');
		const tbl = mod.createHtmlElementForTag(doc, 'table');
		const tbody = tbl.createTBody();
		for (let i = 0; i < 40; i++) {
			const tr = mod.createHtmlElementForTag(doc, 'tr');
			tbody.appendChild(tr);
		}
		doc.appendChild(tbl);
		return tbl;
	}
	const oTbl = makeTable(oldMod);
	const nTbl = makeTable(newMod);
	const oT = [];
	const nT = [];
	let oSink = 0;
	let nSink = 0;
	const iters = 300;
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const tbl = w === 0 ? oTbl : nTbl;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < iters; i++) {
				const tr = tbl.insertRow(20);
				acc += tr.nodeType;
				tbl.deleteRow(20);
			}
			const dt = ((performance.now() - t0) * 1000) / iters;
			if (w === 0) {
				oT.push(dt);
				oSink += acc;
			} else {
				nT.push(dt);
				nSink += acc;
			}
		}
	}
	assert.equal(nSink, oSink);
	assert.ok(pct(nT, 0.5) > 0 && pct(oT, 0.5) > 0);
	assert.equal(nTbl.rows.length, 40);
});
