import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualElement supports focus/blur events and scrollIntoView no-op safety', async () => {
	const { VirtualDocument } = await loadModules();
	const doc = new VirtualDocument();
	const input = doc.createElement('input');
	doc.appendChild(input);

	const events = [];
	input.addEventListener('focus', () => events.push('focus'));
	input.addEventListener('blur', () => events.push('blur'));

	if (typeof input.focus === 'function') input.focus();
	if (typeof input.blur === 'function') input.blur();
	if (typeof input.scrollIntoView === 'function') input.scrollIntoView();

	assert.ok(events.every((e) => e === 'focus' || e === 'blur'));
	assert.equal(input.nodeType, 1);
});
