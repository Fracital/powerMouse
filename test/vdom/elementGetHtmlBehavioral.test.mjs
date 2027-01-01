import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('Element.getHTML and ShadowRoot.getHTML follow WHATWG HTML 8.4 options', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const wrapper = doc.createElement('div');

	const hostSer = doc.createElement('div');
	hostSer.id = 'ser';
	const srSer = hostSer.attachShadow({
		mode: 'open',
		delegatesFocus: true,
		clonable: true,
		serializable: true,
	});
	srSer.innerHTML = '<span>shadow</span>';
	hostSer.innerHTML = '<p>light</p>';
	wrapper.appendChild(hostSer);

	const hostClosed = doc.createElement('div');
	hostClosed.id = 'closed';
	const srClosed = hostClosed.attachShadow({
		mode: 'closed',
		serializable: false,
	});
	srClosed.innerHTML = '<em>secret</em>';
	wrapper.appendChild(hostClosed);

	// Default omits all shadow roots and matches innerHTML.
	assert.equal(wrapper.getHTML(), wrapper.innerHTML);
	assert.equal(wrapper.getHTML().includes('shadowrootmode'), false);

	// serializableShadowRoots emits only serializable roots before light DOM children.
	const withSer = wrapper.getHTML({ serializableShadowRoots: true });
	assert.equal(
		withSer,
		'<div id="ser"><template shadowrootmode="open" shadowrootdelegatesfocus="" shadowrootclonable="" shadowrootserializable=""><span>shadow</span></template><p>light</p></div><div id="closed"></div>',
	);

	// Explicit shadowRoots includes non-serializable closed roots too.
	const withListed = wrapper.getHTML({ shadowRoots: [srClosed] });
	assert.equal(
		withListed,
		'<div id="ser"><p>light</p></div><div id="closed"><template shadowrootmode="closed"><em>secret</em></template></div>',
	);

	// Nested serializable shadow roots serialize recursively via ShadowRoot.getHTML.
	const nestedHost = doc.createElement('section');
	const nestedSr = nestedHost.attachShadow({
		mode: 'open',
		serializable: true,
	});
	nestedSr.innerHTML = '<b>nested</b>';
	srSer.appendChild(nestedHost);
	assert.equal(
		srSer.getHTML({ serializableShadowRoots: true }),
		'<span>shadow</span><section><template shadowrootmode="open" shadowrootserializable=""><b>nested</b></template></section>',
	);

	// Template element getHTML serializes its content DocumentFragment.
	const tpl = doc.createElement('template');
	tpl.innerHTML = '<i>tpl</i>';
	assert.equal(tpl.getHTML(), '<i>tpl</i>');

	// Round-trip via setHTMLUnsafe restores the declarative shadow root and flags.
	const restored = doc.createElement('div');
	restored.setHTMLUnsafe(withSer);
	const restoredHost = restored.querySelector('#ser');
	assert.ok(restoredHost.shadowRoot);
	assert.equal(restoredHost.shadowRoot.mode, 'open');
	assert.equal(restoredHost.shadowRoot.delegatesFocus, true);
	assert.equal(restoredHost.shadowRoot.clonable, true);
	assert.equal(restoredHost.shadowRoot.serializable, true);
	assert.equal(restoredHost.shadowRoot.innerHTML, '<span>shadow</span>');
	assert.equal(restoredHost.innerHTML, '<p>light</p>');
});
