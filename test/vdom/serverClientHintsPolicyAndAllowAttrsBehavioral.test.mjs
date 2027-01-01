import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadClientHints() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					allowlistMatches,
					parsePermissionsPolicy,
					parseAllowAttribute,
					policyAllows,
					metaHints,
				} from './src/server/clientHints.ts';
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

const ch = await loadClientHints();

describe('src/server/clientHints.ts policy and allowlist edge cases', () => {
	test('parsePermissionsPolicy handles inner lists, params, wildcards, and invalid origins', () => {
		const policy = ch.parsePermissionsPolicy(
			'ch-dpr=(self "https://*.cdn.test" "ftp://bad.test");param=1, ch-width=*;x=2, ch-lang=("https://a.test" "https://b.test"',
		);
		assert.deepEqual(policy.get('ch-dpr'), {
			all: false,
			self: true,
			origins: ['https://*.cdn.test'],
		});
		assert.deepEqual(policy.get('ch-width'), {
			all: true,
			self: false,
			origins: [],
		});
		assert.deepEqual(policy.get('ch-lang'), {
			all: false,
			self: false,
			origins: ['https://a.test', 'https://b.test'],
		});

		assert.equal(
			ch.allowlistMatches(
				policy.get('ch-dpr'),
				'https://img.cdn.test',
				'https://self.test',
			),
			true,
		);
		assert.equal(
			ch.allowlistMatches(
				policy.get('ch-dpr'),
				'https://cdn.test',
				'https://self.test',
			),
			false,
		);
		assert.equal(
			ch.allowlistMatches(
				policy.get('ch-dpr'),
				'https://self.test',
				'https://self.test',
			),
			true,
		);
	});

	test('parseAllowAttribute handles bare features, quoted tokens, case folding, and none', () => {
		const map = ch.parseAllowAttribute(
			"CH-DPR; ch-width 'self' 'src' https://other.test data:invalid; ch-lang 'none'; ; camera *",
			'https://frame.test',
		);
		assert.deepEqual(map.get('ch-dpr'), {
			all: false,
			self: false,
			origins: ['https://frame.test'],
		});
		assert.deepEqual(map.get('ch-width'), {
			all: false,
			self: true,
			origins: ['https://frame.test', 'https://other.test'],
		});
		assert.deepEqual(map.get('ch-lang'), {
			all: false,
			self: false,
			origins: [],
		});
		assert.deepEqual(map.get('camera'), {
			all: true,
			self: false,
			origins: [],
		});
	});

	test('policyAllows enforces disabled > declared > default precedence and metaHints merges tags', () => {
		const policy = {
			self: 'https://self.test',
			disabled: new Set(['ch-ua']),
			declared: new Map([
				['ch-dpr', { all: false, self: false, origins: ['https://cdn.test'] }],
			]),
		};
		assert.equal(ch.policyAllows(policy, 'ch-ua', 'https://self.test'), false);
		assert.equal(ch.policyAllows(policy, 'ch-dpr', 'https://cdn.test'), true);
		assert.equal(ch.policyAllows(policy, 'ch-dpr', 'https://self.test'), false);
		// Low-entropy feature enabled for all by default when not disabled/declared
		assert.equal(
			ch.policyAllows(policy, 'ch-ua-mobile', 'https://third.test'),
			true,
		);
		// High-entropy feature defaults to self only
		assert.equal(
			ch.policyAllows(policy, 'ch-device-memory', 'https://self.test'),
			true,
		);
		assert.equal(
			ch.policyAllows(policy, 'ch-device-memory', 'https://third.test'),
			false,
		);

		const hints = ch.metaHints(
			`<meta name="description" content="accept-ch">
			<meta http-equiv=Accept-CH content='Sec-CH-DPR, Sec-CH-Width, sec-ch-dpr'>
			<meta http-equiv="delegate-ch" content="sec-ch-dpr https://a.test">
			<meta http-equiv='DELEGATE-CH' content="sec-ch-dpr https://b.test">`,
		);
		assert.deepEqual(hints.accept, ['sec-ch-dpr', 'sec-ch-width']);
		assert.deepEqual(hints.delegate.get('sec-ch-dpr'), [
			'https://a.test',
			'https://b.test',
		]);
	});
});
