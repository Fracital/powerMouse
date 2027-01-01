import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/extensions/dnr/urlFilter.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { fastUrlInfo, urlInfo } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

const matchBuilt = await esbuild.build({
	entryPoints: ['src/extensions/dnr/match.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { Params } = await import(
	`data:text/javascript;base64,${Buffer.from(matchBuilt.outputFiles[0].text).toString('base64')}`
);

const engineBuilt = await esbuild.build({
	entryPoints: ['src/extensions/dnr/engine.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { DnrEngine } = await import(
	`data:text/javascript;base64,${Buffer.from(engineBuilt.outputFiles[0].text).toString('base64')}`
);

test('fastUrlInfo, Params lazy URL/scratch buffers, and empty DnrEngine guard match exact semantics', () => {
	const fastCases = [
		'https://cdn.example.com/assets/app.js?v=1&x=2',
		'http://www.example.org/',
	];
	for (const raw of fastCases) {
		assert.deepEqual(fastUrlInfo(raw), urlInfo(new URL(raw)));
	}
	const fallbackCases = [
		'https://CDN.EXAMPLE.COM/app.js',
		'https://example.com:8443/app.js',
		'https://example.com/a/../b.js',
		'https://example.com/a#frag',
		'https://example.com',
		'https://user:pass@example.com/a',
		'chrome-extension://abc/page.html',
	];
	for (const raw of fallbackCases) {
		assert.equal(fastUrlInfo(raw), null);
	}

	const p = new Params({
		url: 'https://sub.example.com/assets/script.js?cache=1',
		initiator: 'https://app.example.com',
		type: 'script',
		method: 'GET',
		tabId: 1,
		frame: null,
		topHost: 'app.example.com',
	});
	assert.equal(p.host, 'sub.example.com');
	assert.equal(p.url.href, 'https://sub.example.com/assets/script.js?cache=1');
	assert.ok(p.ngramCount > 0);
	assert.ok(p.hostSuffixCount >= 2);
	assert.ok(p.initiatorHostSuffixCount >= 2);

	const emptyEngine = new DnrEngine();
	const res = emptyEngine.beforeRequest({
		url: 'https://sub.example.com/assets/script.js?cache=1',
		initiator: 'https://app.example.com',
		type: 'script',
		method: 'GET',
		tabId: 1,
		frame: null,
	});
	assert.deepEqual(res.outcome, { type: 'none' });
	assert.equal(res.state.params.host, 'sub.example.com');
});
