import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeClient({
	allowed = [],
	openTab = true,
	isActive = true,
	openInHostResult = true,
} = {}) {
	const opens = [];
	const hostOpens = [];
	const allowSet = new Set(allowed);
	const client = {
		baseHref: 'https://app.test/dir/',
		config: { openTab },
		names: { client: '__c' },
		activation: undefined,
		popupConsumed: undefined,
		global: {
			navigator: {
				userActivation: { isActive, hasBeenActive: isActive },
			},
			open(href, target, feature) {
				opens.push({ href, target, feature });
			},
		},
		encodingParse: (href, base) => new URL(href, base),
		allows: (flag) => allowSet.has(flag),
		openInHost: (href) => {
			hostOpens.push(href);
			return openInHostResult;
		},
	};
	client.proxiedTop = client.global;
	client.global.__c = client;
	return { client, opens, hostOpens };
}

function makeLink(href, rel = null) {
	return {
		getAttribute: (name) =>
			name === 'href' ? href : name === 'rel' ? rel : null,
	};
}

function makeClicks() {
	const cbs = [];
	return {
		held: () => false,
		hold: (_ev, cb) => cbs.push(cb),
		flush: () => {
			while (cbs.length) cbs.shift()();
		},
	};
}

test('linkOpens ignores non-http(s)/bad URLs and enforces sandbox popup flags', async () => {
	const { linkOpens } = await bundleAndImport('src/inject/dom/linkOpens.ts');

	// Non-http(s) and invalid URLs do nothing.
	{
		const { client } = makeClient();
		const clicks = makeClicks();
		linkOpens(client, clicks, {}, makeLink('mailto:a@b.test'), '_blank', false);
		linkOpens(client, clicks, {}, makeLink('http://['), '_blank', false);
		clicks.flush();
	}

	// Sandboxed without allow-popups does nothing.
	{
		const { client, opens } = makeClient({ allowed: [] });
		const clicks = makeClicks();
		linkOpens(client, clicks, {}, makeLink('https://x.test/'), '_blank', true);
		clicks.flush();
		assert.equal(opens.length, 0);
	}

	// Sandboxed with allow-popups + allow-scripts: _blank -> noopener, rel=opener -> none, rel=noreferrer -> noreferrer.
	{
		const { client, opens } = makeClient({
			allowed: ['allow-popups', 'allow-scripts'],
		});
		const clicks = makeClicks();
		linkOpens(client, clicks, {}, makeLink('https://x.test/1'), '_blank', true);
		linkOpens(
			client,
			clicks,
			{},
			makeLink('https://x.test/2', 'opener'),
			'_blank',
			true,
		);
		linkOpens(
			client,
			clicks,
			{},
			makeLink('https://x.test/3', 'noopener NoReferrer'),
			'_blank',
			true,
		);
		clicks.flush();
		assert.deepEqual(opens, [
			{ href: 'https://x.test/1', target: '_blank', feature: 'noopener' },
			{ href: 'https://x.test/2', target: '_blank', feature: undefined },
			{ href: 'https://x.test/3', target: '_blank', feature: 'noreferrer' },
		]);
	}

	// Sandboxed without allow-scripts keeps opener (no feature).
	{
		const { client, opens } = makeClient({ allowed: ['allow-popups'] });
		const clicks = makeClicks();
		linkOpens(client, clicks, {}, makeLink('https://x.test/4'), '', true);
		clicks.flush();
		assert.deepEqual(opens, [
			{ href: 'https://x.test/4', target: '_blank', feature: undefined },
		]);
	}
});

test('linkOpens opens in host tab only with transient activation and consumes popup', async () => {
	const { linkOpens } = await bundleAndImport('src/inject/dom/linkOpens.ts');

	// Without activation, openInHost is not called.
	{
		const { client, hostOpens } = makeClient({ isActive: false });
		const clicks = makeClicks();
		linkOpens(client, clicks, {}, makeLink('next.html'), '_blank', false);
		clicks.flush();
		assert.deepEqual(hostOpens, []);
	}

	// With activation, opens in host and records popupConsumed.
	{
		const { client, hostOpens } = makeClient({ isActive: true });
		const clicks = makeClicks();
		linkOpens(client, clicks, {}, makeLink('next.html'), '_blank', false);
		clicks.flush();
		assert.deepEqual(hostOpens, ['https://app.test/dir/next.html']);
		assert.equal(typeof client.popupConsumed, 'number');
	}

	// Sandboxed with escape-sandbox but openTab=false does nothing.
	{
		const { client, hostOpens } = makeClient({
			allowed: ['allow-popups', 'allow-popups-to-escape-sandbox'],
			openTab: false,
		});
		const clicks = makeClicks();
		linkOpens(client, clicks, {}, makeLink('next.html'), '_blank', true);
		clicks.flush();
		assert.deepEqual(hostOpens, []);
	}
});
