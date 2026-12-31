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

test('ExtensionMatcher upgradeScheme, regexSubstitution redirect, self-redirect, and websocket guards', () => {
	const upgradeRule = rule({
		id: 1,
		priority: 1,
		action: { type: 'upgradeScheme' },
		condition: {
			urlFilter: '||up.example.com^',
			resourceTypes: ['main_frame'],
		},
	});
	const regexRedirect = rule({
		id: 2,
		priority: 2,
		action: {
			type: 'redirect',
			redirect: {
				regexSubstitution: 'https://cdn.example.com/v2/\\1',
			},
		},
		condition: {
			regexFilter: '^https://old\\.example\\.com/v1/([a-z0-9]+)$',
			resourceTypes: ['script', 'websocket'],
		},
	});
	const selfRedirect = rule({
		id: 3,
		priority: 3,
		action: {
			type: 'redirect',
			redirect: { url: 'https://self.example.com/same' },
		},
		condition: { urlFilter: '||self.example.com/same|' },
	});
	const jsRedirect = rule({
		id: 4,
		priority: 4,
		action: {
			type: 'redirect',
			redirect: {
				regexSubstitution: 'javascript:\\1',
			},
		},
		condition: {
			regexFilter: '^https://js\\.example\\.com/(.*)$',
			resourceTypes: ['script'],
		},
	});

	const matcher = new mod.ExtensionMatcher('ext-redir', 1);
	matcher.addOrUpdate([
		{
			id: 'rs1',
			priority: 1,
			rules: [upgradeRule, regexRedirect, selfRedirect, jsRedirect],
		},
	]);

	// upgradeScheme upgrades http to https, ignores already https.
	const httpReq = new mod.Params({
		url: 'http://up.example.com/page',
		type: 'main_frame',
		method: 'GET',
		topHost: 'up.example.com',
	});
	assert.deepEqual(
		matcher.getAction(httpReq, mod.STAGE_BEFORE_REQUEST, 'allowed').action
			?.redirectUrl,
		'https://up.example.com/page',
	);
	const httpsReq = new mod.Params({
		url: 'https://up.example.com/page',
		type: 'main_frame',
		method: 'GET',
		topHost: 'up.example.com',
	});
	assert.equal(
		matcher.getAction(httpsReq, mod.STAGE_BEFORE_REQUEST, 'allowed').action,
		null,
	);

	// regexSubstitution redirects script, skips websocket.
	const scriptReq = new mod.Params({
		url: 'https://old.example.com/v1/abc123',
		type: 'script',
		method: 'GET',
		topHost: 'old.example.com',
	});
	assert.equal(
		matcher.getAction(scriptReq, mod.STAGE_BEFORE_REQUEST, 'allowed').action
			?.redirectUrl,
		'https://cdn.example.com/v2/abc123',
	);
	const wsReq = new mod.Params({
		url: 'https://old.example.com/v1/abc123',
		type: 'websocket',
		method: 'GET',
		topHost: 'old.example.com',
	});
	assert.equal(
		matcher.getAction(wsReq, mod.STAGE_BEFORE_REQUEST, 'allowed').action,
		null,
	);

	// Self-redirect and javascript: substitution are ignored.
	const sameReq = new mod.Params({
		url: 'https://self.example.com/same',
		type: 'script',
		method: 'GET',
		topHost: 'self.example.com',
	});
	assert.equal(
		matcher.getAction(sameReq, mod.STAGE_BEFORE_REQUEST, 'allowed').action,
		null,
	);
	const jsReq = new mod.Params({
		url: 'https://js.example.com/alert(1)',
		type: 'script',
		method: 'GET',
		topHost: 'js.example.com',
	});
	assert.equal(
		matcher.getAction(jsReq, mod.STAGE_BEFORE_REQUEST, 'allowed').action,
		null,
	);
});

test('ExtensionMatcher hostAccessAlwaysRequired withholds block until host access is allowed', () => {
	const blockRule = rule({
		id: 1,
		priority: 1,
		action: { type: 'block' },
		condition: { urlFilter: '||gated.example.com^' },
	});
	const matcher = new mod.ExtensionMatcher('ext-gated', 2, {
		hostAccessAlwaysRequired: true,
	});
	matcher.addOrUpdate([{ id: 'rs1', priority: 1, rules: [blockRule] }]);

	const req = new mod.Params({
		url: 'https://gated.example.com/data',
		type: 'xmlhttprequest',
		method: 'GET',
		topHost: 'gated.example.com',
	});
	assert.deepEqual(
		matcher.getAction(req, mod.STAGE_BEFORE_REQUEST, 'withheld'),
		{ action: null, withheld: true },
	);
	assert.equal(
		matcher.getAction(req, mod.STAGE_BEFORE_REQUEST, 'allowed').action?.type,
		'block',
	);
});
