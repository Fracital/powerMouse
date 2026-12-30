import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const bridgeMod = await loadTsModule('src/devtools/CDPBridge.ts');
const domCssMod = await loadTsModule('src/devtools/domains/domCss.ts');

test('CDPBridge rejects non-finite request ids and unknown methods cleanly', async () => {
	const bridge = new bridgeMod.CDPBridge();

	const badId = await bridge.dispatch({ id: Number.NaN, method: 'DOM.enable' });
	assert.equal(badId.error?.code, bridgeMod.CDP_ERROR_CODES.INVALID_REQUEST);

	const infId = await bridge.dispatch({
		id: Number.POSITIVE_INFINITY,
		method: 'DOM.enable',
	});
	assert.equal(infId.error?.code, bridgeMod.CDP_ERROR_CODES.INVALID_REQUEST);

	const unknown = await bridge.dispatch({ id: 1, method: 'NoSuch.method' });
	assert.equal(unknown.id, 1);
	assert.equal(unknown.error?.code, bridgeMod.CDP_ERROR_CODES.METHOD_NOT_FOUND);
});

test('registerDomCssDomains registers DOM and CSS handlers on CDPBridge', async () => {
	const bridge = new bridgeMod.CDPBridge();
	const doc = {
		nodeId: 1,
		nodeType: 9,
		nodeName: '#document',
		childNodes: [],
		styleSheets: [],
		getRoot: () => doc,
		querySelector: () => null,
		querySelectorAll: () => [],
		getComputedStyle: () => ({ color: 'rgb(0, 0, 0)', __proto__: 'safe' }),
		subscribe: () => () => {},
	};
	domCssMod.registerDomCssDomains(bridge, { document: doc });

	const domRes = await bridge.dispatch({ id: 2, method: 'DOM.enable' });
	assert.equal(domRes.id, 2);
	assert.equal(domRes.error, undefined);

	const cssRes = await bridge.dispatch({ id: 3, method: 'CSS.enable' });
	assert.equal(cssRes.id, 3);
	assert.equal(cssRes.error, undefined);

	const docRes = await bridge.dispatch({ id: 4, method: 'DOM.getDocument' });
	assert.equal(docRes.id, 4);
	assert.equal(docRes.error, undefined);
	assert.equal(docRes.result?.root?.nodeName, '#document');
});
