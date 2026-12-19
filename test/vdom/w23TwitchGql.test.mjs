import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let cachedPromise = null;
let cachedDir = null;

async function loadModules() {
	if (!cachedPromise) {
		cachedPromise = (async () => {
			cachedDir = await mkdtemp(path.join(os.tmpdir(), 'w23-twitch-gql-'));
			const entry = path.join(cachedDir, 'entry.ts');
			const out = path.join(cachedDir, 'bundle.mjs');
			await writeFile(
				entry,
				`export { VirtualBlob } from ${JSON.stringify(path.resolve('src/realm/mdnWebPlatform.ts'))};
				export { VirtualDocument } from ${JSON.stringify(path.resolve('src/vdom/VirtualDOM.ts'))};
				export { installWorkerDomGlobals } from ${JSON.stringify(path.resolve('src/vdom/WorkerDomBridge.ts'))};`,
				'utf8',
			);
			await esbuild.build({
				entryPoints: [entry],
				bundle: true,
				format: 'esm',
				platform: 'node',
				outfile: out,
				logLevel: 'silent',
			});
			return import(pathToFileURL(out).href);
		})();
	}
	return cachedPromise;
}

test.after(async () => {
	if (cachedDir) {
		await rm(cachedDir, { recursive: true, force: true });
		cachedDir = null;
	}
});

function makeBoundTarget(mod) {
	const doc = new mod.VirtualDocument('https://www.twitch.tv/');
	const target = {};
	const bridge = mod.installWorkerDomGlobals(target, {
		doc,
		url: 'https://www.twitch.tv/',
	});
	return { target, bridge };
}

function waitForEvent(fr, eventName) {
	return new Promise((resolve) => {
		fr.addEventListener(eventName, (ev) => resolve(ev), { once: true });
	});
}

test('w23: FileReader reads host Blob via readAsText/readAsDataURL/readAsArrayBuffer/readAsBinaryString', async () => {
	const mod = await loadModules();
	const { target, bridge } = makeBoundTarget(mod);
	try {
		const hostBlob = new target.Blob(['hello twitch'], { type: 'text/plain' });

		const frText = new target.FileReader();
		const textDone = waitForEvent(frText, 'load');
		frText.readAsText(hostBlob);
		assert.equal(frText.readyState, 1);
		await textDone;
		assert.equal(frText.readyState, 2);
		assert.equal(frText.result, 'hello twitch');

		const frData = new target.FileReader();
		const dataDone = waitForEvent(frData, 'load');
		frData.readAsDataURL(hostBlob);
		await dataDone;
		assert.equal(
			frData.result,
			`data:text/plain;base64,${Buffer.from('hello twitch').toString('base64')}`,
		);

		const frBuf = new target.FileReader();
		const bufDone = waitForEvent(frBuf, 'load');
		frBuf.readAsArrayBuffer(hostBlob);
		await bufDone;
		assert.ok(frBuf.result instanceof ArrayBuffer);
		assert.equal(Buffer.from(frBuf.result).toString('utf8'), 'hello twitch');

		const frBin = new target.FileReader();
		const binDone = waitForEvent(frBin, 'load');
		frBin.readAsBinaryString(hostBlob);
		await binDone;
		assert.equal(frBin.result, 'hello twitch');
	} finally {
		bridge.dispose();
	}
});

test('w23: FileReader still reads VirtualBlob and rejects non-Blob inputs', async () => {
	const mod = await loadModules();
	const { target, bridge } = makeBoundTarget(mod);
	try {
		const vblob = new mod.VirtualBlob(['vblob-ok'], { type: 'text/plain' });
		const fr = new target.FileReader();
		const done = waitForEvent(fr, 'load');
		fr.readAsText(vblob);
		await done;
		assert.equal(fr.result, 'vblob-ok');

		const frBad = new target.FileReader();
		assert.throws(
			() => frBad.readAsText({ notABlob: true }),
			/parameter 1 is not of type 'Blob'/,
		);
		assert.throws(
			() => frBad.readAsText(null),
			/parameter 1 is not of type 'Blob'/,
		);
	} finally {
		bridge.dispose();
	}
});

test('w23: FileReader enforces InvalidStateError while loading and aborts in-flight host Blob reads', async () => {
	const mod = await loadModules();
	const { target, bridge } = makeBoundTarget(mod);
	try {
		const fr = new target.FileReader();
		const blob = new target.Blob(['abort-me'], { type: 'text/plain' });
		let sawAbort = false;
		let sawLoad = false;
		let sawLoadEnd = false;
		fr.addEventListener('abort', () => {
			sawAbort = true;
		});
		fr.addEventListener('load', () => {
			sawLoad = true;
		});
		fr.addEventListener('loadend', () => {
			sawLoadEnd = true;
		});

		fr.readAsText(blob);
		assert.equal(fr.readyState, 1);
		assert.throws(
			() => fr.readAsText(blob),
			(err) => err && err.name === 'InvalidStateError',
		);

		fr.abort();
		assert.equal(fr.readyState, 2);
		assert.equal(fr.result, null);
		assert.equal(sawAbort, true);
		assert.equal(sawLoadEnd, true);

		// Wait a few ticks to confirm aborted read never fires 'load'.
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(sawLoad, false);
	} finally {
		bridge.dispose();
	}
});

test('w23: FileReader handles rejected host Blob.arrayBuffer() with error + loadend', async () => {
	const mod = await loadModules();
	const { target, bridge } = makeBoundTarget(mod);
	try {
		const fr = new target.FileReader();
		const badBlob = {
			size: 4,
			type: 'text/plain',
			arrayBuffer: () => Promise.reject(new Error('disk read failure')),
		};
		const events = [];
		fr.addEventListener('error', () => events.push('error'));
		fr.addEventListener('loadend', () => events.push('loadend'));
		const ended = waitForEvent(fr, 'loadend');
		fr.readAsText(badBlob);
		await ended;
		assert.equal(fr.readyState, 2);
		assert.equal(fr.result, null);
		assert.equal(fr.error?.name, 'NotReadableError');
		assert.deepEqual(events, ['error', 'loadend']);
	} finally {
		bridge.dispose();
	}
});
