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
		`stomp-ch-allowlist-test-${process.pid}-${Date.now()}`,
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

test('server clientHints: allowlistMatches, parsePermissionsPolicy, and parseAllowAttribute', async () => {
	const { mod, cleanup } = await loadClientHints();
	try {
		// allowlistMatches
		assert.equal(
			mod.allowlistMatches(
				{ all: true, self: false, origins: [] },
				'https://any.test',
				'https://self.test',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				{ all: false, self: true, origins: [] },
				'https://self.test',
				'https://self.test',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				{ all: false, self: true, origins: [] },
				'https://other.test',
				'https://self.test',
			),
			false,
		);
		assert.equal(
			mod.allowlistMatches(
				{ all: false, self: false, origins: ['https://*.example.com'] },
				'https://sub.example.com',
				'https://self.test',
			),
			true,
		);
		assert.equal(
			mod.allowlistMatches(
				{ all: false, self: false, origins: ['https://*.example.com'] },
				'http://sub.example.com',
				'https://self.test',
			),
			false,
		);

		// parsePermissionsPolicy
		assert.equal(mod.parsePermissionsPolicy(null).size, 0);
		const pp = mod.parsePermissionsPolicy(
			'camera=(self "https://cam.example" "https://*.sub.example"), mic=*, geo=()',
		);
		assert.deepEqual(pp.get('camera'), {
			all: false,
			self: true,
			origins: ['https://cam.example', 'https://*.sub.example'],
		});
		assert.deepEqual(pp.get('mic'), { all: true, self: false, origins: [] });
		assert.deepEqual(pp.get('geo'), { all: false, self: false, origins: [] });

		// parseAllowAttribute
		assert.equal(mod.parseAllowAttribute('', 'https://frame.test').size, 0);
		const allow = mod.parseAllowAttribute(
			"Camera; microphone 'self' 'src' https://ok.example; geo 'none'",
			'https://frame.test',
		);
		assert.deepEqual(allow.get('camera'), {
			all: false,
			self: false,
			origins: ['https://frame.test'],
		});
		assert.deepEqual(allow.get('microphone'), {
			all: false,
			self: true,
			origins: ['https://frame.test', 'https://ok.example'],
		});
		assert.deepEqual(allow.get('geo'), {
			all: false,
			self: false,
			origins: [],
		});
	} finally {
		cleanup();
	}
});
