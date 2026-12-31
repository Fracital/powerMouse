import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument } from './src/vdom/VirtualDOM';
				export { createHtmlElementForTag } from './src/vdom/mdnHtmlElements';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

test('VirtualHTMLMediaElement enforces finite currentTime, clamps negative to 0, and exposes defaults', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const video = createHtmlElementForTag(doc, 'video', 700);

	assert.equal(video.paused, true);
	assert.equal(video.currentTime, 0);
	assert.equal(Number.isNaN(video.duration), true);
	assert.equal(video.src, '');
	assert.equal(video.currentSrc, '');

	video.src = 'https://media.example/clip.mp4';
	assert.equal(video.currentSrc, 'https://media.example/clip.mp4');

	video.currentTime = 12.5;
	assert.equal(video.currentTime, 12.5);
	video.currentTime = -3;
	assert.equal(video.currentTime, 0);

	assert.throws(() => {
		video.currentTime = Infinity;
	}, TypeError);
	assert.throws(() => {
		video.currentTime = NaN;
	}, TypeError);
});

test('VirtualHTMLIFrameElement manages src, srcdoc, name, allow, width, height, and sandbox token list', async () => {
	const { VirtualDocument, createHtmlElementForTag } = await loadModules();
	const doc = new VirtualDocument();
	const iframe = createHtmlElementForTag(doc, 'iframe', 710);

	assert.equal(iframe.src, '');
	assert.equal(iframe.srcdoc, '');
	assert.equal(iframe.name, '');
	assert.equal(iframe.allow, '');

	iframe.src = 'https://frame.example/embed';
	iframe.srcdoc = '<p>hi</p>';
	iframe.name = 'embed-frame';
	iframe.allow = 'fullscreen';
	iframe.width = '640';
	iframe.height = '360';
	assert.equal(iframe.src, 'https://frame.example/embed');
	assert.equal(iframe.srcdoc, '<p>hi</p>');
	assert.equal(iframe.name, 'embed-frame');
	assert.equal(iframe.allow, 'fullscreen');
	assert.equal(iframe.width, '640');
	assert.equal(iframe.height, '360');

	iframe.sandbox.add('allow-scripts', 'allow-same-origin');
	assert.equal(iframe.sandbox.supports('allow-scripts'), true);
	assert.equal(iframe.sandbox.supports('allow-bogus'), false);
	assert.equal(iframe.sandbox.contains('allow-scripts'), true);
	assert.equal(iframe.sandbox.contains('allow-same-origin'), true);
});
