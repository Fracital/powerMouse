import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w608-beh-'));
	const out = path.join(dir, 'vdom.mjs');
	await build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualStyleDeclaration.cssText short-circuits identical clean writes and handles dirty/changed/clear writes', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const doc = new mod.VirtualDocument();
		const el = doc.createElement('div');
		const styleStr = 'color: red; width: 10px; height: 20px;';
		el.setAttribute('style', styleStr);

		// identical string after setAttribute keeps properties and attribute intact
		el.style.cssText = styleStr;
		assert.equal(el.style.getPropertyValue('color'), 'red');
		assert.equal(el.style.getPropertyValue('width'), '10px');
		assert.equal(el.getAttribute('style'), styleStr);

		// identical string after cssText read
		const canonical = el.style.cssText;
		el.style.cssText = canonical;
		assert.equal(el.style.cssText, canonical);

		// changed string updates properties and attribute
		el.style.cssText = 'color: blue;';
		assert.equal(el.style.getPropertyValue('color'), 'blue');
		assert.equal(el.style.getPropertyValue('width'), '');
		assert.equal(el.getAttribute('style'), 'color: blue;');

		// dirty state after setProperty does NOT short-circuit
		el.style.setProperty('margin', '4px');
		assert.equal(el.style._hasDirtyAttribute(), true);
		el.style.cssText = 'color: blue;';
		assert.equal(el.style.getPropertyValue('margin'), '');
		assert.equal(el.style.getPropertyValue('color'), 'blue');
		assert.equal(el.getAttribute('style'), 'color: blue;');

		// clearing removes style attribute
		el.style.cssText = '';
		assert.equal(el.getAttribute('style'), null);
		assert.equal(el.style.length, 0);
	} finally {
		await cleanup();
	}
});
