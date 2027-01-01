import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadClientHints() {
	const outDir = join(
		tmpdir(),
		`stomp-ch-policy-allow-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'clientHints.mjs');
	await esbuild.build({
		entryPoints: ['src/server/clientHints.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('server clientHints: allowlistMatches wildcard prefix/suffix and length edges', async () => {
	const { mod, cleanup } = await loadClientHints();
	try {
		const list = {
			all: false,
			self: true,
			origins: [
				'https://exact.example.com',
				'https://*.sub.example.com',
				'http://*.local.test:8080',
			],
		};

		assert.equal(
			mod.allowlistMatches(list, 'https://self.test', 'https://self.test'),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				list,
				'https://exact.example.com',
				'https://self.test',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				list,
				'https://a.sub.example.com',
				'https://self.test',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				list,
				'https://a.b.sub.example.com',
				'https://self.test',
			),
			true,
		);
		// Scheme mismatch on wildcard pattern
		assert.equal(
			mod.allowlistMatches(
				list,
				'http://a.sub.example.com',
				'https://self.test',
			),
			false,
		);
		// Bare apex without leading dot does not match wildcard
		assert.equal(
			mod.allowlistMatches(
				list,
				'https://sub.example.com',
				'https://self.test',
			),
			false,
		);
		// Origin shorter than prefix + suffix must not match
		assert.equal(
			mod.allowlistMatches(list, 'https://.com', 'https://self.test'),
			false,
		);
		// Wildcard with explicit port
		assert.equal(
			mod.allowlistMatches(
				list,
				'http://app.local.test:8080',
				'https://self.test',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				list,
				'http://app.local.test:9090',
				'https://self.test',
			),
			false,
		);
		// Lookalike suffix without dot boundary does not match
		assert.equal(
			mod.allowlistMatches(
				list,
				'https://evilsub.example.com',
				'https://self.test',
			),
			false,
		);
	} finally {
		cleanup();
	}
});

test('server clientHints: parsePermissionsPolicy streams members without losing quotes, parens, or params', async () => {
	const { mod, cleanup } = await loadClientHints();
	try {
		assert.equal(mod.parsePermissionsPolicy(null).size, 0);
		assert.equal(mod.parsePermissionsPolicy('').size, 0);

		const header = [
			'geolocation=(self "https://a.example.com" "https://*.b.example.com");report-to=geo',
			'camera=()',
			'microphone=*;report-to=mic',
			'ignored-bare',
			'ch-ua-arch=(self "https://cdn.example.com")',
			'ch-viewport-width=self',
			'empty-trailing=,',
		].join(', ');

		const policy = mod.parsePermissionsPolicy(header);
		assert.equal(policy.size, 6);
		assert.deepEqual(policy.get('empty-trailing'), {
			all: false,
			self: false,
			origins: [],
		});
		assert.deepEqual(policy.get('geolocation'), {
			all: false,
			self: true,
			origins: ['https://a.example.com', 'https://*.b.example.com'],
		});
		assert.deepEqual(policy.get('camera'), {
			all: false,
			self: false,
			origins: [],
		});
		assert.deepEqual(policy.get('microphone'), {
			all: true,
			self: false,
			origins: [],
		});
		assert.deepEqual(policy.get('ch-ua-arch'), {
			all: false,
			self: true,
			origins: ['https://cdn.example.com'],
		});
		assert.deepEqual(policy.get('ch-viewport-width'), {
			all: false,
			self: true,
			origins: [],
		});

		// Comma inside quotes or parens must not split a member
		const quoted = mod.parsePermissionsPolicy(
			'fullscreen=("https://a.example.com" "https://b.example.com");foo="x,y", autoplay=*',
		);
		assert.equal(quoted.size, 2);
		assert.deepEqual(quoted.get('fullscreen'), {
			all: false,
			self: false,
			origins: ['https://a.example.com', 'https://b.example.com'],
		});
		assert.deepEqual(quoted.get('autoplay'), {
			all: true,
			self: false,
			origins: [],
		});
	} finally {
		cleanup();
	}
});
