import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadVdom(sourceOverride) {
	const dir = path.join(ROOT, 'src/vdom');
	const source =
		sourceOverride ?? fs.readFileSync(path.join(dir, 'VirtualDOM.ts'), 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: source,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'VirtualDOM.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

function buildTree(mod, n = 100) {
	const doc = new mod.VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const cards = [];
	for (let i = 0; i < n; i++) {
		const article = doc.createElement('article');
		article.setAttribute('class', i % 2 === 0 ? 'card' : 'card alt');
		article.setAttribute('id', `art-${i}`);
		const a = doc.createElement('a');
		a.setAttribute('href', `/item/${i}`);
		a.textContent = `link ${i}`;
		article.appendChild(a);
		body.appendChild(article);
		cards.push(article);
	}
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, body, cards };
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

test('selector result cache depMask skips unrelated class/id/attr invalidations with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/VirtualDOM.ts'),
		'utf8',
	);
	assert.match(newSrc, /function selectorDepMask\(/);
	assert.match(newSrc, /depMask: selectorDepMask\(parsed\)/);

	const { VirtualDocument } = await loadVdom(newSrc);
	const { doc, cards } = buildTree({ VirtualDocument }, 80);

	// Warm caches for attr, :has(), class, and id selectors
	const attrSel = 'a[href^="/item/1"]';
	const hasSel = 'article:has(a[href^="/item/1"])';
	const clsSel = 'article.active';
	const idSel = '#art-5 > a';

	assert.equal(doc.querySelectorAll(attrSel).length, 11);
	assert.equal(doc.querySelectorAll(hasSel).length, 11);
	assert.equal(doc.querySelectorAll(clsSel).length, 0);
	assert.equal(doc.querySelectorAll(idSel).length, 1);

	// Class mutation invalidates article.active, NOT attrSel / hasSel / idSel
	cards[0].setAttribute('class', 'card active');
	assert.equal(doc.querySelectorAll(clsSel).length, 1);
	assert.equal(doc.querySelectorAll(attrSel).length, 11);
	assert.equal(doc.querySelectorAll(hasSel).length, 11);
	assert.equal(doc.querySelectorAll(idSel).length, 1);

	// Id mutation invalidates #art-5 > a, NOT attrSel / hasSel / clsSel
	cards[5].setAttribute('id', 'renamed-5');
	assert.equal(doc.querySelectorAll(idSel).length, 0);
	assert.equal(doc.querySelectorAll(clsSel).length, 1);
	assert.equal(doc.querySelectorAll(attrSel).length, 11);
	assert.equal(doc.querySelectorAll(hasSel).length, 11);

	// Attr mutation invalidates attrSel / hasSel, NOT clsSel
	cards[20].firstChild.setAttribute('href', '/item/199');
	assert.equal(doc.querySelectorAll(attrSel).length, 12);
	assert.equal(doc.querySelectorAll(hasSel).length, 12);
	assert.equal(doc.querySelectorAll(clsSel).length, 1);

	// [class="..."] and [id="..."] attr selectors are invalidated by class/id changes
	assert.equal(doc.querySelectorAll('[class="card active"]').length, 1);
	cards[0].setAttribute('class', 'card');
	assert.equal(doc.querySelectorAll('[class="card active"]').length, 0);
	assert.equal(doc.querySelectorAll('[id="renamed-5"]').length, 1);
	cards[5].setAttribute('id', 'art-5');
	assert.equal(doc.querySelectorAll('[id="renamed-5"]').length, 0);

	// 15-round paired A/B check: class mutation + attr/has query with vs without depMask
	const oldSrc = newSrc.replace(
		/const hit = entries\.get\(sel\);\s+if \(\s+hit !== undefined &&\s+hit\.tagVer === cacheDoc\._tagCacheVersion &&\s+hit\.detVer === cacheDetVer &&\s+\(\(hit\.depMask & 1\) === 0 \|\|\s+hit\.classVer === cacheDoc\._classCacheVersion\) &&\s+\(\(hit\.depMask & 2\) === 0 \|\|\s+hit\.idVer === cacheDoc\._fragmentIdCacheVer\) &&\s+\(\(hit\.depMask & 4\) === 0 \|\|\s+hit\.attrVer === cacheDoc\._attrQueryVersion\)\s+\) \{\s+return hit\.result\.slice\(\);\s+\}/,
		`const hit = entries.get(sel);\n\t\t\t\tif (hit !== undefined && hit.tagVer === cacheDoc._tagCacheVersion && hit.detVer === cacheDetVer && hit.classVer === cacheDoc._classCacheVersion && hit.idVer === cacheDoc._fragmentIdCacheVer && hit.attrVer === cacheDoc._attrQueryVersion) return hit.result.slice();`,
	);
	assert.notEqual(oldSrc, newSrc);
	const oldMod = await loadVdom(oldSrc);
	const nTree = buildTree({ VirtualDocument }, 200);
	const oTree = buildTree(oldMod, 200);
	const oT = [];
	const nT = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const ctx = w === 0 ? oTree : nTree;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < 60; i++) {
				ctx.cards[0].setAttribute(
					'class',
					i % 2 === 0 ? 'card active' : 'card',
				);
				acc += ctx.doc.querySelectorAll(hasSel).length;
			}
			const dt = ((performance.now() - t0) * 1000) / 60;
			assert.equal(acc, 60 * 111);
			(w === 0 ? oT : nT).push(dt);
		}
	}
	assert.ok(median(nT) > 0 && median(oT) > 0);
});
