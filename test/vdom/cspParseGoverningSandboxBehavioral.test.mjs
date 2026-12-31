import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				enforcesCode,
				governing,
				parsePolicies,
				policySandbox,
				trustedTypesRequired,
			} from './src/csp.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	enforcesCode,
	governing,
	parsePolicies,
	policySandbox,
	trustedTypesRequired,
} = mod;

describe('src/csp.ts parsePolicies, governing, policySandbox, enforcesCode, and trustedTypesRequired behavioral', () => {
	test('parsePolicies handles single and comma-separated policies and governing follows fallback chain', () => {
		const single = parsePolicies(
			"default-src 'self'; script-src 'self' https://cdn.example; img-src *",
			'enforce',
			'header',
		);
		assert.equal(single.length, 1);
		assert.deepEqual(governing(single[0], 'script-src'), {
			name: 'script-src',
			sources: ["'self'", 'https://cdn.example'],
		});
		assert.deepEqual(governing(single[0], 'style-src'), {
			name: 'default-src',
			sources: ["'self'"],
		});
		assert.equal(governing(single[0], 'base-uri'), null);

		const multi = parsePolicies(
			"default-src 'none', script-src 'unsafe-inline'",
			'enforce',
			'header',
		);
		assert.equal(multi.length, 2);
		assert.deepEqual(governing(multi[0], 'default-src'), {
			name: 'default-src',
			sources: ["'none'"],
		});
		assert.deepEqual(governing(multi[1], 'script-src'), {
			name: 'script-src',
			sources: ["'unsafe-inline'"],
		});
	});

	test('policySandbox intersects sandbox tokens, enforcesCode and trustedTypesRequired respect disposition', () => {
		const sandboxed = parsePolicies(
			'sandbox allow-scripts allow-same-origin, sandbox allow-scripts allow-forms',
			'enforce',
			'header',
		);
		const tokens = policySandbox(sandboxed);
		assert.ok(tokens instanceof Set);
		assert.deepEqual([...tokens], ['allow-scripts']);

		const noSandbox = parsePolicies("default-src 'self'", 'enforce', 'header');
		assert.equal(policySandbox(noSandbox), null);

		const reportOnly = parsePolicies(
			"script-src 'none'; require-trusted-types-for 'script'",
			'report',
			'header',
		);
		assert.equal(enforcesCode(reportOnly), true);
		assert.equal(trustedTypesRequired(reportOnly), 'report');

		const enforced = parsePolicies(
			"script-src 'self'; require-trusted-types-for 'script'",
			'enforce',
			'header',
		);
		assert.equal(enforcesCode(enforced), true);
		assert.equal(trustedTypesRequired(enforced), 'enforce');

		const imgOnly = parsePolicies("img-src 'self'", 'enforce', 'header');
		assert.equal(enforcesCode(imgOnly), false);
		assert.equal(trustedTypesRequired(imgOnly), null);
	});
});
