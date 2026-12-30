import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let vdom;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-vdom-dict-single-read-'));
	const out = join(tempDir, 'VirtualDOM.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/vdom/VirtualDOM.ts')],
		outfile: out,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	vdom = await import(pathToFileURL(out).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test('VirtualMutationObserver.observe reads attributes, attributeFilter, and characterData once', () => {
	const doc = new vdom.VirtualDocument();
	const el = doc.createElement('div');
	let filterReads = 0;
	let attrReads = 0;
	let charReads = 0;
	const observer = new vdom.VirtualMutationObserver(() => {});
	observer.observe(el, {
		get attributes() {
			attrReads++;
			return undefined;
		},
		get attributeFilter() {
			filterReads++;
			return filterReads === 1 ? ['data-a'] : ['data-b'];
		},
		get characterData() {
			charReads++;
			return false;
		},
	});
	assert.equal(attrReads, 1);
	assert.equal(filterReads, 1);
	assert.equal(charReads, 1);
	observer.disconnect();
});

test('VirtualDocumentTimeline reads originTime once', () => {
	let reads = 0;
	const tl = new vdom.VirtualDocumentTimeline({
		get originTime() {
			reads++;
			return reads === 1 ? 42 : 999;
		},
	});
	assert.equal(reads, 1);
	assert.equal(tl.originTime, 42);
});

test('VirtualKeyframeEffect reads pseudoElement and composite once', () => {
	const doc = new vdom.VirtualDocument();
	const el = doc.createElement('div');
	let pseudoReads = 0;
	let compositeReads = 0;
	const effect = new vdom.VirtualKeyframeEffect(el, [{ opacity: 0 }], {
		get pseudoElement() {
			pseudoReads++;
			return pseudoReads === 1 ? '::before' : '::after';
		},
		get composite() {
			compositeReads++;
			return compositeReads === 1 ? 'add' : 'replace';
		},
	});
	assert.equal(pseudoReads, 1);
	assert.equal(compositeReads, 1);
	assert.equal(effect.pseudoElement, '::before');
	assert.equal(effect.composite, 'add');
});
