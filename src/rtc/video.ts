// A connection's video in the worker (docs/webrtc-over-wisp.md, section
// 16). As with sound (audio.ts), the page hands over the two ends of a
// track as streams: a MediaStreamTrackProcessor's readable of what it
// sends, a MediaStreamTrackGenerator's writable for what it receives. Here
// the pictures are encoded and decoded with WebCodecs, and the stack
// packetizes and depacketizes; what crosses to it is whole encoded frames
// with their RTP time on the 90 kHz clock.
import type { FrameWriter, Received, SenderStats } from './audio';
import { samePayload, type Payload } from './formats';
import {
	ABSENT,
	FLAG_CONTIGUOUS,
	FLAG_DESCRIBED,
	FLAG_KEYFRAME,
	FLAG_PART,
	type Svc,
} from './records';

const DIGIT_LUT: string[] = new Array(100);
for (let i = 0; i < 10; i++) DIGIT_LUT[i] = '0' + i;
for (let i = 10; i < 100; i++) DIGIT_LUT[i] = '' + i;

/** video RTP time: 90 kHz, units a microsecond */
const VIDEO_UNITS = 0.09;
/**
 * Frames an encoder or a decoder may have waiting: past it the picture
 * is behind, and a frame is let go rather than queued (Chrome's realtime
 * encoder drops frames the same way)
 */
const ENCODE_QUEUE = 2;
const DECODE_QUEUE = 8;
const EMPTY_DEPS: number[] = [];
/**
 * The least time between two keyframe requests of a receiver: Chrome's
 * receive stream asks again no sooner (kMaxWaitForKeyFrameMs)
 */
const KEYFRAME_WAIT_MS = 200;
/**
 * How far ahead of its bitrate an encoder may run before pictures are let
 * go, in seconds of that bitrate. WebCodecs' encoders do not keep to a
 * bitrate on a picture that is hard to compress (noise at 320x180 came
 * out at twice its bitrate, measured); Chrome's sender lets pictures go
 * instead (its frame dropper), and so does this.
 */
const DROP_WINDOW = 0.25;
/** the least a picture's side is scaled down to (WebRTC's kMinLayerSize) */
const MIN_SIDE = 16;
/** how often the encoder's bitrate follows the estimate, at most, when it rises */
const RETUNE_MS = 500;
/** the least a sending picture is given (WebRTC's kDefaultMinVideoBitrateBps) */
export const MIN_BITRATE = 30000;
/**
 * The color-space RTP extension's numbers (ITU-T H.273) for WebCodecs'
 * names. Chrome's encoder says what it encoded in (156 encodes a canvas in
 * BT.709 at full range, 152 in BT.601 at limited range, measured), its
 * sender states it in the extension, and its receiver reads a picture
 * without one as BT.601 at limited range: so the extension goes with each
 * keyframe, and a received picture is decoded as its extension says.
 */
const PRIMARIES: Record<string, number> = {
	bt709: 1,
	bt470bg: 5,
	smpte170m: 6,
	bt2020: 9,
	smpte432: 12,
};
const TRANSFERS: Record<string, number> = {
	bt709: 1,
	smpte170m: 6,
	linear: 8,
	'iec61966-2-1': 13,
	pq: 16,
	hlg: 18,
};
const MATRICES: Record<string, number> = {
	rgb: 0,
	bt709: 1,
	bt470bg: 5,
	smpte170m: 6,
	'bt2020-ncl': 9,
};
/** what a picture without the extension is, to Chrome's receiver */
const UNSTATED: VideoColorSpaceInit = {
	primaries: 'smpte170m',
	transfer: 'smpte170m',
	matrix: 'smpte170m',
	fullRange: false,
};
/** a color space as the extension's four bytes in one number, 0 for one it cannot state */
export function colourBytes(space: VideoColorSpaceInit | undefined): number {
	if (!space) return 0;
	const primaries = PRIMARIES[space.primaries ?? ''];
	const transfer = TRANSFERS[space.transfer ?? ''];
	const matrix = MATRICES[space.matrix ?? ''];
	if (primaries === undefined || transfer === undefined || matrix === undefined)
		return 0;
	// the range (1 limited, 2 full) above the chroma siting, unstated
	const range =
		space.fullRange === true ? 2 : space.fullRange === false ? 1 : 0;
	return (
		((primaries << 24) | (transfer << 16) | (matrix << 8) | (range << 4)) >>> 0
	);
}
/** the extension's four bytes as a color space, null for none */
export function colourSpace(bytes: number): VideoColorSpaceInit | null {
	if (!bytes) return null;
	const name = (table: Record<string, number>, code: number) => {
		for (const key in table) {
			if (table[key] === code) return key;
		}
		return null;
	};
	const range = (bytes >>> 4) & 3;
	return {
		primaries: name(PRIMARIES, bytes >>> 24) as VideoColorPrimaries | null,
		transfer: name(
			TRANSFERS,
			(bytes >>> 16) & 255,
		) as VideoTransferCharacteristics | null,
		matrix: name(
			MATRICES,
			(bytes >>> 8) & 255,
		) as VideoMatrixCoefficients | null,
		fullRange: range === 2 ? true : range === 1 ? false : null,
	};
}

/** what a picture of this many pixels is sent at, at most (WebRTC's GetMaxDefaultVideoBitrateKbps) */
function maxBitrate(pixels: number): number {
	if (pixels <= 320 * 240) return 600000;
	if (pixels <= 640 * 480) return 1700000;
	if (pixels <= 960 * 540) return 2000000;
	return 2500000;
}

/**
 * WebCodecs' name for what a payload carries, or null for one it is not
 * given: VP8; VP9 of the profile the `a=fmtp` line names (Chrome offers 0
 * and 2); H.264 of its `profile-level-id`, in Annex B (start codes, the
 * parameter sets in band), which is what the stack packetizes; AV1 of its
 * `profile` and `level-idx`, 8-bit at the main tier. Measured on Chrome
 * 152 and 156: each of these encodes and decodes in software.
 */
export function videoCodec(payload: Payload): string | null {
	const parameters = payload.parameters;
	const rawName = payload.name;
	const name =
		rawName === 'VP8' ||
		rawName === 'VP9' ||
		rawName === 'H264' ||
		rawName === 'H265' ||
		rawName === 'HEVC' ||
		rawName === 'AV1'
			? rawName
			: rawName.toUpperCase();
	switch (name) {
		case 'VP8':
			return 'vp8';
		case 'VP9': {
			const profile = Number(parameters['profile-id'] ?? 0);
			if (profile === 0) return 'vp09.00.10.08';
			if (profile === 2) return 'vp09.02.10.10';
			return null;
		}
		case 'H264': {
			const raw = parameters['profile-level-id'];
			if (raw === undefined) return 'avc1.42001f';
			if (raw.length !== 6) return null;
			let needsLower = false;
			for (let i = 0; i < 6; i++) {
				const c = raw.charCodeAt(i);
				if (c >= 48 && c <= 57) continue;
				if (c >= 97 && c <= 102) continue;
				if (c >= 65 && c <= 70) {
					needsLower = true;
					continue;
				}
				return null;
			}
			return `avc1.${needsLower ? raw.toLowerCase() : raw}`;
		}
		case 'H265':
		case 'HEVC': {
			const profile = Number(parameters['profile-id'] ?? 1);
			const level = Number(parameters['level-id'] ?? 93);
			const tier = parameters['tier-flag'] === '1' ? 'H' : 'L';
			if (!Number.isFinite(profile) || !Number.isFinite(level))
				return 'hvc1.1.6.L93.B0';
			return `hvc1.${profile}.6.${tier}${level}.B0`;
		}
		case 'AV1': {
			const profile = Number(parameters.profile ?? 0);
			const level = Number(parameters['level-idx'] ?? 5);
			if (
				!Number.isInteger(profile) ||
				profile < 0 ||
				profile > 2 ||
				!Number.isInteger(level) ||
				level < 0 ||
				level >= 32
			)
				return null;
			const depth = profile === 2 ? '10' : '08';
			return `av01.${profile}.${DIGIT_LUT[level]}M.${depth}`;
		}
		default:
			return null;
	}
}

/**
 * Whether this side sends a payload: one it encodes, and for H.264 only
 * in packetization mode 1, which is how the stack packetizes it (mode 0
 * sends each NAL unit in a packet of its own, which an encoder that
 * cannot bound its NAL units does not make)
 */
export function sendable(payload: Payload): boolean {
	if (videoCodec(payload) === null) return false;
	const pName = payload.name;
	const isH264 =
		pName === 'H264' ||
		(pName.length === 4 &&
			(pName.charCodeAt(0) | 32) === 104 &&
			pName.charCodeAt(1) === 50 &&
			pName.charCodeAt(2) === 54 &&
			pName.charCodeAt(3) === 52);
	return !isH264 || payload.parameters['packetization-mode'] === '1';
}

/**
 * WebRTC's simulcast formats (simulcast.cc, kSimulcastFormats): for a
 * picture of at least this many pixels, how many layers are sent at most,
 * and a layer's most, target and least bitrate. Measured on Chrome 152
 * and 156: a 640x360 track with three layers sends two (160x90 at a
 * target of 150 kbit/s, 320x180 at 200), a 960x540 one all three (150,
 * 350 and 1200).
 */
const SIMULCAST_FORMATS: [number, number, number, number, number][] = [
	[1920 * 1080, 3, 5000000, 4000000, 800000],
	[1280 * 720, 3, 2500000, 2500000, 600000],
	[960 * 540, 3, 1200000, 1200000, 350000],
	[640 * 360, 2, 700000, 500000, 150000],
	[480 * 270, 2, 450000, 350000, 150000],
	[320 * 180, 1, 200000, 150000, 30000],
	[0, 1, 200000, 150000, 30000],
];
const simulcastFormat = (pixels: number) => {
	for (let i = 0; i < SIMULCAST_FORMATS.length; i++) {
		const fmt = SIMULCAST_FORMATS[i];
		if (pixels >= fmt[0]) return fmt;
	}
	return SIMULCAST_FORMATS[SIMULCAST_FORMATS.length - 1];
};

/** an encoding a sender sends (setParameters): one, or one per simulcast layer */
export interface EncodingLimits {
	/** the layer's name, '' for a sender without simulcast */
	rid: string;
	active: boolean;
	maxBitrate: number | null;
	maxFramerate: number | null;
	/** what the picture's sides are divided by */
	scale: number;
	/** the page's scalabilityMode, as Chrome takes it for the codec; null for none */
	mode?: string | null;
}

/** one encoding's encoder: its own size, bitrate, keyframes and frame rate */
class Layer {
	limits: EncodingLimits;
	encoder: VideoEncoder | null = null;
	/** what the encoder was made for: codec, input and output sizes */
	made = '';
	/** a configuration the browser refused, not to be tried on every frame */
	refused = '';
	/** the next picture is a keyframe: the first of an encoder, or one the peer asked for */
	keyframe = true;
	/** what the encoder was configured with, and when its bitrate last changed */
	config: VideoEncoderConfig | null = null;
	tunedAt = 0;
	/** the timestamp of the last picture encoded, for the frame rate's limit */
	lastTaken: number | null = null;
	/** the size it sends, from the last picture read */
	pixels = 0;
	/** bytes made beyond the bitrate, and when that was counted */
	debt = 0;
	debtAt = 0;
	/** the color space the encoder last said it encoded in (the extension's bytes) */
	colour = 0;
	/** its share of the estimate, null before there is one; 0 for a layer left out */
	target: number | null = null;
	/** when each picture under way was read, by its timestamp */
	readAt = new Map<number, number>();
	/** the temporal layers it encodes, and its last picture's id in each (0 for none) */
	temporal = 1;
	lastOf = [0, 0, 0];
	/** an encoder failed with layers: the next ones are made without */
	flat = false;

	constructor(limits: EncodingLimits) {
		this.limits = limits;
	}

	restart() {
		const encoder = this.encoder;
		this.encoder = null;
		this.made = '';
		if (encoder && encoder.state !== 'closed') encoder.close();
		this.config = null;
		this.keyframe = true;
		this.lastTaken = null;
		this.readAt.clear();
	}
}

/**
 * What a track's pictures become on the wire. The track is read whether
 * or not anything is sent (a track nobody reads stops); a picture is
 * encoded only while the section sends and the connection is up, once for
 * each encoding: one, or one per simulcast layer, each written under its
 * rid.
 */
export class VideoSender {
	/** the stack's index of the section this sends on */
	media: number;
	#write: FrameWriter;
	#payload: Payload | null = null;
	#codec: string | null = null;
	#active = false;
	#reader: ReadableStreamDefaultReader<VideoFrame> | null = null;
	#layers: Layer[] = [
		new Layer({
			rid: '',
			active: true,
			maxBitrate: null,
			maxFramerate: null,
			scale: 1,
		}),
	];
	/** RTP times start at a number of the sender's own */
	#offset = crypto.getRandomValues(new Uint32Array(1))[0];
	/** the pictures' ids, counted across the layers (a transform's frameId) */
	#frameId = 0;
	/**
	 * The sender's own time, in microseconds: a track's timestamps start
	 * anywhere (a track the page writes itself starts at zero), so a run
	 * of one track goes on from the last picture sent, by as much as the
	 * clock moved since, and within a run follows the track's timestamps.
	 * The layers of one picture share its time.
	 */
	#shift: number | null = null;
	#sentUs = 0;
	#sentAt = 0;
	#sent = false;
	/** the share of the bandwidth estimate this sender is given, null before there is one */
	#target: number | null = null;
	/** the size of the track's last picture */
	#inputPixels = 0;
	/**
	 * The layers the peer takes, null before it has said: none (a peer
	 * that takes no simulcast) has the first layer sent alone, as a stream
	 * without a rid
	 */
	#accepted: string[] | null = null;
	stats: SenderStats = { frames: 0, bytes: 0 };

	constructor(media: number, write: FrameWriter) {
		this.media = media;
		this.#write = write;
	}

	/** the track's pictures (a MediaStreamTrackProcessor's readable), or null for no track */
	setTrack(readable: ReadableStream<VideoFrame> | null) {
		const old = this.#reader;
		this.#reader = null;
		old?.cancel().catch(() => {});
		this.#restart();
		if (!readable) return;
		const reader = readable.getReader();
		this.#reader = reader;
		void this.#pump(reader);
	}

	/** the payload to send: the first the section negotiated that can be encoded here */
	configure(payloads: Payload[]) {
		const payload = payloads.find(sendable) ?? null;
		if (payload === this.#payload) return;
		if (payload && this.#payload && samePayload(payload, this.#payload)) return;
		this.#payload = payload;
		this.#codec = payload && videoCodec(payload);
		this.#restart();
	}

	/** the name of the payload it sends with, null before it has one */
	get codecName(): string | null {
		return this.#payload?.name ?? null;
	}

	/** a video sender has no RTCDTMFSender */
	get canTone(): boolean {
		return false;
	}

	tone() {}

	/** whether the section sends now (its direction, and a connection that is up) */
	setActive(active: boolean) {
		if (this.#active === active) return;
		this.#active = active;
		this.#restart();
	}

	/**
	 * The page's encodings (setParameters), in its order: each one's
	 * picture with its sides divided by `scale`, at most `maxFramerate`
	 * pictures and `maxBitrate` bits a second, and whether it is sent. A
	 * new frame rate or scale starts with a keyframe, as Chrome's encoder
	 * does (measured). The layers are the page's from the first call on;
	 * a later call changes their limits.
	 */
	setEncodings(list: EncodingLimits[]) {
		const n = list.length;
		if (!n) return;
		const named: EncodingLimits[] = new Array(n);
		let same = n === this.#layers.length;
		for (let i = 0; i < n; i++) {
			const limits = list[i];
			const copy: EncodingLimits = {
				...limits,
				scale: limits.scale >= 1 ? limits.scale : 1,
			};
			named[i] = copy;
			if (same && copy.rid !== this.#layers[i].limits.rid) same = false;
		}
		if (!same) {
			for (let i = 0; i < this.#layers.length; i++) this.#layers[i].restart();
			const next: Layer[] = new Array(n);
			for (let i = 0; i < n; i++) next[i] = new Layer(named[i]);
			this.#layers = next;
			return;
		}
		for (let at = 0; at < named.length; at++) {
			const limits = named[at];
			const layer = this.#layers[at];
			const old = layer.limits;
			layer.limits = limits;
			if (old.active !== limits.active) layer.restart();
			else if (
				old.maxFramerate !== limits.maxFramerate ||
				old.scale !== limits.scale
			)
				layer.keyframe = true;
			// (a new mode makes a new encoder: `made` names its layers)
		}
		this.#share();
		for (const layer of this.#layers) this.#retune(layer, true);
	}

	/** what this sender would send at most now, for the estimator */
	get desired(): number {
		const layers = this.#sendable();
		if (layers.length === 1 && this.#layers.length === 1) {
			const layer = layers[0];
			const most = maxBitrate(layer.pixels || 640 * 480);
			return layer.limits.maxBitrate
				? Math.min(most, layer.limits.maxBitrate)
				: most;
		}
		let sum = 0;
		for (const layer of layers) {
			const most = simulcastFormat(layer.pixels)[2];
			sum += layer.limits.maxBitrate
				? Math.min(most, layer.limits.maxBitrate)
				: most;
		}
		return sum;
	}

	/** the layers the peer's description takes, by rid */
	setAccepted(rids: string[]) {
		this.#accepted = rids;
		this.#share();
	}

	/** a simulcast sender none of whose encodings has a scalabilityMode */
	#unmoded(): boolean {
		return (
			this.#layers.length > 1 &&
			!(this.#accepted !== null && !this.#accepted.length) &&
			this.#layers.every((layer) => !layer.limits.mode)
		);
	}

	/**
	 * A layer's temporal layers: its mode's, which WebCodecs encodes with
	 * each of Chrome's codecs (L1T2 and L1T3, measured on 157; a spatial
	 * mode keeps its temporal layers, the page's rtcStack having made one
	 * VP8 or H.264 cannot do L1T2). Measured on 157, a simulcast sender
	 * with no modes sends VP8 in three and VP9 (its first encoding) in
	 * three, and H.264 sends every encoding in the first one's.
	 */
	#temporal(layer: Layer, codec: string): number {
		const mode = this.#unmoded()
			? (codec.startsWith('vp8') || codec.startsWith('vp09')) && 'T3'
			: (this.#layers.length > 1 && codec.startsWith('avc1.')
					? this.#layers[0]
					: layer
				).limits.mode;
		if (layer.flat || !mode) return 1;
		const t = mode.indexOf('T');
		if (t === -1) return 1;
		const d = mode.charCodeAt(t + 1) - 48;
		if (d >= 0 && d <= 9) return d < 3 ? d : 3;
		const m = /T(\d)/.exec(mode);
		return m ? Math.min(3, Number(m[1])) : 1;
	}

	/** a layer goes out as a stream without a rid: the first, to a peer that takes no simulcast */
	#plain(layer: Layer): boolean {
		return (
			this.#layers.length > 1 &&
			this.#accepted !== null &&
			!this.#accepted.length &&
			layer === this.#layers[0]
		);
	}

	/** whether it is sending now (pictures of a track, on a section that sends) */
	get sending(): boolean {
		return (
			this.#active &&
			!!this.#codec &&
			!!this.#reader &&
			this.#layers.some((layer) => layer.limits.active)
		);
	}

	/** its share of the bandwidth estimate, in bits a second */
	setTarget(bps: number) {
		this.#target = bps;
		this.#share();
		for (const layer of this.#layers) this.#retune(layer, false);
	}

	/**
	 * The layers sent: those the page has on, and of a simulcast sender
	 * only those within as many as a picture of the track's size sends,
	 * the smallest first (WebRTC's limit by resolution, measured above)
	 */
	#sendable(): Layer[] {
		const layers = this.#layers;
		if (layers.length === 1) {
			return layers[0].limits.active ? [layers[0]] : [];
		}
		// VP9 and AV1 have no simulcast without a mode: Chrome sends the
		// first encoding alone (VP9's as spatial layers in one stream,
		// measured)
		const codec = this.#codec ?? '';
		if (
			this.#unmoded() &&
			(codec.startsWith('vp09') || codec.startsWith('av01'))
		)
			return layers[0].limits.active ? [layers[0]] : [];
		// what the peer takes: the layers it named, or the first alone
		if (this.#accepted !== null) {
			const accepted = this.#accepted;
			if (!accepted.length) return layers[0].limits.active ? [layers[0]] : [];
			let matched = 0;
			const active: Layer[] = [];
			for (let i = 0; i < layers.length; i++) {
				const layer = layers[i];
				if (accepted.includes(layer.limits.rid)) {
					matched++;
					if (layer.limits.active) active.push(layer);
				}
			}
			if (matched < layers.length) return active;
		}
		// the limit counts every layer, on or not (a 640x360 track whose
		// middle layer is off sends its smallest alone, measured)
		const n = layers.length;
		const most = this.#inputPixels ? simulcastFormat(this.#inputPixels)[1] : n;
		if (n <= 1) {
			if (n === 1 && most >= 1 && layers[0].limits.active) return [layers[0]];
			return [];
		}
		let ordered: Layer[];
		if (n === 2) {
			const a = layers[0];
			const b = layers[1];
			ordered = b.limits.scale > a.limits.scale ? [b, a] : [a, b];
		} else if (n === 3) {
			let a = layers[0];
			let b = layers[1];
			let c = layers[2];
			if (b.limits.scale > a.limits.scale) {
				const t = a;
				a = b;
				b = t;
			}
			if (c.limits.scale > b.limits.scale) {
				const t = b;
				b = c;
				c = t;
				if (b.limits.scale > a.limits.scale) {
					const t2 = a;
					a = b;
					b = t2;
				}
			}
			ordered = [a, b, c];
		} else {
			ordered = layers.slice().sort((a, b) => b.limits.scale - a.limits.scale);
		}
		const limit = most < n ? most : n;
		const out: Layer[] = [];
		for (let i = 0; i < limit; i++) {
			const layer = ordered[i];
			if (layer.limits.active) out.push(layer);
		}
		return out;
	}

	/**
	 * The estimate shared among the layers, as WebRTC allocates it: as many
	 * of the layers, the smaller first, as the estimate gives each its least
	 * (the others are left out until it does), then what is left goes to
	 * the smaller layers first up to each one's target and to the largest
	 * up to its most
	 */
	#share() {
		if (this.#layers.length === 1) {
			this.#layers[0].target = this.#target;
			return;
		}
		const layers = this.#sendable();
		const budget = this.#target ?? Infinity;
		const formats = layers.map((layer) => simulcastFormat(layer.pixels));
		let enabled = 0;
		let least = 0;
		while (
			enabled < layers.length &&
			(enabled === 0 || least + formats[enabled][4] <= budget)
		) {
			least += formats[enabled][4];
			enabled++;
		}
		let left = budget - least;
		for (let at = 0; at < layers.length; at++) {
			const layer = layers[at];
			if (at >= enabled) {
				layer.target = 0;
				continue;
			}
			const [, , most, target, floor] = formats[at];
			const cap = layer.limits.maxBitrate
				? Math.min(most, layer.limits.maxBitrate)
				: most;
			const want = Math.max(
				0,
				(at === enabled - 1 ? cap : Math.min(cap, target)) - floor,
			);
			const extra = Math.min(want, Math.max(0, left));
			left -= extra;
			layer.target = floor + extra;
		}
		for (const layer of this.#layers)
			if (!layers.includes(layer)) layer.target = 0;
	}

	/** the bitrate a layer's encoder is given: the least of its size's most, the page's limit and the estimate's share */
	#bitrate(layer: Layer, pixels: number): number {
		let bps =
			this.#layers.length === 1
				? maxBitrate(pixels)
				: simulcastFormat(pixels)[2];
		if (layer.limits.maxBitrate) bps = Math.min(bps, layer.limits.maxBitrate);
		if (layer.target) bps = Math.min(bps, layer.target);
		return Math.max(MIN_BITRATE, Math.round(bps));
	}

	/** an encoder follows a new bitrate: at once when it falls or the page asked, otherwise now and then */
	#retune(layer: Layer, now: boolean) {
		const encoder = layer.encoder;
		const config = layer.config;
		if (!encoder || !config || encoder.state !== 'configured') return;
		const bitrate = this.#bitrate(layer, config.width * config.height);
		const old = config.bitrate ?? bitrate;
		if (Math.abs(bitrate - old) < old * 0.05) return;
		const at = performance.now();
		if (!now && bitrate > old && at - layer.tunedAt < RETUNE_MS) return;
		layer.tunedAt = at;
		layer.config = { ...config, bitrate };
		try {
			encoder.configure(layer.config);
		} catch (error) {
			layer.restart();
		}
	}

	/** the peer asked for a keyframe (PLI or FIR) of a layer, or of all: the next picture is one */
	keyframe(rid = '') {
		for (const layer of this.#layers)
			if (!rid || layer.limits.rid === rid) layer.keyframe = true;
	}

	close() {
		this.setTrack(null);
	}

	async #pump(reader: ReadableStreamDefaultReader<VideoFrame>) {
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				if (this.#reader === reader) this.#input(value);
				else value.close();
				if (this.#reader !== reader) break;
			}
		} catch (error) {
			// the track ended
		} finally {
			try {
				reader.releaseLock();
			} catch {
				// already released
			}
		}
	}

	/** a new run: the encoders go, and the next pictures are keyframes at their own time */
	#restart() {
		for (const layer of this.#layers) layer.restart();
		this.#shift = null;
	}

	#input(frame: VideoFrame) {
		const codec = this.#codec;
		if (!this.#active || !codec) {
			frame.close();
			return;
		}
		// H.264 is made of 2x2 blocks of colour: an odd size is cut down
		const even = codec.startsWith('avc1.');
		const width = even ? frame.displayWidth & ~1 : frame.displayWidth;
		const height = even ? frame.displayHeight & ~1 : frame.displayHeight;
		if (width * height !== this.#inputPixels) {
			this.#inputPixels = width * height;
			this.#share();
		}
		const now = performance.now();
		let input = frame;
		try {
			for (const layer of this.#sendable()) {
				if (layer.target === 0) continue;
				if (
					input === frame &&
					(width !== frame.displayWidth || height !== frame.displayHeight)
				)
					input = new VideoFrame(frame, {
						visibleRect: { x: 0, y: 0, width, height },
						displayWidth: width,
						displayHeight: height,
					});
				this.#encode(layer, codec, input, width, height, now);
			}
		} finally {
			if (input !== frame) input.close();
			frame.close();
		}
	}

	#encode(
		layer: Layer,
		codec: string,
		input: VideoFrame,
		width: number,
		height: number,
		now: number,
	) {
		// a frame rate's limit: a picture that comes too soon after the
		// last one encoded is let go
		const rate = layer.limits.maxFramerate;
		if (
			rate &&
			layer.lastTaken !== null &&
			input.timestamp - layer.lastTaken < (1e6 / rate) * 0.95
		)
			return;
		// what goes out: the sides divided by the scale (the encoder scales
		// the picture to the size it was made for)
		const even = codec.startsWith('avc1.');
		const scaled = (side: number) => {
			const out = Math.max(
				Math.min(side, MIN_SIDE),
				Math.floor(side / layer.limits.scale),
			);
			return even ? out & ~1 : out;
		};
		const outWidth = scaled(width);
		const outHeight = scaled(height);
		if (layer.pixels !== outWidth * outHeight) {
			layer.pixels = outWidth * outHeight;
			this.#share();
		}
		const layers = this.#temporal(layer, codec);
		const made = `${codec}/${width}x${height}/${outWidth}x${outHeight}/${layers}`;
		if (!layer.encoder || layer.made !== made) {
			layer.restart();
			this.#start(layer, codec, outWidth, outHeight, made, layers);
		}
		const encoder = layer.encoder;
		// a picture the encoder cannot take now is let go: the next one is
		// newer
		if (!encoder || encoder.encodeQueueSize > ENCODE_QUEUE) return;
		// and so is one while what was made runs ahead of the bitrate
		const bitrate = layer.config?.bitrate ?? 0;
		if (bitrate) {
			layer.debt = Math.max(
				0,
				layer.debt - ((now - layer.debtAt) * bitrate) / 8000,
			);
			layer.debtAt = now;
			if (layer.debt > (bitrate / 8) * DROP_WINDOW && !layer.keyframe) return;
		}
		if (this.#shift === null) {
			this.#shift =
				(this.#sent ? this.#sentUs + (now - this.#sentAt) * 1000 : 0) -
				input.timestamp;
		}
		layer.readAt.set(input.timestamp, now);
		try {
			encoder.encode(input, { keyFrame: layer.keyframe });
			layer.keyframe = false;
			layer.lastTaken = input.timestamp;
		} catch (error) {
			layer.restart();
		}
	}

	#start(
		layer: Layer,
		codec: string,
		width: number,
		height: number,
		made: string,
		layers: number,
	) {
		if (layer.refused === made) return;
		try {
			const encoder: VideoEncoder = new VideoEncoder({
				output: (chunk, metadata) => {
					// what the encoder encoded in, told with its keyframes
					const space = metadata?.decoderConfig?.colorSpace;
					if (space) layer.colour = colourBytes(space);
					this.#chunk(
						layer,
						encoder,
						chunk,
						(metadata as { svc?: { temporalLayerId?: number } } | undefined)
							?.svc?.temporalLayerId ?? 0,
					);
				},
				error: () => {
					if (layer.encoder !== encoder) return;
					layer.flat ||= layers > 1;
					layer.restart();
				},
			});
			const config: VideoEncoderConfig = {
				codec,
				width,
				height,
				bitrate: this.#bitrate(layer, width * height),
				latencyMode: 'realtime',
			};
			if (codec.startsWith('avc1.')) config.avc = { format: 'annexb' };
			if (layers > 1) config.scalabilityMode = `L1T${layers}`;
			encoder.configure(config);
			layer.temporal = layers;
			layer.config = config;
			layer.tunedAt = performance.now();
			layer.encoder = encoder;
			layer.made = made;
		} catch (error) {
			// (one the browser refuses with layers is made without them)
			if (layers > 1) layer.flat = true;
			else layer.refused = made;
		}
	}

	/**
	 * A picture encoded: its id, and the pictures it depends on as the
	 * temporal structure has it (WebRTC's L1T2 and L1T3, which WebCodecs'
	 * layers follow): a keyframe none, a base picture the base's last,
	 * one above the last of the layers below
	 */
	#chunk(
		layer: Layer,
		encoder: VideoEncoder,
		chunk: EncodedVideoChunk,
		temporal: number,
	) {
		const payload = this.#payload;
		if (encoder !== layer.encoder || !payload || this.#shift === null) return;
		const id = ++this.#frameId;
		const key = chunk.type === 'key';
		const last = layer.lastOf;
		if (key) last.fill(0);
		const limit = Math.min(temporal || 1, last.length);
		let dep = 0;
		for (let i = 0; i < limit; i++) {
			if (last[i] > dep) dep = last[i];
		}
		const svc = {
			id,
			deps: dep ? [dep] : EMPTY_DEPS,
			temporal,
			layers: layer.temporal,
			chain: last[0] && id - last[0],
		};
		last[temporal] = id;
		const readAt = layer.readAt.get(chunk.timestamp);
		layer.readAt.delete(chunk.timestamp);
		const bytes = new Uint8Array(chunk.byteLength);
		chunk.copyTo(bytes);
		const now = performance.now();
		layer.debt += bytes.length;
		const us = chunk.timestamp + this.#shift;
		this.#sent = true;
		this.#sentUs = us;
		this.#sentAt = now;
		this.stats.frames++;
		this.stats.bytes += bytes.length;
		this.#write(
			{
				media: this.media,
				pt: payload.pt,
				flags: (key ? FLAG_KEYFRAME : 0) | FLAG_DESCRIBED,
				level: ABSENT,
				orientation: ABSENT,
				colour: chunk.type === 'key' ? layer.colour : 0,
				time: BigInt(Math.round(us * VIDEO_UNITS) + this.#offset),
				rid: this.#plain(layer) ? '' : layer.limits.rid,
				payload: bytes,
				width: layer.config?.width,
				height: layer.config?.height,
				svc,
			},
			readAt === undefined ? 0 : Math.max(0, now - readAt),
		);
	}
}

export interface VideoReceiverStats {
	/** frames the stack handed over */
	frames: number;
	bytes: number;
	/** pictures decoded and written to the track */
	decoded: number;
	keyframes: number;
	/** frames let go: undecodable before a keyframe, or behind */
	dropped: number;
	/** keyframe requests sent */
	requests: number;
}

/**
 * What the wire's frames become on a track: each one decoded as it
 * arrives and the picture written. A frame that cannot be decoded (the
 * first is not a keyframe, something before it was lost, the decoder
 * failed) has the peer asked for a keyframe, and the frames up to it are
 * let go.
 */
export class VideoReceiver {
	#writer: WritableStreamDefaultWriter<VideoFrame> | null = null;
	#decoder: VideoDecoder | null = null;
	/** what the decoder was configured for: the codec, and the color space */
	#codec = '';
	#space = '';
	/** the color space the peer last stated (the extension's bytes), 0 before it has */
	#colour = 0;
	/** nothing can be decoded before a keyframe */
	#needKey = true;
	/**
	 * A picture's layers so far (FLAG_PART: a peer's spatial layers, each
	 * its own frame to a transform), decoded as one once its last comes,
	 * as Chrome decodes them
	 */
	#held: {
		time: bigint;
		flags: number;
		parts: Uint8Array[];
		bytes: number;
	} | null = null;
	#askedAt = -Infinity;
	/** the pictures' timestamps: when they arrived, in microseconds, always growing */
	#lastUs = 0;
	#started = false;
	#counts: VideoReceiverStats = {
		frames: 0,
		bytes: 0,
		decoded: 0,
		keyframes: 0,
		dropped: 0,
		requests: 0,
	};
	/** the payloads the section negotiated, by number: what each one's frames are decoded as */
	#payloads = new Map<number, Payload>();
	/** the first frame arrived: the track has pictures now */
	onStart: (() => void) | null = null;
	/** ask the peer for a keyframe (a PLI) */
	onKeyframe: (() => void) | null = null;

	get stats(): VideoReceiverStats {
		return { ...this.#counts };
	}

	/** the next frame heard is a start again (the section had stopped receiving) */
	rearm() {
		this.#started = false;
	}

	configure(payloads: Payload[]) {
		this.#payloads.clear();
		for (const payload of payloads) this.#payloads.set(payload.pt, payload);
	}

	/** the track's sink (a MediaStreamTrackGenerator's writable), or null */
	setTrack(writable: WritableStream<VideoFrame> | null) {
		const old = this.#writer;
		this.#writer = null;
		old?.close().catch(() => {});
		if (writable) this.#writer = writable.getWriter();
	}

	close() {
		this.setTrack(null);
		this.#closeDecoder();
	}

	#closeDecoder() {
		const decoder = this.#decoder;
		this.#decoder = null;
		this.#codec = '';
		this.#space = '';
		this.#needKey = true;
		if (decoder && decoder.state !== 'closed') decoder.close();
	}

	#ask(now: number) {
		if (now - this.#askedAt < KEYFRAME_WAIT_MS) return;
		this.#askedAt = now;
		this.#counts.requests++;
		this.onKeyframe?.();
	}

	/** a frame from the stack */
	frame(
		frame: Received & { colour?: number; svc?: Svc },
		now = performance.now(),
	) {
		this.#counts.frames++;
		this.#counts.bytes += frame.payload.length;
		if (!this.#started) {
			this.#started = true;
			this.onStart?.();
		}
		if (!this.#writer) return;
		let flags = frame.flags ?? 0;
		let data = frame.payload;
		// (layers of a picture whose last one never came are let go)
		const held = this.#held;
		this.#held = null;
		if (held?.time === frame.time) {
			flags = held.flags;
			if (frame.flags! & FLAG_PART) {
				held.parts.push(data);
				held.bytes += data.length;
				this.#held = held;
				return;
			}
			const merged = new Uint8Array(held.bytes + data.length);
			let at = 0;
			for (let i = 0; i < held.parts.length; i++) {
				const part = held.parts[i];
				merged.set(part, at);
				at += part.length;
			}
			merged.set(data, at);
			data = merged;
		} else if (frame.flags! & FLAG_PART) {
			this.#held = {
				time: frame.time,
				flags,
				parts: [data],
				bytes: data.length,
			};
			return;
		}
		const key = (flags & FLAG_KEYFRAME) !== 0;
		const payload =
			frame.pt === undefined ? undefined : this.#payloads.get(frame.pt);
		const codec = payload
			? videoCodec(payload)
			: frame.codec === 'VP8' ||
				  (frame.codec.length === 3 &&
						(frame.codec.charCodeAt(0) | 32) === 118 &&
						(frame.codec.charCodeAt(1) | 32) === 112 &&
						frame.codec.charCodeAt(2) === 56)
				? 'vp8'
				: null;
		if (!codec) return;
		// something before it was lost: what follows cannot be decoded
		// until a keyframe
		if (!key && (flags & FLAG_CONTIGUOUS) === 0) this.#needKey = true;
		if (this.#needKey && !key) {
			this.#counts.dropped++;
			this.#ask(now);
			return;
		}
		if (frame.colour) this.#colour = frame.colour;
		if (key) {
			const space = colourSpace(this.#colour) ?? UNSTATED;
			const spaceKey = `${space.primaries ?? ''}|${space.transfer ?? ''}|${space.matrix ?? ''}|${space.fullRange ?? ''}`;
			if (!this.#decoder || this.#codec !== codec || this.#space !== spaceKey) {
				this.#closeDecoder();
				this.#start(codec, space, spaceKey);
			}
		}
		const decoder = this.#decoder;
		if (!decoder) {
			this.#counts.dropped++;
			return;
		}
		if (decoder.decodeQueueSize > DECODE_QUEUE) {
			// behind: let it go and start again from a keyframe
			this.#counts.dropped++;
			this.#needKey = true;
			this.#ask(now);
			return;
		}
		const us = Math.max(this.#lastUs + 1, Math.round(now * 1000));
		this.#lastUs = us;
		try {
			decoder.decode(
				new EncodedVideoChunk({
					type: key ? 'key' : 'delta',
					timestamp: us,
					data,
				}),
			);
			this.#needKey = false;
			if (key) this.#counts.keyframes++;
		} catch (error) {
			this.#closeDecoder();
			this.#ask(now);
		}
	}

	#start(codec: string, space: VideoColorSpaceInit, spaceKey: string) {
		try {
			const decoder: VideoDecoder = new VideoDecoder({
				output: (picture) => this.#decoded(decoder, picture),
				error: () => {
					if (this.#decoder !== decoder) return;
					this.#closeDecoder();
					this.#ask(performance.now());
				},
			});
			decoder.configure({ codec, optimizeForLatency: true, colorSpace: space });
			this.#decoder = decoder;
			this.#codec = codec;
			this.#space = spaceKey;
		} catch (error) {
			this.#decoder = null;
		}
	}

	#width = 0;
	#height = 0;
	#fps = 0;
	#fpsWindowAt = 0;
	#fpsWindowFrames = 0;

	/** video receive counters for inbound-rtp getStats() */
	get received() {
		const now = performance.now();
		if (this.#fpsWindowAt && now - this.#fpsWindowAt >= 1000) {
			const elapsed = (now - this.#fpsWindowAt) / 1000;
			this.#fps = Math.round(this.#fpsWindowFrames / elapsed);
			this.#fpsWindowAt = now;
			this.#fpsWindowFrames = 0;
		}
		return {
			decoded: this.#counts.decoded,
			dropped: this.#counts.dropped,
			keyframes: this.#counts.keyframes,
			width: this.#width,
			height: this.#height,
			fps: this.#fps,
			decoder: this.#codec ? `WebCodecs (${this.#codec})` : 'WebCodecs',
		};
	}

	#decoded(decoder: VideoDecoder, picture: VideoFrame) {
		const writer = this.#writer;
		// a sink that has not taken the last pictures is not given more
		if (
			decoder !== this.#decoder ||
			!writer ||
			(writer.desiredSize !== null && writer.desiredSize <= 0)
		) {
			picture.close();
			return;
		}
		this.#counts.decoded++;
		this.#width = picture.displayWidth || picture.codedWidth || this.#width;
		this.#height = picture.displayHeight || picture.codedHeight || this.#height;
		const now = performance.now();
		if (!this.#fpsWindowAt) this.#fpsWindowAt = now;
		this.#fpsWindowFrames++;
		if (now - this.#fpsWindowAt >= 1000) {
			const elapsed = (now - this.#fpsWindowAt) / 1000;
			this.#fps = Math.round(this.#fpsWindowFrames / elapsed);
			this.#fpsWindowAt = now;
			this.#fpsWindowFrames = 0;
		}
		writer.write(picture).catch(() => picture.close());
	}
}
