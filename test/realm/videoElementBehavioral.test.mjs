import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export { VirtualDocument } from './src/vdom/VirtualDOM.ts';
			export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements.ts';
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

const { VirtualDocument, createHtmlElementForTag } = mod;

describe('src/vdom/mdnHtmlElements.ts VirtualHTMLVideoElement behavioral', () => {
	test('clamps width and height, resolves poster URL, and toggles boolean attributes', () => {
		const doc = new VirtualDocument({ url: 'https://example.test/watch/page' });
		const video = createHtmlElementForTag(doc, 'video');

		assert.equal(video.width, 0);
		assert.equal(video.height, 0);
		assert.equal(video.videoWidth, 0);
		assert.equal(video.videoHeight, 0);
		assert.equal(video.poster, '');
		assert.equal(video.playsInline, false);
		assert.equal(video.disablePictureInPicture, false);

		video.width = 640.9;
		video.height = 360.2;
		assert.equal(video.width, 640);
		assert.equal(video.height, 360);
		assert.equal(video.getAttribute('width'), '640');
		assert.equal(video.getAttribute('height'), '360');

		video.width = -10;
		video.height = Number.NaN;
		assert.equal(video.width, 0);
		assert.equal(video.height, 0);

		video.poster = '../img/thumb.png';
		assert.equal(video.getAttribute('poster'), '../img/thumb.png');
		assert.equal(video.poster, 'https://example.test/img/thumb.png');

		video.playsInline = true;
		assert.equal(video.playsInline, true);
		assert.equal(video.hasAttribute('playsinline'), true);
		video.playsInline = false;
		assert.equal(video.hasAttribute('playsinline'), false);

		video.disablePictureInPicture = true;
		assert.equal(video.disablePictureInPicture, true);
		assert.equal(video.hasAttribute('disablepictureinpicture'), true);
		video.disablePictureInPicture = false;
		assert.equal(video.hasAttribute('disablepictureinpicture'), false);
	});
});
