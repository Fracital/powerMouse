import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'w21-twitch-deep-'));
	const entry = path.join(dir, 'entry.ts');
	const out = path.join(dir, 'bundle.mjs');
	const { writeFile } = await import('node:fs/promises');
	await writeFile(
		entry,
		`export { CallableMembrane, createHostMembraneAdapter } from ${JSON.stringify(path.resolve('src/realm/membrane.ts'))};
		export { createRestrictedWindowProxy, createSecurityError } from ${JSON.stringify(path.resolve('src/vdom/WindowProxy.ts'))};`,
		'utf8',
	);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
	});
	const mod = await import(pathToFileURL(out).href);
	return { mod, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function makeFakeRealmAdapter(id, { includeDomException = true } = {}) {
	return {
		id,
		TypeErrorCtor: TypeError,
		...(includeDomException ? { DOMExceptionCtor: DOMException } : {}),
		createWrappedFunction(invoke, name, length) {
			const fn = (...args) => invoke(args);
			Object.defineProperty(fn, 'name', { value: name, configurable: true });
			Object.defineProperty(fn, 'length', {
				value: length,
				configurable: true,
			});
			return fn;
		},
	};
}

test('CallableMembrane.toHostError and toRealmError preserve real DOMException identity for SecurityError', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const host = mod.createHostMembraneAdapter('host');
		const realm = makeFakeRealmAdapter('realm', { includeDomException: true });
		const membrane = new mod.CallableMembrane(host, realm);

		const secErr = mod.createSecurityError(
			'https://k.twitchcdn.net',
			'https://www.twitch.tv',
			'TextEncoder',
		);

		const hostOut = membrane.toHostError(secErr);
		assert.equal(hostOut instanceof DOMException, true);
		assert.equal(
			Object.prototype.toString.call(hostOut),
			'[object DOMException]',
		);
		assert.equal(hostOut.name, 'SecurityError');
		assert.equal(hostOut.code, 18);
		assert.equal(
			hostOut.message,
			'Blocked a frame with origin "https://k.twitchcdn.net" from accessing a cross-origin frame.',
		);

		const realmOut = membrane.toRealmError(secErr);
		assert.equal(realmOut instanceof DOMException, true);
		assert.equal(
			Object.prototype.toString.call(realmOut),
			'[object DOMException]',
		);
		assert.equal(realmOut.name, 'SecurityError');
		assert.equal(realmOut.code, 18);
		assert.equal(realmOut.message, secErr.message);
	} finally {
		await cleanup();
	}
});

test('CallableMembrane preserves DOMException identity for code=0 DOMExceptions like AbortError', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const host = mod.createHostMembraneAdapter('host');
		const realm = makeFakeRealmAdapter('realm', { includeDomException: true });
		const membrane = new mod.CallableMembrane(host, realm);

		const abortErr = new DOMException(
			'The operation was aborted.',
			'AbortError',
		);
		const hostOut = membrane.toHostError(abortErr);
		assert.equal(hostOut instanceof DOMException, true);
		assert.equal(hostOut.name, 'AbortError');
		assert.equal(hostOut.message, 'The operation was aborted.');
	} finally {
		await cleanup();
	}
});

test('CallableMembrane.toRealmError falls back to TypeError with preserved name/code/message when realm lacks DOMExceptionCtor', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const host = mod.createHostMembraneAdapter('host');
		const realm = makeFakeRealmAdapter('realm', { includeDomException: false });
		const membrane = new mod.CallableMembrane(host, realm);

		const secErr = mod.createSecurityError(
			'https://k.twitchcdn.net',
			'null',
			'TextEncoder',
		);
		const realmOut = membrane.toRealmError(secErr);
		assert.equal(realmOut instanceof TypeError, true);
		assert.equal(realmOut.name, 'SecurityError');
		assert.equal(realmOut.code, 18);
		assert.equal(realmOut.message, secErr.message);
	} finally {
		await cleanup();
	}
});

test('CallableMembrane still wraps non-DOM errors as TypeError with Cross-realm error prefix', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const host = mod.createHostMembraneAdapter('host');
		const realm = makeFakeRealmAdapter('realm', { includeDomException: true });
		const membrane = new mod.CallableMembrane(host, realm);

		const rangeErr = new RangeError('boom');
		const hostOut = membrane.toHostError(rangeErr);
		assert.equal(hostOut instanceof TypeError, true);
		assert.equal(hostOut instanceof DOMException, false);
		assert.equal(hostOut.message, 'Cross-realm error: RangeError: boom');
	} finally {
		await cleanup();
	}
});

test('RestrictedWindowProxy cross-origin TextEncoder access throws SecurityError DOMException preserved through membrane', async () => {
	const { mod, cleanup } = await loadModules();
	try {
		const proxy = mod.createRestrictedWindowProxy({
			getCallerOrigin: () => 'https://k.twitchcdn.net',
			getTargetOrigin: () => 'https://www.twitch.tv',
			isSameOrigin: () => false,
			navigateFn: () => {},
		});
		const host = mod.createHostMembraneAdapter('host');
		const realm = makeFakeRealmAdapter('realm', { includeDomException: true });
		const membrane = new mod.CallableMembrane(host, realm);

		let thrown;
		try {
			void proxy.TextEncoder;
		} catch (e) {
			thrown = e;
		}
		assert.ok(thrown);
		const crossed = membrane.toHostError(thrown);
		assert.equal(crossed instanceof DOMException, true);
		assert.equal(crossed.name, 'SecurityError');
		assert.equal(crossed.code, 18);
	} finally {
		await cleanup();
	}
});
