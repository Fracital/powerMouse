import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entryPoint, label) {
	const outDir = join(
		tmpdir(),
		`stomp-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${label}.mjs`);
	await esbuild.build({
		entryPoints: [entryPoint],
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

test('errorMessages: messageOf and ErrorMessages cover read, call, callValue, and construct', async () => {
	const { mod, cleanup } = await loadModule(
		'src/inject/errorMessages.ts',
		'errorMessages',
	);
	try {
		assert.equal(mod.messageOf(new Error('boom')), 'boom');
		assert.equal(mod.messageOf({ message: 42 }), '42');
		assert.equal(mod.messageOf('plain'), 'plain');
		assert.equal(
			mod.messageOf({
				get message() {
					throw new Error('bad getter');
				},
			}),
			'',
		);

		class FakeTypeError extends TypeError {}
		const em = new mod.default({ global: { TypeError: FakeTypeError } });
		const err = em.error('custom');
		assert.ok(err instanceof FakeTypeError);
		assert.equal(err.message, 'custom');

		const readNull = em.read(null, 'foo');
		assert.ok(readNull instanceof FakeTypeError);
		assert.match(readNull.message, /null/);

		const readUndef = em.read(undefined, 'bar');
		assert.ok(readUndef instanceof FakeTypeError);
		assert.match(readUndef.message, /undefined/);

		assert.equal(
			em.call((a, b) => a + b, null, [2, 3], null),
			5,
		);
		assert.throws(() => em.call(123, null, [], null), TypeError);
		assert.equal(
			em.callValue((x) => x * 2, [4], null),
			8,
		);
		assert.throws(() => em.callValue('not-fn', [], null), TypeError);

		class Box {
			constructor(v) {
				this.v = v;
			}
		}
		assert.equal(em.construct(Box, [7], null).v, 7);
		assert.throws(() => em.construct({}, [], null), TypeError);
	} finally {
		cleanup();
	}
});

test('sites: learnSites and knownSite handle empty, prototype keys, hits, misses, and MAX_HOSTS reset', async () => {
	const { mod, cleanup } = await loadModule('src/inject/sites.ts', 'sites');
	try {
		assert.equal(mod.learnSites(null), false);
		assert.equal(mod.learnSites(['only-host']), false);
		assert.equal(mod.knownSite(123, 0), undefined);

		const beforeKnown = mod.siteAnswers.known;
		assert.equal(mod.knownSite('', 0), null);
		assert.equal(mod.siteAnswers.known, beforeKnown + 1);

		const beforeAsked = mod.siteAnswers.asked;
		assert.equal(mod.knownSite('toString', 0), undefined);
		assert.equal(mod.knownSite('constructor', 1), undefined);
		assert.equal(mod.siteAnswers.asked, beforeAsked + 2);

		// Valid SiteFacts tuple: [host, dStart, dEnd, sStart, sEnd] per label.
		const makeFacts = (host, domain, suffix) => {
			const out = [host];
			let pos = 0;
			while (pos >= 0 && pos < host.length) {
				const sub = host.slice(pos);
				const dAt =
					domain && sub.endsWith(domain) ? host.length - domain.length : -1;
				const sAt =
					suffix && sub.endsWith(suffix) ? host.length - suffix.length : -1;
				out.push(
					dAt >= 0 && dAt >= pos ? dAt : -1,
					dAt >= 0 && dAt >= pos ? host.length : -1,
					sAt >= 0 && sAt >= pos ? sAt : -1,
					sAt >= 0 && sAt >= pos ? host.length : -1,
				);
				const nextDot = host.indexOf('.', pos);
				if (nextDot < 0) break;
				pos = nextDot + 1;
			}
			return out;
		};

		assert.equal(
			mod.learnSites(makeFacts('sub.example.com', 'example.com', 'com')),
			true,
		);
		assert.equal(mod.knownSite('sub.example.com', 0), 'example.com');
		assert.equal(mod.knownSite('sub.example.com', 1), 'com');

		// Learning > MAX_HOSTS (16) clears earlier entries.
		for (let i = 0; i < 18; i++) {
			assert.equal(
				mod.learnSites(
					makeFacts(`s.h${i}.example`, `h${i}.example`, 'example'),
				),
				true,
			);
		}
		assert.equal(mod.knownSite('sub.example.com', 0), undefined);
		assert.equal(mod.knownSite('s.h17.example', 0), 'h17.example');
	} finally {
		cleanup();
	}
});
