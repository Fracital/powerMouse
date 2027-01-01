import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadVirtualDOM() {
	const res = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('VirtualDOM covers parseHTMLDocument, classList, event capture/bubble stopImmediatePropagation, style priority, and serializeNode', async () => {
	const { parseHTMLDocument, serializeNode, VirtualEvent } =
		await loadVirtualDOM();
	const doc = parseHTMLDocument(
		'<!doctype html><html><body><div id="parent"><button id="btn" class="a b">Go</button></div></body></html>',
	);

	const parent = doc.getElementById('parent');
	const btn = doc.getElementById('btn');
	assert.ok(parent !== null);
	assert.ok(btn !== null);

	// classList toggle and replace.
	assert.equal(btn.classList.toggle('c'), true);
	assert.equal(btn.classList.contains('c'), true);
	assert.equal(btn.classList.toggle('a'), false);
	assert.equal(btn.classList.contains('a'), false);
	assert.equal(btn.classList.replace('b', 'd'), true);
	assert.equal(btn.className, 'd c');

	// Event capture -> target -> stopImmediatePropagation halting remaining listeners and bubble.
	const log = [];
	parent.addEventListener('click', () => log.push('parent-capture'), {
		capture: true,
	});
	btn.addEventListener('click', (ev) => {
		log.push('btn-target-1');
		ev.stopImmediatePropagation();
	});
	btn.addEventListener('click', () => log.push('btn-target-2'));
	parent.addEventListener('click', () => log.push('parent-bubble'));

	const ev = new VirtualEvent('click', { bubbles: true, cancelable: true });
	btn.dispatchEvent(ev);
	assert.deepEqual(log, ['parent-capture', 'btn-target-1']);

	// Inline style setProperty priority and removeProperty.
	btn.style.setProperty('color', 'red', 'important');
	assert.equal(btn.style.getPropertyValue('color'), 'red');
	assert.equal(btn.style.getPropertyPriority('color'), 'important');
	btn.style.setProperty('margin', '4px');
	assert.equal(btn.style.removeProperty('color'), 'red');
	assert.equal(btn.style.getPropertyValue('color'), '');
	assert.equal(btn.style.getPropertyPriority('color'), '');

	// serializeNode outputs updated markup.
	const html = serializeNode(parent);
	assert.match(html, /id="parent"/);
	assert.match(html, /id="btn"/);
	assert.match(html, /class="d c"/);
	assert.match(html, /margin:\s*4px/);
	assert.doesNotMatch(html, /color:\s*red/);
});
