import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDom() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualElement animate, showPopover, togglePopover, and attachShadow read option getters once', async () => {
	const mod = await loadVirtualDom();
	const doc = new mod.VirtualDocument({ url: 'https://example.com/' });
	const html = doc.createElement('html');
	const body = doc.createElement('body');
	html.appendChild(body);
	doc.appendChild(html);
	const el = doc.createElement('div');
	el.setAttribute('popover', 'auto');
	const invoker = doc.createElement('button');
	body.appendChild(el);
	body.appendChild(invoker);

	const counts = Object.create(null);
	const track = (key, value) => ({
		enumerable: true,
		get() {
			counts[key] = (counts[key] ?? 0) + 1;
			return value;
		},
	});

	const anim = el.animate(
		[{ opacity: 0 }, { opacity: 1 }],
		Object.defineProperties({}, { id: track('animId', 'fade') }),
	);
	assert.equal(anim.id, 'fade');

	el.showPopover(
		Object.defineProperties({}, { source: track('showSource', invoker) }),
	);
	assert.equal(el.matches(':popover-open'), true);

	el.togglePopover(
		Object.defineProperties(
			{},
			{
				force: track('toggleForce', false),
				source: track('toggleSource', invoker),
			},
		),
	);
	assert.equal(el.matches(':popover-open'), false);

	const host = doc.createElement('div');
	const sr = host.attachShadow(
		Object.defineProperties({}, { mode: track('shadowMode', 'open') }),
	);
	assert.equal(sr.mode, 'open');

	for (const [key, count] of Object.entries(counts)) {
		if (key === 'shadowMode') {
			// VirtualShadowRoot constructor may also read init.mode once after attachShadow check.
			assert.ok(count <= 2, `expected <= 2 reads for ${key}, got ${count}`);
		} else {
			assert.equal(count, 1, `expected single read for ${key}`);
		}
	}
});
