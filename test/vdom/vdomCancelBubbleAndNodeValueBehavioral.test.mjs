import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument, VirtualEvent } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('cancelBubble set before dispatchEvent prevents propagation and non-character nodes report null nodeValue', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const parent = doc.createElement('div');
	const child = doc.createElement('span');
	parent.appendChild(child);

	const log = [];
	parent.addEventListener('ping', () => log.push('parent'));
	child.addEventListener('ping', () => log.push('child'));

	const ev = new VirtualEvent('ping', { bubbles: true });
	ev.cancelBubble = true;
	child.dispatchEvent(ev);
	assert.deepEqual(log, []);
	// Dispatch resets stop-propagation flag on exit so a second dispatch runs normally.
	child.dispatchEvent(ev);
	assert.deepEqual(log, ['child', 'parent']);

	// Non-CharacterData nodes return null for nodeValue and ignore writes.
	const frag = doc.createDocumentFragment();
	assert.equal(parent.nodeValue, null);
	assert.equal(doc.nodeValue, null);
	assert.equal(frag.nodeValue, null);
	parent.nodeValue = 'ignored';
	assert.equal(parent.nodeValue, null);

	// Text and Comment nodes keep their string nodeValue.
	const text = doc.createTextNode('hi');
	const comment = doc.createComment('note');
	assert.equal(text.nodeValue, 'hi');
	assert.equal(comment.nodeValue, 'note');
});
