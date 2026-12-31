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

test('dispatchEvent skips listenerless ancestors while preserving capture/target/bubble order', async () => {
	const { VirtualDocument, VirtualEvent } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('html');
	const body = doc.createElement('body');
	const mid = doc.createElement('div');
	const leaf = doc.createElement('span');
	mid.appendChild(leaf);
	body.appendChild(mid);
	root.appendChild(body);
	doc.appendChild(root);

	const log = [];
	body.addEventListener('ping', () => log.push('body:cap'), true);
	leaf.addEventListener('ping', () => log.push('leaf:at'));
	body.addEventListener('ping', () => log.push('body:bub'));

	leaf.dispatchEvent(new VirtualEvent('ping', { bubbles: true }));
	assert.deepEqual(log, ['body:cap', 'leaf:at', 'body:bub']);

	// Inline on* handler on an ancestor still fires during bubble phase.
	const inlineLog = [];
	mid.onclick = () => inlineLog.push('mid:onclick');
	leaf.dispatchEvent(new VirtualEvent('click', { bubbles: true }));
	assert.deepEqual(inlineLog, ['mid:onclick']);
});
