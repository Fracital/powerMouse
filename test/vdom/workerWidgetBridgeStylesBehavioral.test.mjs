import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					normalizeDimensionAttr,
					syncIframePresentationAttribute,
					copyIframePresentationAttributes,
				} from './src/vdom/workerWidgetBridge.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeEl(attrs = {}, cssText = '') {
	const attrMap = new Map(Object.entries(attrs));
	const styles = new Map();
	return {
		attributes: Object.entries(attrs).map(([name, value]) => ({ name, value })),
		getAttribute: (name) => attrMap.get(name) ?? null,
		setAttribute: (name, value) => attrMap.set(name, value),
		attrMap,
		styles,
		style: {
			cssText,
			getPropertyValue: (name) => styles.get(name) ?? '',
			setProperty: (name, value) => styles.set(name, value),
			removeProperty: (name) => {
				const prev = styles.get(name) ?? '';
				styles.delete(name);
				return prev;
			},
		},
	};
}

test('normalizeDimensionAttr converts numeric and CSS length values and rejects invalid input', async () => {
	const { normalizeDimensionAttr } = await loadModule();

	assert.equal(normalizeDimensionAttr(''), null);
	assert.equal(normalizeDimensionAttr('  '), null);
	assert.equal(normalizeDimensionAttr('304'), '304px');
	assert.equal(normalizeDimensionAttr('12.5'), '12.5px');
	assert.equal(normalizeDimensionAttr('100%'), '100%');
	assert.equal(normalizeDimensionAttr('20rem'), '20rem');
	assert.equal(normalizeDimensionAttr('auto'), null);
	assert.equal(normalizeDimensionAttr('calc(100% - 10px)'), null);
});

test('syncIframePresentationAttribute maps width, height, frameborder, and scrolling without clobbering inline style', async () => {
	const { syncIframePresentationAttribute } = await loadModule();

	const el = makeEl();
	syncIframePresentationAttribute(el, 'width', '304');
	syncIframePresentationAttribute(el, 'height', '78px');
	syncIframePresentationAttribute(el, 'frameborder', '0');
	syncIframePresentationAttribute(el, 'scrolling', 'no');
	assert.equal(el.styles.get('width'), '304px');
	assert.equal(el.styles.get('height'), '78px');
	assert.equal(el.styles.get('border'), '0');
	assert.equal(el.styles.get('overflow'), 'hidden');

	syncIframePresentationAttribute(el, 'scrolling', 'yes');
	assert.equal(el.styles.get('overflow'), 'scroll');
	syncIframePresentationAttribute(el, 'scrolling', 'auto');
	assert.equal(el.styles.has('overflow'), false);
	syncIframePresentationAttribute(el, 'width', '');
	assert.equal(el.styles.has('width'), false);
	syncIframePresentationAttribute(el, 'frameborder', '');
	assert.equal(el.styles.has('border'), false);

	// Explicit inline style takes precedence
	const styled = makeEl(
		{},
		'width: 10px; border: 1px solid red; overflow: clip',
	);
	syncIframePresentationAttribute(styled, 'width', '304');
	syncIframePresentationAttribute(styled, 'frameborder', '0');
	syncIframePresentationAttribute(styled, 'scrolling', 'no');
	assert.equal(styled.styles.size, 0);
});

test('copyIframePresentationAttributes copies identity/aria/data attrs and skips internal stomp markers', async () => {
	const { copyIframePresentationAttributes } = await loadModule();

	const src = makeEl({
		id: 'rc',
		class: 'widget',
		width: '304',
		height: '78',
		frameborder: '0',
		scrolling: 'no',
		'aria-label': 'challenge',
		'data-sitekey': 'abc',
		'data-stomp-child-viewport': '1',
		'data-stomp-node-id': '42',
		style: 'width: 500px;',
	});
	const dst = makeEl();

	copyIframePresentationAttributes(src, dst);
	assert.equal(dst.attrMap.get('id'), 'rc');
	assert.equal(dst.attrMap.get('class'), 'widget');
	assert.equal(dst.attrMap.get('aria-label'), 'challenge');
	assert.equal(dst.attrMap.get('data-sitekey'), 'abc');
	assert.equal(dst.attrMap.has('data-stomp-child-viewport'), false);
	assert.equal(dst.attrMap.has('data-stomp-node-id'), false);
	// Explicit width in style prevents width attr from overwriting it
	assert.equal(dst.styles.has('width'), false);
	assert.equal(dst.styles.get('height'), '78px');
	assert.equal(dst.styles.get('border'), '0');
	assert.equal(dst.styles.get('overflow'), 'hidden');
});
