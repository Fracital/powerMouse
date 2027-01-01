import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('HTMLSlotElement.assign removes reassigned nodes from their previous manual slot', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	let id = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, id++);

	const host = el('div');
	const sr = host.attachShadow({ mode: 'open', slotAssignment: 'manual' });
	const s1 = el('slot');
	const s2 = el('slot');
	sr.appendChild(s1);
	sr.appendChild(s2);

	const c1 = el('span');
	c1.id = 'c1';
	const c2 = el('span');
	c2.id = 'c2';
	host.appendChild(c1);
	host.appendChild(c2);

	const slotChanges = [];
	s1.addEventListener('slotchange', () => slotChanges.push('s1'));
	s2.addEventListener('slotchange', () => slotChanges.push('s2'));

	s1.assign(c1, c2);
	assert.deepEqual(
		s1.assignedElements().map((e) => e.id),
		['c1', 'c2'],
	);
	assert.deepEqual(
		s2.assignedElements().map((e) => e.id),
		[],
	);

	// Reassigning c2 to s2 must detach it from s1.
	s2.assign(c2);
	assert.deepEqual(
		s1.assignedElements().map((e) => e.id),
		['c1'],
	);
	assert.deepEqual(
		s2.assignedElements().map((e) => e.id),
		['c2'],
	);

	// Dropping c1 from s1 clears its mapping so assigning it back later is clean.
	s1.assign();
	assert.deepEqual(s1.assignedElements(), []);
	s2.assign(c1, c2);
	assert.deepEqual(
		s1.assignedElements().map((e) => e.id),
		[],
	);
	assert.deepEqual(
		s2.assignedElements().map((e) => e.id),
		['c1', 'c2'],
	);

	await new Promise((resolve) => queueMicrotask(resolve));
	assert.ok(slotChanges.includes('s1'));
	assert.ok(slotChanges.includes('s2'));
});
