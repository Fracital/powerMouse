import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: [
				"export { VirtualDocument } from './src/vdom/VirtualDOM.ts';",
				"export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';",
			].join('\n'),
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

test('HTMLSlotElement.assign throws NotAllowedError for named shadow roots or non-host children', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	let id = 1;
	const el = (tag) => createHtmlElementForTag(doc, tag, id++);

	// slotAssignment: "named" shadow root -> NotAllowedError.
	const namedHost = el('div');
	const namedSr = namedHost.attachShadow({
		mode: 'open',
		slotAssignment: 'named',
	});
	const namedSlot = el('slot');
	namedSr.appendChild(namedSlot);
	const child = el('span');
	namedHost.appendChild(child);
	assert.throws(
		() => namedSlot.assign(child),
		(err) => err?.name === 'NotAllowedError',
	);

	// slotAssignment: "manual" shadow root with non-child node -> NotAllowedError.
	const manualHost = el('div');
	const manualSr = manualHost.attachShadow({
		mode: 'open',
		slotAssignment: 'manual',
	});
	const manualSlot = el('slot');
	manualSr.appendChild(manualSlot);
	const outsider = el('span');
	assert.throws(
		() => manualSlot.assign(outsider),
		(err) => err?.name === 'NotAllowedError',
	);

	// Direct child of manual host succeeds.
	manualHost.appendChild(outsider);
	assert.doesNotThrow(() => manualSlot.assign(outsider));
	assert.deepEqual(manualSlot.assignedElements(), [outsider]);
});
