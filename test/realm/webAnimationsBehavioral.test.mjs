import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				VirtualDocument,
				VirtualDocumentTimeline,
				VirtualKeyframeEffect,
				VirtualAnimation,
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

const {
	VirtualDocument,
	VirtualDocumentTimeline,
	VirtualKeyframeEffect,
	VirtualAnimation,
} = mod;

describe('src/vdom/VirtualDOM.ts Web Animations behavioral', () => {
	test('VirtualDocumentTimeline and VirtualKeyframeEffect normalize timing and keyframes', () => {
		const defaultTl = new VirtualDocumentTimeline();
		assert.equal(defaultTl.originTime, 0);
		assert.equal(typeof defaultTl.currentTime, 'number');
		assert.ok(defaultTl.currentTime >= 0);

		const nanTl = new VirtualDocumentTimeline({ originTime: Number.NaN });
		assert.equal(nanTl.originTime, 0);

		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		const effect = new VirtualKeyframeEffect(
			el,
			{
				opacity: ['0', '1'],
				transform: ['translateX(0px)', 'translateX(50px)', 'translateX(100px)'],
				easing: 'ease-in',
			},
			{
				duration: 200,
				iterations: 3,
				fill: 'forwards',
				pseudoElement: '::before',
				composite: 'add',
			},
		);

		assert.equal(effect.target, el);
		assert.equal(effect.pseudoElement, '::before');
		assert.equal(effect.composite, 'add');

		const frames = effect.getKeyframes();
		assert.equal(frames.length, 3);
		assert.equal(frames[0].opacity, '0');
		assert.equal(frames[1].opacity, '1');
		assert.equal(frames[2].opacity, '1');
		assert.equal(frames[0].easing, 'ease-in');

		const computed = effect.getComputedTiming();
		assert.equal(computed.duration, 200);
		assert.equal(computed.iterations, 3);
		assert.equal(computed.activeDuration, 600);
		assert.equal(computed.progress, null);

		effect.updateTiming({ duration: 500 });
		assert.equal(effect.getComputedTiming().activeDuration, 1500);

		effect.setKeyframes([
			{ opacity: '0.2', offset: 1 },
			{ opacity: '0.8', offset: 0 },
		]);
		assert.equal(effect._getBoundaryKeyframe(true)?.opacity, '0.8');
		assert.equal(effect._getBoundaryKeyframe(false)?.opacity, '0.2');
	});

	test('VirtualAnimation handles finish, cancel, commitStyles, playbackRate, and persist', async () => {
		const doc = new VirtualDocument();
		const el = doc.createElement('div');
		const tl = new VirtualDocumentTimeline();
		const effect = new VirtualKeyframeEffect(
			el,
			[
				{ opacity: '0', '--x': '0px' },
				{ opacity: '1', '--x': '10px' },
			],
			{
				duration: 500,
				fill: 'forwards',
				direction: 'alternate',
				iterations: 2,
			},
		);

		const anim = new VirtualAnimation(effect, tl);
		assert.equal(anim.playState, 'running');

		let onFinishCalls = 0;
		let eventFinishCalls = 0;
		anim.onfinish = () => {
			onFinishCalls += 1;
		};
		anim.addEventListener('finish', () => {
			eventFinishCalls += 1;
		});

		const finishedPromise = anim.finished;
		anim.finish();
		assert.equal(await finishedPromise, anim);
		assert.equal(anim.playState, 'finished');
		assert.equal(anim.currentTime, 500);
		assert.equal(onFinishCalls, 1);
		assert.equal(eventFinishCalls, 1);
		// alternate with even iterations ends at the start keyframe
		assert.equal(el.style.getPropertyValue('opacity'), '0');
		assert.equal(el.style.getPropertyValue('--x'), '0px');

		// reversing playbackRate flips the final boundary to the end keyframe
		anim.reverse();
		assert.equal(anim.playbackRate, -1);
		anim.commitStyles();
		assert.equal(el.style.getPropertyValue('opacity'), '1');
		assert.equal(el.style.getPropertyValue('--x'), '10px');

		anim.updatePlaybackRate(2);
		assert.equal(anim.playbackRate, 2);
		anim.persist();
		assert.equal(anim.replaceState, 'persisted');

		// pause at start commits the start keyframe of the first iteration
		anim.play();
		anim.pause();
		anim.currentTime = 0;
		anim.commitStyles();
		assert.equal(el.style.getPropertyValue('opacity'), '0');

		// alternate-reverse with even iterations also starts at the end keyframe
		effect.updateTiming({ direction: 'alternate-reverse' });
		anim.commitStyles();
		assert.equal(el.style.getPropertyValue('opacity'), '1');

		// cancel rejects the pending finished promise with AbortError
		anim.play();
		const cancelPromise = anim.finished;
		let onCancelCalls = 0;
		let eventCancelCalls = 0;
		anim.oncancel = () => {
			onCancelCalls += 1;
		};
		anim.addEventListener('cancel', () => {
			eventCancelCalls += 1;
		});
		anim.cancel();
		assert.equal(anim.playState, 'idle');
		assert.equal(anim.currentTime, null);
		assert.equal(onCancelCalls, 1);
		assert.equal(eventCancelCalls, 1);
		await assert.rejects(cancelPromise, (err) => err?.name === 'AbortError');
	});
});
