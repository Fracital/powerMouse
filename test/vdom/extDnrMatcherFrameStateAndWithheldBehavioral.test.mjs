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
	session: false,
};

function rule(spec) {
	const res = mod.indexRule(spec, CTX);
	assert.equal(res.ok, true, res.ok ? '' : `${res.error}: ${res.detail ?? ''}`);
	return res.rule;
}

test('ExtensionMatcher inherits allowAllRequests across frames and drops on remove', () => {
	const allowAll = rule({
		id: 1,
		priority: 5,
		action: { type: 'allowAllRequests' },
		condition: {
			urlFilter: '||trusted.example.com^',
			resourceTypes: ['main_frame'],
		},
	});
	const block = rule({
		id: 2,
		priority: 3,
		action: { type: 'block' },
		condition: { urlFilter: '||ads.example.com^' },
	});
	const matcher = new mod.ExtensionMatcher('ext-frame', 10);
	matcher.addOrUpdate([{ id: 'rs1', priority: 1, rules: [allowAll, block] }]);

	const navParams = new mod.Params({
		url: 'https://trusted.example.com/',
		type: 'main_frame',
		method: 'GET',
		topHost: 'trusted.example.com',
	});
	matcher.onNavigationCommitted('f-root', null, navParams, null, true);
	matcher.onFrameCreated('f-child', 'f-root');

	const childReq = new mod.Params({
		url: 'https://ads.example.com/banner.js',
		type: 'script',
		method: 'GET',
		topHost: 'trusted.example.com',
		frame: 'f-child',
	});
	const allowed = matcher.getAction(
		childReq,
		mod.STAGE_BEFORE_REQUEST,
		'allowed',
	);
	assert.equal(allowed.action?.type, 'allowAllRequests');
	assert.equal(allowed.withheld, false);

	matcher.onFrameRemoved('f-child');
	const afterRemove = new mod.Params({
		url: 'https://ads.example.com/banner.js',
		type: 'script',
		method: 'GET',
		topHost: 'trusted.example.com',
		frame: 'f-child',
	});
	const blocked = matcher.getAction(
		afterRemove,
		mod.STAGE_BEFORE_REQUEST,
		'allowed',
	);
	assert.equal(blocked.action?.type, 'block');
});

test('ExtensionMatcher handles collapse, withheld redirects, and modifyHeaders priority floor', () => {
	const collapseRule = rule({
		id: 1,
		priority: 2,
		action: { type: 'block' },
		condition: {
			urlFilter: '||img.example.com^',
			resourceTypes: ['image'],
		},
	});
	const redirectRule = rule({
		id: 2,
		priority: 2,
		action: {
			type: 'redirect',
			redirect: { url: 'https://mirror.example.com/x.js' },
		},
		condition: {
			urlFilter: '||orig.example.com^',
			resourceTypes: ['script'],
		},
	});
	const allowRule = rule({
		id: 3,
		priority: 5,
		action: { type: 'allow' },
		condition: { urlFilter: '||hdr.example.com^' },
	});
	const lowMod = rule({
		id: 4,
		priority: 4,
		action: {
			type: 'modifyHeaders',
			requestHeaders: [{ header: 'x-low', operation: 'set', value: '1' }],
		},
		condition: { urlFilter: '||hdr.example.com^' },
	});
	const highMod = rule({
		id: 5,
		priority: 7,
		action: {
			type: 'modifyHeaders',
			requestHeaders: [{ header: 'x-high', operation: 'set', value: '2' }],
		},
		condition: { urlFilter: '||hdr.example.com^' },
	});

	const matcher = new mod.ExtensionMatcher('ext-mod', 20);
	matcher.addOrUpdate([
		{
			id: 'rs1',
			priority: 1,
			rules: [collapseRule, redirectRule, allowRule, lowMod, highMod],
		},
	]);

	const imgReq = new mod.Params({
		url: 'https://img.example.com/a.png',
		type: 'image',
		method: 'GET',
		topHost: 'img.example.com',
	});
	assert.equal(
		matcher.getAction(imgReq, mod.STAGE_BEFORE_REQUEST, 'allowed').action?.type,
		'collapse',
	);

	const redirWithheld = new mod.Params({
		url: 'https://orig.example.com/a.js',
		type: 'script',
		method: 'GET',
		topHost: 'orig.example.com',
	});
	assert.deepEqual(
		matcher.getAction(redirWithheld, mod.STAGE_BEFORE_REQUEST, 'withheld'),
		{ action: null, withheld: true },
	);
	assert.deepEqual(
		matcher.getAction(redirWithheld, mod.STAGE_BEFORE_REQUEST, 'denied'),
		{ action: null, withheld: false },
	);

	const hdrReq = new mod.Params({
		url: 'https://hdr.example.com/api',
		type: 'xmlhttprequest',
		method: 'GET',
		topHost: 'hdr.example.com',
	});
	assert.equal(
		matcher.getAction(hdrReq, mod.STAGE_BEFORE_REQUEST, 'allowed').action?.type,
		'allow',
	);
	const mods = matcher.getModifyHeaders(hdrReq, mod.STAGE_BEFORE_REQUEST);
	assert.deepEqual(
		mods.map((m) => m.ruleId),
		[5],
	);
});
