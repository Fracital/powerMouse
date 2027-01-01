import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
				export { detectAdSlotElement } from './src/vdom/WorkerDomBridge.ts';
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
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(url);
}

test('detectAdSlotElement fast path preserves exact attribute, class token, and id parity', async () => {
	const { VirtualDocument, detectAdSlotElement } = await loadModules();
	const doc = new VirtualDocument();

	const bare = doc.createElement('div');
	assert.equal(detectAdSlotElement(bare), null);

	const styled = doc.createElement('div');
	styled.setAttribute('class', 'card hero flex-row');
	styled.setAttribute('data-testid', 'main');
	assert.equal(detectAdSlotElement(styled), null);

	// Substring trap must not false-match token boundary.
	const fakeCls = doc.createElement('div');
	fakeCls.setAttribute('class', 'my-ad-slot-wrapper');
	assert.equal(detectAdSlotElement(fakeCls), null);

	const dataStomp = doc.createElement('div');
	dataStomp.setAttribute('data-stomp-ad-slot', '');
	assert.equal(detectAdSlotElement(dataStomp), '[data-stomp-ad-slot]');

	const dataAdSlot = doc.createElement('div');
	dataAdSlot.setAttribute('data-ad-slot', '123');
	assert.equal(detectAdSlotElement(dataAdSlot), '[data-ad-slot]');

	const insAd = doc.createElement('ins');
	insAd.setAttribute('class', 'adsbygoogle banner');
	assert.equal(detectAdSlotElement(insAd), 'ins.adsbygoogle');

	const divAd = doc.createElement('div');
	divAd.setAttribute('class', 'wrap ad-slot');
	assert.equal(detectAdSlotElement(divAd), '.ad-slot');

	const idAd = doc.createElement('div');
	idAd.setAttribute('id', 'google_ads_iframe_1');
	assert.equal(detectAdSlotElement(idAd), '#google_ads_iframe_1');
});
