import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const bridgePath = `${outDir}bridge-null-init.mjs`;

await esbuild.build({
	stdin: {
		contents:
			"export { BridgeAnimationEvent, BridgeClipboardEvent, BridgeDragEvent, BridgeTransitionEvent } from './src/vdom/WorkerDomBridge.ts';",
		resolveDir: root,
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bridgePath,
	logLevel: 'silent',
});

const {
	BridgeAnimationEvent,
	BridgeClipboardEvent,
	BridgeDragEvent,
	BridgeTransitionEvent,
} = await import(pathToFileURL(bridgePath).href);

test('WorkerDomBridge event constructors coerce null init dicts and read fields once', () => {
	const animNull = new BridgeAnimationEvent('animationstart', null);
	assert.equal(animNull.animationName, '');
	assert.equal(animNull.elapsedTime, 0);
	assert.equal(animNull.pseudoElement, '');

	let animReads = 0;
	const anim = new BridgeAnimationEvent('animationend', {
		get animationName() {
			animReads++;
			return 'fade';
		},
	});
	assert.equal(animReads, 1);
	assert.equal(anim.animationName, 'fade');

	const transNull = new BridgeTransitionEvent('transitionend', null);
	assert.equal(transNull.propertyName, '');
	assert.equal(transNull.elapsedTime, 0);

	let propReads = 0;
	const trans = new BridgeTransitionEvent('transitionend', {
		get propertyName() {
			propReads++;
			return 'opacity';
		},
	});
	assert.equal(propReads, 1);
	assert.equal(trans.propertyName, 'opacity');

	const clip = new BridgeClipboardEvent('copy', null);
	assert.equal(clip.clipboardData, null);

	const drag = new BridgeDragEvent('dragstart', null);
	assert.equal(drag.dataTransfer, null);
});
