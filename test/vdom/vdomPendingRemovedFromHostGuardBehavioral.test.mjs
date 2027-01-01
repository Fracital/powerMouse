import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
	);
}

test('pendingRemovedFromHost skips tracking without a live mutation sink and tracks when attached', async () => {
	const { VirtualDocument } = await loadVDOM();

	// Headless document with no mutation sink must not retain removed subtrees.
	const headless = new VirtualDocument('https://example.com/');
	const hBody = headless.createElement('body');
	headless.appendChild(hBody);
	const hCard = headless.createElement('div');
	const hText = headless.createTextNode('removed');
	const hShadow = hCard.attachShadow({ mode: 'open' });
	const hShadowSpan = headless.createElement('span');
	hShadow.appendChild(hShadowSpan);
	hCard.appendChild(hText);
	hBody.appendChild(hCard);
	hBody.removeChild(hCard);
	assert.equal(headless.pendingRemovedFromHost.size, 0);

	// Document with a live mutation sink still tracks removed nodes and shadow roots.
	const live = new VirtualDocument('https://example.com/');
	const events = [];
	live.setMutationSink((ev) => {
		events.push(ev);
	});
	const lBody = live.createElement('body');
	live.appendChild(lBody);
	const lCard = live.createElement('div');
	const lText = live.createTextNode('removed');
	const lShadow = lCard.attachShadow({ mode: 'open' });
	const lShadowSpan = live.createElement('span');
	lShadow.appendChild(lShadowSpan);
	lCard.appendChild(lText);
	lBody.appendChild(lCard);
	lBody.removeChild(lCard);
	assert.equal(live.pendingRemovedFromHost.has(lCard), true);
	assert.equal(live.pendingRemovedFromHost.has(lText), true);
	assert.equal(live.pendingRemovedFromHost.has(lShadow), true);
	assert.equal(live.pendingRemovedFromHost.has(lShadowSpan), true);
	assert.ok(events.length > 0);
});
