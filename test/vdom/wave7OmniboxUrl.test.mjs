import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const mainJsPath = path.resolve(
	import.meta.dirname,
	'../../demo/public/pm/main.js',
);
const source = fs.readFileSync(mainJsPath, 'utf8');

function loadOnUrlChangeHarness() {
	const onUrlMatch = source.match(
		/\bonUrlChange:\s*\(url,\s*meta\)\s*=>\s*\{[\s\S]*?\n\t\t\},/,
	);
	assert.ok(
		onUrlMatch,
		'expected onUrlChange handler in demo/public/pm/main.js',
	);

	const settleMatch = source.match(
		/function settleGoing\(tab,\s*reported\s*=\s*tab\.reported\)\s*\{[\s\S]*?\n\}/,
	);
	assert.ok(
		settleMatch,
		'expected settleGoing helper in demo/public/pm/main.js',
	);

	const shownMatch = source.match(/const shownUrl\s*=\s*\(tab\)\s*=>[\s\S]*?;/);
	assert.ok(shownMatch, 'expected shownUrl helper in demo/public/pm/main.js');

	const historyEntries = ['https://www.youtube.com/'];
	const historyIndex = 0;
	const currentUrl = historyEntries[0];
	const syncedUrls = [];

	let getFrameUrl = () => historyEntries[0];
	const tab = {
		url: 'https://www.youtube.com/',
		reported: 'https://www.youtube.com/',
		stayedOn: null,
		goingTo: null,
		frame: {
			get url() {
				return getFrameUrl();
			},
		},
	};
	const activeTab = tab;

	const normalizeUrl = (u) => {
		try {
			return new URL(u).href;
		} catch {
			return String(u || '');
		}
	};

	const factory = new Function(
		'state',
		`
		let { currentUrl, historyEntries, historyIndex } = state;
		const { getTab, activeTab, normalizeUrl, recordUrl, syncOmnibox, syncCardBar } = state;
		${shownMatch[0]}
		${settleMatch[0]}
		const handler = ({ ${onUrlMatch[0].replace(/,$/, '')} }).onUrlChange;
		return {
			onUrlChange: handler,
			shownUrl,
			settleGoing,
			getHistory: () => ({ historyEntries, historyIndex, currentUrl }),
		};
		`,
	);

	const harness = factory({
		currentUrl,
		historyEntries,
		historyIndex,
		getTab: () => tab,
		activeTab,
		normalizeUrl,
		recordUrl: () => {},
		syncOmnibox: () => {
			syncedUrls.push(harness.shownUrl(tab));
		},
		syncCardBar: () => {},
	});

	getFrameUrl = () => harness.getHistory().currentUrl;

	return {
		...harness,
		tab,
		syncedUrls,
	};
}

test('onUrlChange clears stayedOn so SPA navigation updates omnibox', () => {
	const h = loadOnUrlChangeHarness();
	h.tab.stayedOn = 'https://www.youtube.com/';

	h.onUrlChange('https://www.youtube.com/shorts/abc123', {});

	assert.equal(h.tab.stayedOn, null);
	assert.equal(h.tab.url, 'https://www.youtube.com/shorts/abc123');
	assert.equal(h.tab.reported, 'https://www.youtube.com/shorts/abc123');
	assert.equal(h.shownUrl(h.tab), 'https://www.youtube.com/shorts/abc123');
	assert.deepEqual(h.syncedUrls, ['https://www.youtube.com/shorts/abc123']);
});

test('onUrlChange keeps goingTo while old document reports and settles on new URL', () => {
	const h = loadOnUrlChangeHarness();
	h.tab.goingTo = {
		url: 'https://example.com/',
		from: 'https://www.youtube.com/',
	};
	h.tab.stayedOn = null;

	// Old document reports its own URL during in-flight navigation
	h.onUrlChange('https://www.youtube.com/', { replace: true });
	assert.deepEqual(h.tab.goingTo, {
		url: 'https://example.com/',
		from: 'https://www.youtube.com/',
	});
	assert.equal(h.tab.url, 'https://www.youtube.com/');
	assert.equal(h.shownUrl(h.tab), 'https://example.com/');

	// New document commits with a different URL
	h.onUrlChange('https://example.com/', {});
	assert.equal(h.tab.goingTo, null);
	assert.equal(h.tab.url, 'https://example.com/');
	assert.equal(h.shownUrl(h.tab), 'https://example.com/');
});
