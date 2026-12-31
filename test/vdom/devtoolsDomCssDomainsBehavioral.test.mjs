import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-devtools-domcss-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outBridge = join(outDir, 'CDPBridge.mjs');
	const outDomCss = join(outDir, 'domCss.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/devtools/CDPBridge.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outBridge,
		}),
		esbuild.build({
			entryPoints: ['src/devtools/domains/domCss.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: outDomCss,
		}),
	]);
	const [bridgeMod, domCssMod] = await Promise.all([
		import(pathToFileURL(outBridge).href),
		import(pathToFileURL(outDomCss).href),
	]);
	return {
		CDPBridge: bridgeMod.CDPBridge,
		registerDomCssDomains: domCssMod.registerDomCssDomains,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('devtools DOM and CSS domains behavioral over CDPBridge', async () => {
	const { CDPBridge, registerDomCssDomains, cleanup } = await loadModules();
	try {
		const bridge = new CDPBridge();
		const events = [];
		bridge.onEvent((ev) => events.push(ev));

		const attrs = { id: 'hero', class: 'banner' };
		let sheetText = '.banner { color: red; }';
		const heading = {
			nodeType: 1,
			nodeName: 'H1',
			localName: 'h1',
			attributes: attrs,
			style: { color: 'red' },
			childNodes: [{ nodeType: 3, nodeName: '#text', nodeValue: 'Hello' }],
			getAttribute: (n) => attrs[n] ?? null,
			setAttribute: (n, v) => {
				attrs[n] = v;
			},
			removeAttribute: (n) => {
				delete attrs[n];
			},
			outerHTML: '<h1 id="hero" class="banner">Hello</h1>',
		};
		const body = {
			nodeType: 1,
			nodeName: 'BODY',
			localName: 'body',
			childNodes: [heading],
		};
		const docEl = {
			nodeType: 1,
			nodeName: 'HTML',
			localName: 'html',
			childNodes: [body],
		};
		const adapter = {
			documentURL: 'https://app.test/',
			baseURL: 'https://app.test/',
			documentElement: docEl,
			childNodes: [docEl],
			querySelector: (sel) => (sel === '#hero' ? heading : null),
			querySelectorAll: (sel) => (sel === '.banner' ? [heading] : []),
			getComputedStyle: () => ({ color: 'rgb(255, 0, 0)' }),
			getMatchedRules: () => [
				{
					styleSheetId: 'ss-1',
					selectorText: '.banner',
					style: { color: 'red' },
					origin: 'regular',
				},
			],
			getStyleSheets: () => [
				{
					styleSheetId: 'ss-1',
					sourceURL: 'https://app.test/site.css',
					origin: 'regular',
					text: sheetText,
					setText: (next) => {
						sheetText = next;
					},
				},
			],
			getStyleSheetText: () => sheetText,
			setStyleSheetText: (_id, next) => {
				sheetText = next;
			},
		};

		const reg = registerDomCssDomains(bridge, adapter);
		const send = (id, method, params) =>
			bridge.handleRawMessage(JSON.stringify({ id, method, params }));

		await send(1, 'DOM.enable');
		const docRes = await send(2, 'DOM.getDocument', { depth: -1 });
		assert.equal(docRes.result.root.nodeName, '#document');

		const qsRes = await send(3, 'DOM.querySelector', {
			nodeId: docRes.result.root.nodeId,
			selector: '#hero',
		});
		const heroId = qsRes.result.nodeId;
		assert.ok(heroId > 0);

		const htmlRes = await send(4, 'DOM.getOuterHTML', { nodeId: heroId });
		assert.match(htmlRes.result.outerHTML, /Hello/);

		await send(5, 'DOM.setAttributeValue', {
			nodeId: heroId,
			name: 'data-ok',
			value: '1',
		});
		assert.equal(attrs['data-ok'], '1');

		await send(6, 'DOM.removeAttribute', {
			nodeId: heroId,
			name: 'data-ok',
		});
		assert.equal('data-ok' in attrs, false);

		await send(7, 'CSS.enable');
		const computedRes = await send(8, 'CSS.getComputedStyleForNode', {
			nodeId: heroId,
		});
		assert.ok(
			computedRes.result.computedStyle.some(
				(p) => p.name === 'color' && p.value === 'rgb(255, 0, 0)',
			),
		);

		const matchedRes = await send(9, 'CSS.getMatchedStylesForNode', {
			nodeId: heroId,
		});
		assert.equal(matchedRes.result.matchedCSSRules.length, 1);

		const textRes = await send(10, 'CSS.getStyleSheetText', {
			styleSheetId: 'ss-1',
		});
		assert.equal(textRes.result.text, '.banner { color: red; }');

		const editRes = await send(11, 'CSS.setStyleTexts', {
			edits: [
				{
					styleSheetId: 'ss-1',
					text: '.banner { color: blue; }',
				},
			],
		});
		assert.equal(editRes.result.styles.length, 1);
		assert.equal(sheetText, '.banner { color: blue; }');

		reg.dispose();
	} finally {
		cleanup();
	}
});
