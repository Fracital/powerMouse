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

test(':dir(ltr) and :dir(rtl) inherit nearest dir attribute case-insensitively', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const outer = doc.createElement('div');
	const rtlBox = doc.createElement('section');
	rtlBox.setAttribute('dir', 'RTL');
	const inner = doc.createElement('p');
	const ltrOverride = doc.createElement('span');
	ltrOverride.setAttribute('dir', 'ltr');

	rtlBox.appendChild(inner);
	inner.appendChild(ltrOverride);
	outer.appendChild(rtlBox);
	doc.appendChild(outer);

	assert.equal(outer.matches(':dir(ltr)'), true);
	assert.equal(outer.matches(':dir(rtl)'), false);
	assert.equal(rtlBox.matches(':dir(rtl)'), true);
	assert.equal(inner.matches(':dir(rtl)'), true);
	assert.equal(inner.matches(':dir(RTL)'), true);
	assert.equal(ltrOverride.matches(':dir(ltr)'), true);
	assert.equal(ltrOverride.matches(':dir(rtl)'), false);
	assert.equal(outer.matches(':dir(unknown)'), false);
});
