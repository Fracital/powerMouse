import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { matchIabSlot } = await loadModule('src/inject/dom/adReplace.ts');
const { SAME_FRAME, baseTarget, clickedLink } = await loadModule(
	'src/inject/dom/links.ts',
);

describe('src/inject/dom/adReplace matchIabSlot', () => {
	test('maps desktop and mobile dimensions to standard IAB slots and rejects small/NaN', () => {
		assert.equal(matchIabSlot(100, 100, 1200), null);
		assert.equal(matchIabSlot(Number.NaN, 250, 1200), null);
		assert.deepEqual(matchIabSlot(320, 50, 390), {
			kind: 'mobile-banner',
			width: 320,
			height: 50,
		});
		assert.deepEqual(matchIabSlot(300, 250, 390), {
			kind: 'medium-rect',
			width: 300,
			height: 250,
		});
		assert.deepEqual(matchIabSlot(970, 250, 1200), {
			kind: 'billboard',
			width: 970,
			height: 250,
		});
		assert.deepEqual(matchIabSlot(728, 90, 1200), {
			kind: 'leaderboard',
			width: 728,
			height: 90,
		});
		assert.deepEqual(matchIabSlot(300, 600, 1200), {
			kind: 'half-page',
			width: 300,
			height: 600,
		});
		assert.deepEqual(matchIabSlot(336, 280, 1200), {
			kind: 'large-rect',
			width: 336,
			height: 280,
		});
		assert.deepEqual(matchIabSlot(160, 600, 1200), {
			kind: 'skyscraper',
			width: 160,
			height: 600,
		});
	});
});

describe('src/inject/dom/links', () => {
	test('exposes SAME_FRAME, reads baseTarget, and caches capture-phase clickedLink lookups', () => {
		assert.deepEqual(SAME_FRAME, [
			'',
			'_self',
			'_top',
			'_parent',
			'_unfencedtop',
		]);
		assert.equal(
			baseTarget({
				querySelector: (sel) =>
					sel === 'base[target]' ? { getAttribute: () => '_blank' } : null,
			}),
			'_blank',
		);
		assert.equal(baseTarget({ querySelector: () => null }), '');

		class FakeElement {
			constructor(nodeName, attrs) {
				this.nodeName = nodeName;
				this.attrs = new Map(Object.entries(attrs));
			}
			hasAttribute(name) {
				return this.attrs.has(name);
			}
		}
		const inner = new FakeElement('SPAN', {});
		const link = new FakeElement('A', {
			href: 'https://a.example/',
			download: 'file.bin',
		});
		let pathCalls = 0;
		const event = {
			eventPhase: 1,
			composedPath() {
				pathCalls++;
				return [inner, link];
			},
		};
		const global = { Element: FakeElement };
		assert.equal(clickedLink(global, event), link);
		assert.equal(clickedLink(global, event, 'download'), link);
		assert.equal(clickedLink(global, event, 'ping'), undefined);
		assert.equal(pathCalls, 2);

		const missEvent = {
			eventPhase: 1,
			composedPath() {
				pathCalls++;
				return [inner];
			},
		};
		assert.equal(clickedLink(global, missEvent), undefined);
		assert.equal(clickedLink(global, missEvent), undefined);
		assert.equal(pathCalls, 3);
	});
});
