import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					ExtensionMatcher,
					Params,
					STAGE_BEFORE_REQUEST,
					STAGE_HEADERS_RECEIVED,
				} from './src/extensions/dnr/match.ts';
				export { indexRule } from './src/extensions/dnr/indexRule.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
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

const mod = await loadBundle();
const CTX = {
	extensionBase: `chrome-extension://${'a'.repeat(32)}/`,
	session: true,
};

function rule(spec) {
	const res = mod.indexRule(spec, CTX);
	assert.equal(res.ok, true, res.ok ? '' : `${res.error}: ${res.detail ?? ''}`);
	return res.rule;
}

function makeParams(req, responseHeaders) {
	const p = new mod.Params(req);
	if (responseHeaders) p.responseHeaders = responseHeaders;
	return p;
}

test('ExtensionMatcher STAGE_HEADERS_RECEIVED matches responseHeaders, excludedResponseHeaders, and restrictHeaderValueMatching', () => {
	const hdrBlock = rule({
		id: 1,
		priority: 2,
		action: { type: 'block' },
		condition: {
			urlFilter: '||resp.example.com^',
			responseHeaders: [{ header: 'x-flag', values: ['hit'] }],
			excludedResponseHeaders: [{ header: 'x-bypass', values: ['1'] }],
		},
	});
	const unrestricted = new mod.ExtensionMatcher('ext-hdr-open', 1);
	unrestricted.addOrUpdate([{ id: 'rs1', priority: 1, rules: [hdrBlock] }]);

	const hit = makeParams(
		{
			url: 'https://resp.example.com/a',
			type: 'xmlhttprequest',
			method: 'GET',
			topHost: 'resp.example.com',
		},
		[['x-flag', 'hit']],
	);
	assert.equal(
		unrestricted.getAction(hit, mod.STAGE_HEADERS_RECEIVED, 'withheld').action
			?.type,
		'block',
	);

	const bypassed = makeParams(
		{
			url: 'https://resp.example.com/a',
			type: 'xmlhttprequest',
			method: 'GET',
			topHost: 'resp.example.com',
		},
		[
			['x-flag', 'hit'],
			['x-bypass', '1'],
		],
	);
	assert.equal(
		unrestricted.getAction(bypassed, mod.STAGE_HEADERS_RECEIVED, 'allowed')
			.action,
		null,
	);

	const restricted = new mod.ExtensionMatcher('ext-hdr-restricted', 2, {
		restrictHeaderValueMatching: true,
	});
	restricted.addOrUpdate([{ id: 'rs1', priority: 1, rules: [hdrBlock] }]);
	const noAccess = makeParams(
		{
			url: 'https://resp.example.com/a',
			type: 'xmlhttprequest',
			method: 'GET',
			topHost: 'resp.example.com',
		},
		[['x-flag', 'hit']],
	);
	assert.equal(
		restricted.getAction(noAccess, mod.STAGE_HEADERS_RECEIVED, 'withheld')
			.action,
		null,
	);
	const withAccess = makeParams(
		{
			url: 'https://resp.example.com/a',
			type: 'xmlhttprequest',
			method: 'GET',
			topHost: 'resp.example.com',
		},
		[['x-flag', 'hit']],
	);
	assert.equal(
		restricted.getAction(withAccess, mod.STAGE_HEADERS_RECEIVED, 'allowed')
			.action?.type,
		'block',
	);
});

test('ExtensionMatcher enforces tabIds, excludedTabIds, topDomains, and disabled rule sets', () => {
	const scoped = rule({
		id: 10,
		priority: 1,
		action: { type: 'block' },
		condition: {
			urlFilter: '||scoped.example.com^',
			tabIds: [5],
			excludedTabIds: [7],
			topDomains: ['app.example.com'],
		},
	});
	const matcher = new mod.ExtensionMatcher('ext-scope', 3);
	matcher.addOrUpdate([{ id: 'rs1', priority: 1, rules: [scoped] }]);

	const okReq = new mod.Params({
		url: 'https://scoped.example.com/x',
		type: 'script',
		method: 'GET',
		tabId: 5,
		topHost: 'sub.app.example.com',
	});
	assert.equal(
		matcher.getAction(okReq, mod.STAGE_BEFORE_REQUEST, 'allowed').action?.type,
		'block',
	);

	const excludedTab = new mod.Params({
		url: 'https://scoped.example.com/x',
		type: 'script',
		method: 'GET',
		tabId: 7,
		topHost: 'app.example.com',
	});
	assert.equal(
		matcher.getAction(excludedTab, mod.STAGE_BEFORE_REQUEST, 'allowed').action,
		null,
	);

	const wrongTop = new mod.Params({
		url: 'https://scoped.example.com/x',
		type: 'script',
		method: 'GET',
		tabId: 5,
		topHost: 'other.example.com',
	});
	assert.equal(
		matcher.getAction(wrongTop, mod.STAGE_BEFORE_REQUEST, 'allowed').action,
		null,
	);

	// Disabled static rule ID is skipped.
	const withDisabled = new mod.ExtensionMatcher('ext-dis', 4);
	withDisabled.addOrUpdate([
		{ id: 'rs1', priority: 1, rules: [scoped], disabled: new Set([10]) },
	]);
	assert.equal(
		withDisabled.getAction(okReq, mod.STAGE_BEFORE_REQUEST, 'allowed').action,
		null,
	);
});
