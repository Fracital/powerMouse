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

function makeCardHtml(n = 40) {
	let html = '';
	for (let i = 0; i < n; i++) {
		html += `<div class="card" id="c${i}"><span>Item ${i}</span><a href="/x/${i}">Go</a></div>`;
	}
	return html;
}

function buildHost(mod) {
	const doc = new mod.VirtualDocument('https://example.com/');
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	const host = doc.createElement('main');
	body.appendChild(host);
	html.appendChild(body);
	doc.appendChild(html);
	return { doc, host };
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

test('innerHTML on connected host skips detached register for newly parsed nodes with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/VirtualDOM.ts'),
		'utf8',
	);
	assert.match(newSrc, /parseHTMLFragment\(str, doc, ctxNs, undefined, true\)/);
	assert.match(newSrc, /skipDetachedRegister\?: boolean/);

	const oldSrc = newSrc
		.replace(
			/fragment = parseHTMLFragment\(str, doc, ctxNs, undefined, true\);/,
			'fragment = parseHTMLFragment(str, doc, ctxNs);',
		)
		.replace(
			/const skipDetached = skipDetachedRegister \?\? container\.isConnected;/,
			'const skipDetached = container.isConnected;',
		);
	assert.notEqual(oldSrc, newSrc);

	const newMod = await loadVdom(newSrc);
	const oldMod = await loadVdom(oldSrc);
	const markup = makeCardHtml(40);

	const n = buildHost(newMod);
	const o = buildHost(oldMod);

	n.host.innerHTML = markup;
	o.host.innerHTML = markup;

	assert.equal(n.host.innerHTML, o.host.innerHTML);
	assert.equal(n.doc.getElementById('c20')?.tagName, 'DIV');
	assert.equal(
		n.doc.getElementById('c20')?.textContent,
		o.doc.getElementById('c20')?.textContent,
	);
	assert.equal(n.doc.detachedNodesById.size, 0);
	assert.equal(n.doc._skipDetachedRegister, false);

	// 15-round paired rotated A/B check
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const ctx = w === 0 ? o : n;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < 40; i++) {
				ctx.host.innerHTML = markup;
				acc += ctx.doc.getElementById('c20') ? 1 : 0;
			}
			const dt = ((performance.now() - t0) * 1000) / 40;
			assert.equal(acc, 40);
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});
