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

test('host.focus() delegates focus when shadowRoot.delegatesFocus is true', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	doc._onElementCreated = null;
	const host = createHtmlElementForTag(doc, 'div');
	const sr = host.attachShadow({ mode: 'open', delegatesFocus: true });
	const label = createHtmlElementForTag(doc, 'span');
	const input = createHtmlElementForTag(doc, 'input');
	const button = createHtmlElementForTag(doc, 'button');
	sr.appendChild(label);
	sr.appendChild(input);
	sr.appendChild(button);
	doc.appendChild(host);

	host.focus();
	assert.equal(sr.activeElement, input);
	assert.equal(doc.activeElement, host);

	// Closed shadow root with delegatesFocus also delegates focus.
	const closedHost = createHtmlElementForTag(doc, 'div');
	const closedSr = closedHost.attachShadow({
		mode: 'closed',
		delegatesFocus: true,
	});
	const btn = createHtmlElementForTag(doc, 'button');
	closedSr.appendChild(btn);
	host.appendChild(closedHost);

	closedHost.focus();
	assert.equal(closedSr.activeElement, btn);
	assert.equal(doc.activeElement, closedHost);
});
