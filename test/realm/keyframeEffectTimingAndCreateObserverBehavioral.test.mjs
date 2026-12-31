import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualKeyframeEffect,
				VirtualMutationObserver,
			} from './src/vdom/VirtualDOM.ts';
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

const { VirtualDocument, VirtualKeyframeEffect, VirtualMutationObserver } = mod;

describe('src/vdom/VirtualDOM.ts VirtualKeyframeEffect timing and createMutationObserver behavioral', () => {
	test('VirtualKeyframeEffect getTiming, getComputedTiming, updateTiming, and option copying', () => {
		const doc = new VirtualDocument();
		const target = doc.createElement('div');

		const defaultEffect = new VirtualKeyframeEffect(target, {
			opacity: [0, 1],
		});
		assert.deepEqual(defaultEffect.getTiming(), {
			duration: 0,
			delay: 0,
			endDelay: 0,
			iterations: 1,
			iterationStart: 0,
			direction: 'normal',
			easing: 'linear',
			fill: 'auto',
		});

		const numericEffect = new VirtualKeyframeEffect(
			target,
			[{ opacity: 0 }, { opacity: 1 }],
			250,
		);
		const snap = numericEffect.getTiming();
		assert.equal(snap.duration, 250);
		snap.duration = 9999;
		assert.equal(numericEffect.getTiming().duration, 250);

		const frames = numericEffect.getKeyframes();
		assert.equal(frames.length, 2);
		frames[0].opacity = 0.5;
		assert.equal(numericEffect.getKeyframes()[0].opacity, 0);

		const customEffect = new VirtualKeyframeEffect(target, null, {
			duration: 200,
			delay: 50,
			endDelay: 10,
			iterations: 3,
			iterationStart: 0.5,
			direction: 'alternate',
			easing: 'ease-in-out',
			fill: 'forwards',
			pseudoElement: '::before',
			composite: 'add',
		});
		assert.equal(customEffect.pseudoElement, '::before');
		assert.equal(customEffect.composite, 'add');
		assert.deepEqual(customEffect.getComputedTiming(), {
			duration: 200,
			delay: 50,
			endDelay: 10,
			iterations: 3,
			iterationStart: 0.5,
			direction: 'alternate',
			easing: 'ease-in-out',
			fill: 'forwards',
			activeDuration: 600,
			localTime: null,
			progress: null,
			currentIteration: null,
		});

		customEffect.updateTiming({ duration: 'auto', iterations: 4 });
		assert.equal(customEffect.getComputedTiming().activeDuration, 0);
		customEffect.updateTiming({ duration: 150 });
		assert.equal(customEffect.getComputedTiming().activeDuration, 600);
	});

	test('VirtualDocument.createMutationObserver returns a working VirtualMutationObserver', async () => {
		const doc = new VirtualDocument();
		const root = doc.createElement('div');
		const seen = [];
		const observer = doc.createMutationObserver((records) => {
			for (const r of records) seen.push(r);
		});
		assert.equal(observer instanceof VirtualMutationObserver, true);

		observer.observe(root, { attributes: true, childList: true });
		root.setAttribute('data-k', 'v');
		const child = doc.createElement('span');
		root.appendChild(child);

		const taken = observer.takeRecords();
		assert.equal(taken.length, 2);
		assert.equal(taken[0].type, 'attributes');
		assert.equal(taken[0].attributeName, 'data-k');
		assert.equal(taken[1].type, 'childList');
		assert.equal(taken[1].addedNodes[0], child);
		assert.equal(seen.length, 0);

		root.setAttribute('data-k', 'v2');
		await Promise.resolve();
		assert.equal(seen.length, 1);
		assert.equal(seen[0].type, 'attributes');
		assert.equal(seen[0].attributeName, 'data-k');
		observer.disconnect();
	});
});
