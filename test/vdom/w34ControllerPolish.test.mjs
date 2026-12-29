import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadWidgetBridgeModule() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-w34-polish-'));
	const outFile = join(dir, 'workerWidgetBridge.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/vdom/workerWidgetBridge.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	return {
		mod,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

function createFakeElement(initialAttrs = {}) {
	const attrMap = new Map(Object.entries(initialAttrs));
	const styleMap = new Map();
	const parseStyle = (raw) => {
		styleMap.clear();
		for (const part of String(raw || '').split(';')) {
			const idx = part.indexOf(':');
			if (idx === -1) continue;
			const k = part.slice(0, idx).trim().toLowerCase();
			const v = part.slice(idx + 1).trim();
			if (k) styleMap.set(k, v);
		}
	};
	if (attrMap.has('style')) {
		parseStyle(attrMap.get('style'));
	}
	return {
		get attributes() {
			return Array.from(attrMap.entries()).map(([name, value]) => ({
				name,
				value,
			}));
		},
		getAttribute(name) {
			const k = String(name).toLowerCase();
			return attrMap.has(k) ? attrMap.get(k) : null;
		},
		setAttribute(name, value) {
			const k = String(name).toLowerCase();
			const v = String(value);
			attrMap.set(k, v);
			if (k === 'style') parseStyle(v);
		},
		removeAttribute(name) {
			const k = String(name).toLowerCase();
			attrMap.delete(k);
			if (k === 'style') styleMap.clear();
		},
		style: {
			get cssText() {
				return Array.from(styleMap.entries())
					.map(([k, v]) => `${k}: ${v}`)
					.join('; ');
			},
			set cssText(val) {
				parseStyle(val);
				attrMap.set('style', this.cssText);
			},
			getPropertyValue(name) {
				return styleMap.get(String(name).toLowerCase()) ?? '';
			},
			setProperty(name, value) {
				styleMap.set(String(name).toLowerCase(), String(value));
				attrMap.set('style', this.cssText);
			},
			removeProperty(name) {
				const k = String(name).toLowerCase();
				const prev = styleMap.get(k) ?? '';
				styleMap.delete(k);
				attrMap.set('style', this.cssText);
				return prev;
			},
		},
	};
}

describe('Wave 34 controller/widget-bridge/host polish', async () => {
	const loaded = await loadWidgetBridgeModule();
	const { copyIframePresentationAttributes } = loaded.mod;
	after(() => loaded.cleanup());

	test('copyIframePresentationAttributes does not inject synthetic display: block', () => {
		// Case 1: No inline style (e.g. #xsolla-iframe hidden via author CSS display: none)
		const xsollaSrc = createFakeElement({
			id: 'xsolla-iframe',
			width: '600',
			height: '400',
			scrolling: 'no',
			frameborder: '0',
		});
		const xsollaDst = createFakeElement({});
		copyIframePresentationAttributes(xsollaSrc, xsollaDst);
		assert.equal(xsollaDst.getAttribute('id'), 'xsolla-iframe');
		assert.equal(xsollaDst.style.getPropertyValue('display'), '');
		assert.equal(xsollaDst.style.getPropertyValue('width'), '600px');
		assert.equal(xsollaDst.style.getPropertyValue('height'), '400px');
		assert.equal(xsollaDst.style.getPropertyValue('overflow'), 'hidden');
		assert.equal(xsollaDst.style.getPropertyValue('border'), '0');

		// Case 2: Inline style without display declaration
		const styledSrc = createFakeElement({
			style: 'width: 302px; height: 76px; overflow: hidden;',
		});
		const styledDst = createFakeElement({});
		copyIframePresentationAttributes(styledSrc, styledDst);
		assert.equal(styledDst.style.getPropertyValue('display'), '');
		assert.equal(styledDst.style.getPropertyValue('width'), '302px');
		assert.equal(styledDst.style.getPropertyValue('height'), '76px');
		assert.equal(styledDst.style.getPropertyValue('overflow'), 'hidden');

		// Case 3: Explicit inline display is preserved verbatim
		const explicitSrc = createFakeElement({
			style: 'display: none; width: 100%; height: 100%;',
		});
		const explicitDst = createFakeElement({});
		copyIframePresentationAttributes(explicitSrc, explicitDst);
		assert.equal(explicitDst.style.getPropertyValue('display'), 'none');
		assert.equal(explicitDst.style.getPropertyValue('width'), '100%');
		assert.equal(explicitDst.style.getPropertyValue('height'), '100%');
	});

	test('controller createShadowFrame forwards this.config.userAgent into hostEnv.userAgent', () => {
		const controllerSrc = readFileSync(
			resolve('src/controller/index.ts'),
			'utf8',
		);
		const blockStart = controllerSrc.indexOf('const configuredUserAgent =');
		assert.ok(
			blockStart !== -1,
			'expected configuredUserAgent derivation before createShadowFrame()',
		);
		const snippet = controllerSrc.slice(blockStart, blockStart + 1200);
		assert.match(
			snippet,
			/options\.hostEnv\?\.userAgent\s*\?\?\s*\(typeof this\.config\.userAgent === 'string' && this\.config\.userAgent/,
			'explicit options.hostEnv.userAgent should take precedence over this.config.userAgent',
		);
		assert.match(
			snippet,
			/createShadowFrame\(container,\s*\{[\s\S]*?hostEnv:\s*\{[\s\S]*?userAgent:\s*configuredUserAgent/,
			'createShadowFrame must receive hostEnv.userAgent when configured',
		);
	});

	test('demo host onNavigate and onOpen filter javascript: URLs before navigate()', () => {
		const mainSrc = readFileSync(resolve('demo/public/pm/main.js'), 'utf8');
		const onNavIdx = mainSrc.indexOf('onNavigate: (navUrl, navInit) => {');
		const onOpenIdx = mainSrc.indexOf('onOpen: (req) => {');
		const onTitleIdx = mainSrc.indexOf('onTitleChange: (title) => {');
		assert.ok(onNavIdx !== -1 && onOpenIdx !== -1 && onTitleIdx !== -1);

		const onNavBody = mainSrc.slice(onNavIdx, onOpenIdx);
		const onOpenBody = mainSrc.slice(onOpenIdx, onTitleIdx);

		const jsRegex = /^\s*javascript:/i;
		assert.match(
			onNavBody,
			/if\s*\(\s*\/(?:\^\\s\*|\^)?javascript:\/i\.test\(String\(navUrl\)\)\s*\)\s*return;/,
			'onNavigate must reject javascript: URLs',
		);
		assert.match(
			onOpenBody,
			/req\?\.url\s*&&\s*!\/(?:\^\\s\*|\^)?javascript:\/i\.test\(String\(req\.url\)\)/,
			'onOpen must reject javascript: URLs',
		);

		// Behavioral check on the regex used by both guards
		assert.equal(jsRegex.test('javascript:void(0)'), true);
		assert.equal(jsRegex.test('  JAVASCRIPT:alert(1)'), true);
		assert.equal(jsRegex.test('https://diep.io/'), false);
		assert.equal(jsRegex.test('https://example.com/?q=javascript:1'), false);
	});
});
