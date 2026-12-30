import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadW3() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w374-beh-'));
	const out = path.join(dir, 'w3.mjs');
	await build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const w3 = await import(pathToFileURL(out).href);
	return {
		w3,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('Wave3 event subclasses initialize fields and defaults cleanly', async () => {
	const { w3, cleanup } = await loadW3();
	try {
		const dt = new w3.VirtualDataTransfer();
		dt.setData('text/plain', 'clip');

		const clipEv = new w3.VirtualClipboardEvent('copy', { clipboardData: dt });
		assert.equal(clipEv.type, 'copy');
		assert.equal(clipEv.clipboardData, dt);

		const dragEv = new w3.VirtualDragEvent('drop', {
			clientX: 10,
			clientY: 20,
			dataTransfer: dt,
		});
		assert.equal(dragEv.clientX, 10);
		assert.equal(dragEv.clientY, 20);
		assert.equal(dragEv.dataTransfer, dt);

		const animEv = new w3.VirtualAnimationEvent('animationend', {
			animationName: 'fade',
			elapsedTime: 1.5,
			pseudoElement: '::before',
		});
		assert.equal(animEv.animationName, 'fade');
		assert.equal(animEv.elapsedTime, 1.5);
		assert.equal(animEv.pseudoElement, '::before');

		const transEv = new w3.VirtualTransitionEvent('transitionend', {
			propertyName: 'opacity',
			elapsedTime: 0.3,
		});
		assert.equal(transEv.propertyName, 'opacity');
		assert.equal(transEv.elapsedTime, 0.3);

		const buEv = new w3.VirtualBeforeUnloadEvent('beforeunload');
		buEv.returnValue = 'leave?';
		assert.equal(buEv.returnValue, 'leave?');

		const ptEv = new w3.VirtualPageTransitionEvent('pageshow', {
			persisted: true,
		});
		assert.equal(ptEv.persisted, true);

		const cspEv = new w3.VirtualSecurityPolicyViolationEvent(
			'securitypolicyviolation',
			{
				blockedURI: 'https://evil.example/x.js',
				violatedDirective: 'script-src',
				disposition: 'enforce',
				statusCode: 200,
			},
		);
		assert.equal(cspEv.blockedURI, 'https://evil.example/x.js');
		assert.equal(cspEv.violatedDirective, 'script-src');
		assert.equal(cspEv.disposition, 'enforce');
		assert.equal(cspEv.statusCode, 200);
	} finally {
		await cleanup();
	}
});
