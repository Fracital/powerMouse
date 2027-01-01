import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadVdom() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w1022-beh-'));
	const out = path.join(dir, 'VirtualDOM.mjs');
	await build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return { dir, mod };
}

test('parseHTMLInto uses _appendParsedChild and skips detached registration', () => {
	const src = readFileSync('src/vdom/VirtualDOM.ts', 'utf8');
	assert.ok(src.includes('_appendParsedChild(child: VirtualNode'));
	assert.ok(src.includes('nextTarget._appendParsedChild(el, elDoc);'));
	assert.ok(src.includes('target._appendParsedChild(el, elDoc);'));
	assert.ok(src.includes('const skipDetached = true;'));
});

test('detached and connected innerHTML preserve tree, template, getNodeById, and cross-doc guards', async () => {
	const { dir, mod } = await loadVdom();
	try {
		const doc = new mod.VirtualDocument();
		doc.url = 'https://a.example/';
		const detached = doc.createElement('div');
		const cards = Array.from(
			{ length: 40 },
			(_, i) =>
				`<section class="card" data-i="${i}"><h2 id="h${i}">T${i}</h2><p>Body ${i}</p></section>`,
		).join('');
		detached.innerHTML = `${cards}<template id="tpl"><span>inert</span></template>`;

		assert.equal(detached.children.length, 41);
		const lastH2 = detached.querySelector('#h39');
		assert.ok(lastH2);
		assert.equal(lastH2.textContent, 'T39');
		assert.equal(doc.getNodeById(lastH2.nodeId), lastH2);

		const tpl = detached.querySelector('#tpl');
		assert.ok(tpl);
		assert.equal(tpl.content.children.length, 1);
		assert.equal(tpl.content.children[0].textContent, 'inert');

		const rootHtml = doc.createElement('html');
		const body = doc.createElement('body');
		rootHtml.appendChild(body);
		doc.appendChild(rootHtml);
		body.innerHTML = cards;
		assert.equal(body.children.length, 40);
		assert.equal(doc.getElementById('h0')?.textContent, 'T0');
		assert.equal(doc.getElementById('h39')?.textContent, 'T39');

		const otherDoc = new mod.VirtualDocument();
		otherDoc.url = 'https://b.example/';
		const foreign = otherDoc.createElement('div');
		assert.throws(
			() => body.appendChild(foreign),
			/Cross-document node access denied/,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
