import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/VirtualDOM.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('VirtualElement supports before, after, replaceWith, remove, and outerHTML', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const host = doc.createElement('div');
	const mid = doc.createElement('span');
	mid.textContent = 'mid';
	host.appendChild(mid);

	mid.before('pre-', doc.createElement('b'));
	mid.after(doc.createElement('i'), '-post');
	assert.equal(host.innerHTML, 'pre-<b></b><span>mid</span><i></i>-post');

	const rep = doc.createElement('em');
	rep.textContent = 'new';
	mid.replaceWith(rep);
	assert.equal(host.innerHTML, 'pre-<b></b><em>new</em><i></i>-post');

	rep.remove();
	assert.equal(host.innerHTML, 'pre-<b></b><i></i>-post');

	// Detached remove is a no-op
	const orphan = doc.createElement('p');
	assert.doesNotThrow(() => orphan.remove());

	// outerHTML getter/setter including void <br>
	const b = host.querySelector('b');
	assert.ok(b);
	b.outerHTML = '<strong id="s">ok</strong>';
	assert.equal(host.innerHTML, 'pre-<strong id="s">ok</strong><i></i>-post');
	const br = doc.createElement('br');
	assert.equal(br.outerHTML, '<br>');
});

test('VirtualElement supports getElementsByTagName/ClassName, element traversal, and attachShadow', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	root.innerHTML =
		'lead<p class="hit">1</p>mid<span class="hit">2</span><p class="other">3</p>tail';

	// Element traversal skips text nodes
	assert.equal(root.childElementCount, 3);
	assert.equal(root.firstElementChild?.tagName, 'P');
	assert.equal(root.lastElementChild?.tagName, 'P');
	assert.equal(root.firstElementChild?.nextElementSibling?.tagName, 'SPAN');
	assert.equal(root.lastElementChild?.previousElementSibling?.tagName, 'SPAN');

	// Tag and class lookups
	assert.equal(root.getElementsByTagName('p').length, 2);
	assert.equal(root.getElementsByClassName('hit').length, 2);

	// attachShadow open/closed, duplicate and disallowed host NotSupportedError
	const openHost = doc.createElement('div');
	const openSr = openHost.attachShadow({ mode: 'open' });
	assert.equal(openSr.mode, 'open');
	assert.equal(openHost.shadowRoot, openSr);
	assert.throws(
		() => openHost.attachShadow({ mode: 'open' }),
		(err) => err && err.name === 'NotSupportedError',
	);

	const closedHost = doc.createElement('div');
	const closedSr = closedHost.attachShadow({ mode: 'closed' });
	assert.equal(closedSr.mode, 'closed');
	assert.equal(closedHost.shadowRoot, null);
	assert.throws(
		() => closedHost.attachShadow({ mode: 'closed' }),
		(err) => err && err.name === 'NotSupportedError',
	);

	const input = doc.createElement('input');
	assert.throws(
		() => input.attachShadow({ mode: 'open' }),
		(err) => err && err.name === 'NotSupportedError',
	);
});
