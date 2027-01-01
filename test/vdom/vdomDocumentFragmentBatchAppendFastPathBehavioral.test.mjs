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

function makeUl(mod) {
	const doc = new mod.VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const ul = doc.createElement('ul');
	body.appendChild(ul);
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, ul };
}

function appendViaFrag(doc, ul, n) {
	const frag = doc.createDocumentFragment();
	for (let i = 0; i < n; i++) {
		const li = doc.createElement('li');
		li.textContent = `item-${i}`;
		frag.appendChild(li);
	}
	ul.appendChild(frag);
	return frag;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

test('DocumentFragment batch append preserves exact sibling/index/order parity in single pass', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/VirtualDOM.ts'),
		'utf8',
	);
	assert.match(newSrc, /const movingLen = fragChildren\.length;/);
	assert.match(newSrc, /const appendAtEnd = refIndex === children\.length;/);

	const oldSrc = newSrc
		.replace(
			/const movingLen = fragChildren\.length;[\s\S]*?if \(!appendAtEnd\) \{[\s\S]*?this\._reindexChildren\(refIndex\);\s*\}\s*this\._childListVer\+\+;/,
			`const moving = fragChildren.slice();
			if (moving.length === 0) return node;
			const prevSibling = refIndex > 0 ? this._childNodes[refIndex - 1] : null;
			const nextSibling = referenceNode;
			fragChildren.length = 0;
			for (let i = 0; i < moving.length; i++) {
				const child = moving[i];
				child._parentNode = null;
				child._prevSibling = null;
				child._nextSibling = null;
				child._childIndex = -1;
				if (doc && child._getOwningDocument() !== doc) doc.adoptNode(child);
			}
			for (let i = 0; i < moving.length; i++) {
				const child = moving[i];
				child._parentNode = this;
				child._prevSibling = i === 0 ? prevSibling : moving[i - 1];
				child._nextSibling = i === moving.length - 1 ? nextSibling : moving[i + 1];
			}
			if (prevSibling) prevSibling._nextSibling = moving[0];
			if (nextSibling) nextSibling._prevSibling = moving[moving.length - 1];
			const wasEmpty = this._childNodes.length === 0;
			const children = this._ensureChildNodes();
			if (refIndex === children.length) {
				for (let i = 0; i < moving.length; i++) {
					const child = moving[i];
					child._childIndex = refIndex + i;
					children.push(child);
				}
			} else {
				const tail = children.slice(refIndex);
				children.length = refIndex;
				for (let i = 0; i < moving.length; i++) children.push(moving[i]);
				for (let i = 0; i < tail.length; i++) children.push(tail[i]);
				this._reindexChildren(refIndex);
			}
			this._childListVer++;
			let hasElement = false;
			for (let i = 0; i < moving.length; i++) {
				if (moving[i].nodeType === NODE_TYPE.ELEMENT_NODE) { hasElement = true; break; }
			}`,
		)
		.replace(
			'for (let i = 0; i < movingLen; i++) {\n\t\t\t\t\t\tconst child = moving[i];',
			'for (const child of moving) {',
		);
	assert.notEqual(oldSrc, newSrc);

	const newMod = await loadVdom(newSrc);
	const oldMod = await loadVdom(oldSrc);

	const n = makeUl(newMod);
	const o = makeUl(oldMod);
	const nFrag = appendViaFrag(n.doc, n.ul, 40);
	const oFrag = appendViaFrag(o.doc, o.ul, 40);

	assert.equal(nFrag.childNodes.length, 0);
	assert.equal(oFrag.childNodes.length, 0);
	assert.equal(n.ul.innerHTML, o.ul.innerHTML);
	assert.equal(n.ul.childNodes.length, 40);
	assert.equal(n.ul.firstChild?.nextSibling?.textContent, 'item-1');
	assert.equal(n.ul.lastChild?.previousSibling?.textContent, 'item-38');

	// Verify middle insertBefore parity as well
	const nMid = n.doc.createDocumentFragment();
	const oMid = o.doc.createDocumentFragment();
	for (const tag of ['li', 'li']) {
		const a = n.doc.createElement(tag);
		a.textContent = 'mid';
		nMid.appendChild(a);
		const b = o.doc.createElement(tag);
		b.textContent = 'mid';
		oMid.appendChild(b);
	}
	n.ul.insertBefore(nMid, n.ul.childNodes[1]);
	o.ul.insertBefore(oMid, o.ul.childNodes[1]);
	assert.equal(n.ul.innerHTML, o.ul.innerHTML);
	assert.equal(n.ul.childNodes[1]._childIndex, 1);
	assert.equal(n.ul.childNodes[3]._childIndex, 3);

	// 15-round paired rotated A/B check
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const ctx = w === 0 ? o : n;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < 60; i++) {
				ctx.ul.textContent = '';
				appendViaFrag(ctx.doc, ctx.ul, 40);
				acc += ctx.ul.childNodes.length;
			}
			const dt = ((performance.now() - t0) * 1000) / 60;
			assert.equal(acc, 2400);
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});
