/*
 * Host-backed WebGL / WebGL2 + OffscreenCanvas + ImageBitmap shim for
 * stomp-remote-worker. Loaded after rw_polyfills.js and before vdomWorker.js.
 *
 * Batches void GL commands into a reusable Uint8Array (RWGL v1 binary format),
 * flushes through __rw_gl_exec_batch before synchronous queries or presents,
 * and schedules __rw_gl_present(ctxId, nodeId) in a microtask after draw/clear
 * so pixels go straight from Mesa FBO -> rw_render_set_canvas_pixels -> H.264.
 */
(function (g) {
	'use strict';

	if (g.__rwGlPolyfillInstalled) return;
	g.__rwGlPolyfillInstalled = true;

	const CMD_MAGIC = 0x5257474c;
	const CMD_VERSION = 1;
	const CMD_HDR_LEN = 8;

	const OP = {
		VIEWPORT: 0x01,
		SCISSOR: 0x02,
		CLEAR_COLOR: 0x03,
		CLEAR_DEPTH: 0x04,
		CLEAR_STENCIL: 0x05,
		CLEAR: 0x06,
		ENABLE: 0x07,
		DISABLE: 0x08,
		COLOR_MASK: 0x09,
		DEPTH_MASK: 0x0a,
		DEPTH_FUNC: 0x0b,
		DEPTH_RANGE: 0x0c,
		CULL_FACE: 0x0d,
		FRONT_FACE: 0x0e,
		BLEND_FUNC: 0x0f,
		BLEND_FUNC_SEPARATE: 0x10,
		BLEND_EQUATION: 0x11,
		BLEND_EQUATION_SEPARATE: 0x12,
		BLEND_COLOR: 0x13,
		STENCIL_FUNC: 0x14,
		STENCIL_FUNC_SEPARATE: 0x15,
		STENCIL_OP: 0x16,
		STENCIL_OP_SEPARATE: 0x17,
		STENCIL_MASK: 0x18,
		STENCIL_MASK_SEPARATE: 0x19,
		PIXEL_STOREI: 0x1a,
		LINE_WIDTH: 0x1b,
		POLYGON_OFFSET: 0x1c,
		FLUSH: 0x1d,
		FINISH: 0x1e,

		CREATE_BUFFER: 0x20,
		DELETE_BUFFER: 0x21,
		BIND_BUFFER: 0x22,
		BUFFER_DATA: 0x23,
		BUFFER_SUB_DATA: 0x24,
		BIND_BUFFER_BASE: 0x25,
		BIND_BUFFER_RANGE: 0x26,

		CREATE_SHADER: 0x30,
		DELETE_SHADER: 0x31,
		SHADER_SOURCE: 0x32,
		COMPILE_SHADER: 0x33,
		CREATE_PROGRAM: 0x34,
		DELETE_PROGRAM: 0x35,
		ATTACH_SHADER: 0x36,
		DETACH_SHADER: 0x37,
		LINK_PROGRAM: 0x38,
		USE_PROGRAM: 0x39,
		BIND_ATTRIB_LOCATION: 0x3a,
		UNIFORM_BLOCK_BINDING: 0x3b,

		UNIFORM_1I: 0x40,
		UNIFORM_2I: 0x41,
		UNIFORM_3I: 0x42,
		UNIFORM_4I: 0x43,
		UNIFORM_1F: 0x44,
		UNIFORM_2F: 0x45,
		UNIFORM_3F: 0x46,
		UNIFORM_4F: 0x47,
		UNIFORM_FV: 0x48,
		UNIFORM_IV: 0x49,
		UNIFORM_MATRIX_FV: 0x4a,
		UNIFORM_1UI: 0x4b,
		UNIFORM_2UI: 0x4c,
		UNIFORM_3UI: 0x4d,
		UNIFORM_4UI: 0x4e,
		UNIFORM_UIV: 0x4f,

		CREATE_VAO: 0x50,
		DELETE_VAO: 0x51,
		BIND_VAO: 0x52,
		ENABLE_VERTEX_ATTRIB: 0x53,
		DISABLE_VERTEX_ATTRIB: 0x54,
		VERTEX_ATTRIB_POINTER: 0x55,
		VERTEX_ATTRIB_IPOINTER: 0x56,
		VERTEX_ATTRIB_DIVISOR: 0x57,
		VERTEX_ATTRIB_4F: 0x58,

		CREATE_TEXTURE: 0x60,
		DELETE_TEXTURE: 0x61,
		ACTIVE_TEXTURE: 0x62,
		BIND_TEXTURE: 0x63,
		TEX_IMAGE_2D: 0x64,
		TEX_SUB_IMAGE_2D: 0x65,
		TEX_PARAMETERI: 0x66,
		TEX_PARAMETERF: 0x67,
		GENERATE_MIPMAP: 0x68,
		TEX_STORAGE_2D: 0x69,
		CREATE_SAMPLER: 0x6a,
		DELETE_SAMPLER: 0x6b,
		BIND_SAMPLER: 0x6c,
		SAMPLER_PARAMETERI: 0x6d,
		SAMPLER_PARAMETERF: 0x6e,

		CREATE_FRAMEBUFFER: 0x70,
		DELETE_FRAMEBUFFER: 0x71,
		BIND_FRAMEBUFFER: 0x72,
		FRAMEBUFFER_TEXTURE_2D: 0x73,
		CREATE_RENDERBUFFER: 0x74,
		DELETE_RENDERBUFFER: 0x75,
		BIND_RENDERBUFFER: 0x76,
		RENDERBUFFER_STORAGE: 0x77,
		FRAMEBUFFER_RENDERBUFFER: 0x78,
		DRAW_BUFFERS: 0x79,
		BLIT_FRAMEBUFFER: 0x7a,
		READ_BUFFER: 0x7b,
		RENDERBUFFER_STORAGE_MULTISAMPLE: 0x7c,
		FRAMEBUFFER_TEXTURE_LAYER: 0x7d,

		DRAW_ARRAYS: 0x80,
		DRAW_ELEMENTS: 0x81,
		DRAW_ARRAYS_INSTANCED: 0x82,
		DRAW_ELEMENTS_INSTANCED: 0x83,
		DRAW_RANGE_ELEMENTS: 0x84,
		CLEAR_BUFFER_FV: 0x85,
		CLEAR_BUFFER_IV: 0x86,
		CLEAR_BUFFER_UIV: 0x87,
		CLEAR_BUFFER_FI: 0x88,
	};

	const QOP = {
		GET_PARAMETER: 1,
		GET_ERROR: 2,
		GET_SHADER_PARAMETER: 3,
		GET_SHADER_INFO_LOG: 4,
		GET_PROGRAM_PARAMETER: 5,
		GET_PROGRAM_INFO_LOG: 6,
		GET_ATTRIB_LOCATION: 7,
		GET_UNIFORM_LOCATION: 8,
		CHECK_FRAMEBUFFER_STATUS: 9,
		GET_SUPPORTED_EXTENSIONS: 10,
		READ_PIXELS: 11,
		GET_ACTIVE_ATTRIB: 12,
		GET_ACTIVE_UNIFORM: 13,
		GET_UNIFORM_BLOCK_INDEX: 14,
		GET_BUFFER_PARAMETER: 15,
		GET_RENDERER_INFO: 16,
	};

	const GL_CONSTANTS = {
		DEPTH_BUFFER_BIT: 0x00000100,
		STENCIL_BUFFER_BIT: 0x00000400,
		COLOR_BUFFER_BIT: 0x00004000,
		POINTS: 0x0000,
		LINES: 0x0001,
		LINE_LOOP: 0x0002,
		LINE_STRIP: 0x0003,
		TRIANGLES: 0x0004,
		TRIANGLE_STRIP: 0x0005,
		TRIANGLE_FAN: 0x0006,
		ZERO: 0,
		ONE: 1,
		SRC_COLOR: 0x0300,
		ONE_MINUS_SRC_COLOR: 0x0301,
		SRC_ALPHA: 0x0302,
		ONE_MINUS_SRC_ALPHA: 0x0303,
		DST_ALPHA: 0x0304,
		ONE_MINUS_DST_ALPHA: 0x0305,
		DST_COLOR: 0x0306,
		ONE_MINUS_DST_COLOR: 0x0307,
		SRC_ALPHA_SATURATE: 0x0308,
		FUNC_ADD: 0x8006,
		BLEND_EQUATION: 0x8009,
		BLEND_EQUATION_RGB: 0x8009,
		BLEND_EQUATION_ALPHA: 0x883d,
		FUNC_SUBTRACT: 0x800a,
		FUNC_REVERSE_SUBTRACT: 0x800b,
		BLEND_DST_RGB: 0x80c8,
		BLEND_SRC_RGB: 0x80c9,
		BLEND_DST_ALPHA: 0x80ca,
		BLEND_SRC_ALPHA: 0x80cb,
		CONSTANT_COLOR: 0x8001,
		ONE_MINUS_CONSTANT_COLOR: 0x8002,
		CONSTANT_ALPHA: 0x8003,
		ONE_MINUS_CONSTANT_ALPHA: 0x8004,
		BLEND_COLOR: 0x8005,
		ARRAY_BUFFER: 0x8892,
		ELEMENT_ARRAY_BUFFER: 0x8893,
		STREAM_DRAW: 0x88e0,
		STATIC_DRAW: 0x88e4,
		DYNAMIC_DRAW: 0x88e8,
		BUFFER_SIZE: 0x8764,
		BUFFER_USAGE: 0x8765,
		FRONT: 0x0404,
		BACK: 0x0405,
		FRONT_AND_BACK: 0x0408,
		CULL_FACE: 0x0b44,
		BLEND: 0x0be2,
		DITHER: 0x0bd0,
		STENCIL_TEST: 0x0b90,
		DEPTH_TEST: 0x0b71,
		SCISSOR_TEST: 0x0c11,
		POLYGON_OFFSET_FILL: 0x8037,
		NO_ERROR: 0,
		INVALID_ENUM: 0x0500,
		INVALID_VALUE: 0x0501,
		INVALID_OPERATION: 0x0502,
		OUT_OF_MEMORY: 0x0505,
		CW: 0x0900,
		CCW: 0x0901,
		LINE_WIDTH: 0x0b21,
		NEVER: 0x0200,
		LESS: 0x0201,
		EQUAL: 0x0202,
		LEQUAL: 0x0203,
		GREATER: 0x0204,
		NOTEQUAL: 0x0205,
		GEQUAL: 0x0206,
		ALWAYS: 0x0207,
		KEEP: 0x1e00,
		REPLACE: 0x1e01,
		INCR: 0x1e02,
		DECR: 0x1e03,
		INVERT: 0x150a,
		INCR_WRAP: 0x8507,
		DECR_WRAP: 0x8508,
		VENDOR: 0x1f00,
		RENDERER: 0x1f01,
		VERSION: 0x1f02,
		SHADING_LANGUAGE_VERSION: 0x8b8c,
		NEAREST: 0x2600,
		LINEAR: 0x2601,
		NEAREST_MIPMAP_NEAREST: 0x2700,
		LINEAR_MIPMAP_NEAREST: 0x2701,
		NEAREST_MIPMAP_LINEAR: 0x2702,
		LINEAR_MIPMAP_LINEAR: 0x2703,
		TEXTURE_MAG_FILTER: 0x2800,
		TEXTURE_MIN_FILTER: 0x2801,
		TEXTURE_WRAP_S: 0x2802,
		TEXTURE_WRAP_T: 0x2803,
		TEXTURE_2D: 0x0de1,
		TEXTURE_CUBE_MAP: 0x8513,
		TEXTURE0: 0x84c0,
		REPEAT: 0x2901,
		CLAMP_TO_EDGE: 0x812f,
		MIRRORED_REPEAT: 0x8370,
		BYTE: 0x1400,
		UNSIGNED_BYTE: 0x1401,
		SHORT: 0x1402,
		UNSIGNED_SHORT: 0x1403,
		INT: 0x1404,
		UNSIGNED_INT: 0x1405,
		FLOAT: 0x1406,
		DEPTH_COMPONENT: 0x1902,
		ALPHA: 0x1906,
		RGB: 0x1907,
		RGBA: 0x1908,
		LUMINANCE: 0x1909,
		LUMINANCE_ALPHA: 0x190a,
		FRAGMENT_SHADER: 0x8b30,
		VERTEX_SHADER: 0x8b31,
		COMPILE_STATUS: 0x8b81,
		LINK_STATUS: 0x8b82,
		VALIDATE_STATUS: 0x8b83,
		DELETE_STATUS: 0x8b80,
		ACTIVE_UNIFORMS: 0x8b86,
		ACTIVE_ATTRIBUTES: 0x8b89,
		MAX_VERTEX_ATTRIBS: 0x8869,
		MAX_TEXTURE_SIZE: 0x0d33,
		MAX_VIEWPORT_DIMS: 0x0d3a,
		MAX_TEXTURE_IMAGE_UNITS: 0x8872,
		MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
		VIEWPORT: 0x0ba2,
		SCISSOR_BOX: 0x0c10,
		COLOR_CLEAR_VALUE: 0x0c22,
		FRAMEBUFFER: 0x8d40,
		RENDERBUFFER: 0x8d41,
		RGBA4: 0x8056,
		RGB5_A1: 0x8057,
		RGB565: 0x8d62,
		DEPTH_COMPONENT16: 0x81a5,
		STENCIL_INDEX8: 0x8d48,
		DEPTH_STENCIL: 0x84f9,
		COLOR_ATTACHMENT0: 0x8ce0,
		DEPTH_ATTACHMENT: 0x8d00,
		STENCIL_ATTACHMENT: 0x8d20,
		DEPTH_STENCIL_ATTACHMENT: 0x821a,
		FRAMEBUFFER_COMPLETE: 0x8cd5,
		UNPACK_ALIGNMENT: 0x0cf5,
		PACK_ALIGNMENT: 0x0d05,
		UNPACK_FLIP_Y_WEBGL: 0x9240,
		UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
		UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
		/* WebGL2 constants */
		COLOR: 0x1800,
		DEPTH: 0x1801,
		STENCIL: 0x1802,
		READ_FRAMEBUFFER: 0x8ca8,
		DRAW_FRAMEBUFFER: 0x8ca9,
		DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
		READ_FRAMEBUFFER_BINDING: 0x8caa,
		UNIFORM_BUFFER: 0x8a11,
		RGBA8: 0x8058,
		RGB8: 0x8051,
		R8: 0x8229,
		RG8: 0x822b,
		R16F: 0x822d,
		R32F: 0x822e,
		RG16F: 0x822f,
		RG32F: 0x8230,
		RGB16F: 0x881b,
		RGB32F: 0x8815,
		RGBA16F: 0x881a,
		RGBA32F: 0x8814,
		R11F_G11F_B10F: 0x8c3a,
		DEPTH_COMPONENT24: 0x81a6,
		DEPTH_COMPONENT32F: 0x8cac,
		DEPTH24_STENCIL8: 0x88f0,
		DEPTH32F_STENCIL8: 0x8cad,
		UNSIGNED_INT_24_8: 0x84fa,
		HALF_FLOAT: 0x140b,
		RED: 0x1903,
		RG: 0x8227,
		RED_INTEGER: 0x8d94,
		RG_INTEGER: 0x8228,
		RGB_INTEGER: 0x8d98,
		RGBA_INTEGER: 0x8d99,
		TEXTURE_3D: 0x806f,
		TEXTURE_2D_ARRAY: 0x8c1a,
		TEXTURE_WRAP_R: 0x8072,
		COLOR_ATTACHMENT1: 0x8ce1,
		COLOR_ATTACHMENT2: 0x8ce2,
		COLOR_ATTACHMENT3: 0x8ce3,
		COLOR_ATTACHMENT4: 0x8ce4,
		COLOR_ATTACHMENT5: 0x8ce5,
		COLOR_ATTACHMENT6: 0x8ce6,
		COLOR_ATTACHMENT7: 0x8ce7,
		MAX_DRAW_BUFFERS: 0x8824,
		MAX_COLOR_ATTACHMENTS: 0x8cdf,
		MAX_SAMPLES: 0x8d57,
		VERTEX_ARRAY_BINDING: 0x85b5,
		INVALID_INDEX: 0xffffffff,
	};

	/* ---- Lightweight object wrappers ---- */
	class WebGLHandle {
		constructor(id, kind) {
			this._id = id;
			this._kind = kind;
		}
	}
	class WebGLUniformLocation {
		constructor(loc) {
			this._loc = loc;
		}
	}

	function encodeUtf8(str) {
		if (typeof TextEncoder === 'function') {
			return new TextEncoder().encode(String(str));
		}
		const s = String(str);
		const out = new Uint8Array(s.length);
		for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
		return out;
	}

	const GL_B64 =
		'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

	function encodeBase64(u8) {
		if (!u8 || u8.length === 0) return '';
		let out = '';
		const len = u8.length;
		for (let i = 0; i < len; i += 3) {
			const a = u8[i];
			const b = i + 1 < len ? u8[i + 1] : 0;
			const c = i + 2 < len ? u8[i + 2] : 0;
			const n = (a << 16) | (b << 8) | c;
			out += GL_B64[(n >> 18) & 63] + GL_B64[(n >> 12) & 63];
			out += i + 1 < len ? GL_B64[(n >> 6) & 63] : '=';
			out += i + 2 < len ? GL_B64[n & 63] : '=';
		}
		return out;
	}

	function decodeBase64(b64) {
		if (typeof atob === 'function') {
			const bin = atob(b64);
			const out = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
			return out;
		}
		const chars =
			'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
		const clean = String(b64).replace(/=+$/, '');
		const out = new Uint8Array((clean.length * 3) >> 2);
		let p = 0;
		for (let i = 0; i < clean.length; i += 4) {
			const a = chars.indexOf(clean[i]);
			const b = chars.indexOf(clean[i + 1]);
			const c = i + 2 < clean.length ? chars.indexOf(clean[i + 2]) : 0;
			const d = i + 3 < clean.length ? chars.indexOf(clean[i + 3]) : 0;
			out[p++] = (a << 2) | (b >> 4);
			if (i + 2 < clean.length) out[p++] = ((b & 15) << 4) | (c >> 2);
			if (i + 3 < clean.length) out[p++] = ((c & 3) << 6) | d;
		}
		return out;
	}

	function toUint8View(src) {
		if (!src) return null;
		if (src instanceof Uint8Array) return src;
		if (ArrayBuffer.isView(src)) {
			return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
		}
		if (src instanceof ArrayBuffer) {
			return new Uint8Array(src);
		}
		return null;
	}

	function toUint8Slice(src, srcOffset, srcLength) {
		const u8 = toUint8View(src);
		if (!u8) return null;
		const bpe = src && src.BYTES_PER_ELEMENT ? src.BYTES_PER_ELEMENT : 1;
		const byteOff = srcOffset ? (srcOffset >>> 0) * bpe : 0;
		if (byteOff >= u8.byteLength) return u8.subarray(u8.byteLength);
		const avail = u8.byteLength - byteOff;
		const byteLen = srcLength
			? Math.min(avail, (srcLength >>> 0) * bpe)
			: avail;
		if (byteOff === 0 && byteLen === u8.byteLength) return u8;
		return u8.subarray(byteOff, byteOff + byteLen);
	}

	function texBytesPerPixel(fmt, type) {
		switch (type) {
			case 0x8033: /* UNSIGNED_SHORT_4_4_4_4 */
			case 0x8034: /* UNSIGNED_SHORT_5_5_5_1 */
			case 0x8363 /* UNSIGNED_SHORT_5_6_5 */:
				return 2;
			case 0x8368: /* UNSIGNED_INT_2_10_10_10_REV */
			case 0x8c3b: /* UNSIGNED_INT_10F_11F_11F_REV */
			case 0x8c3e: /* UNSIGNED_INT_5_9_9_9_REV */
			case 0x84fa /* UNSIGNED_INT_24_8 */:
				return 4;
			case 0x8dad /* FLOAT_32_UNSIGNED_INT_24_8_REV */:
				return 8;
		}
		let bpc = 0;
		switch (type) {
			case 0x1400: /* BYTE */
			case 0x1401 /* UNSIGNED_BYTE */:
				bpc = 1;
				break;
			case 0x1402: /* SHORT */
			case 0x1403: /* UNSIGNED_SHORT */
			case 0x140b: /* HALF_FLOAT */
			case 0x8d61 /* HALF_FLOAT_OES */:
				bpc = 2;
				break;
			case 0x1404: /* INT */
			case 0x1405: /* UNSIGNED_INT */
			case 0x1406 /* FLOAT */:
				bpc = 4;
				break;
			default:
				return 0;
		}
		let comps = 0;
		switch (fmt) {
			case 0x1902: /* DEPTH_COMPONENT */
			case 0x1903: /* RED */
			case 0x1906: /* ALPHA */
			case 0x1909: /* LUMINANCE */
			case 0x8d94 /* RED_INTEGER */:
				comps = 1;
				break;
			case 0x190a: /* LUMINANCE_ALPHA */
			case 0x8227: /* RG */
			case 0x8228 /* RG_INTEGER */:
				comps = 2;
				break;
			case 0x1907: /* RGB */
			case 0x8d98: /* RGB_INTEGER */
			case 0x8c40 /* SRGB */:
				comps = 3;
				break;
			case 0x1908: /* RGBA */
			case 0x8d99: /* RGBA_INTEGER */
			case 0x8c42 /* SRGB_ALPHA */:
				comps = 4;
				break;
			default:
				return 0;
		}
		return bpc * comps;
	}

	function texByteLength(
		w,
		h,
		fmt,
		type,
		align,
		rowLength,
		skipRows,
		skipPixels,
	) {
		const width = w | 0;
		const height = h | 0;
		if (width <= 0 || height <= 0) return 0;
		const bpp = texBytesPerPixel(fmt >>> 0, type >>> 0);
		if (bpp <= 0) return -1;
		const a =
			align === 1 || align === 2 || align === 4 || align === 8 ? align : 4;
		const rowPixels = rowLength > 0 ? rowLength : width;
		const rawStride = rowPixels * bpp;
		const stride = (rawStride + a - 1) & ~(a - 1);
		const sr = skipRows > 0 ? skipRows : 0;
		const sp = skipPixels > 0 ? skipPixels : 0;
		return stride * (sr + height - 1) + (sp + width) * bpp;
	}

	function hasHostGlBindings() {
		return (
			typeof g.__rw_gl_create_ctx === 'function' &&
			typeof g.__rw_gl_exec_batch === 'function' &&
			typeof g.__rw_gl_query === 'function'
		);
	}

	/* ---- Reusable binary command encoder ---- */
	class CmdStream {
		constructor() {
			this.buf = new Uint8Array(16384);
			this.dv = new DataView(this.buf.buffer);
			this.pos = 0;
			this.reset();
		}
		reset() {
			this.dv.setUint32(0, CMD_MAGIC, true);
			this.dv.setUint16(4, CMD_VERSION, true);
			this.dv.setUint16(6, 0, true);
			this.pos = CMD_HDR_LEN;
		}
		ensure(extra) {
			if (this.pos + extra <= this.buf.length) return;
			let ncap = this.buf.length;
			while (this.pos + extra > ncap) ncap *= 2;
			const nb = new Uint8Array(ncap);
			nb.set(this.buf.subarray(0, this.pos), 0);
			this.buf = nb;
			this.dv = new DataView(this.buf.buffer);
		}
		u8(v) {
			this.ensure(1);
			this.buf[this.pos++] = v & 0xff;
		}
		u32(v) {
			this.ensure(4);
			this.dv.setUint32(this.pos, v >>> 0, true);
			this.pos += 4;
		}
		i32(v) {
			this.ensure(4);
			this.dv.setInt32(this.pos, v | 0, true);
			this.pos += 4;
		}
		f32(v) {
			this.ensure(4);
			this.dv.setFloat32(this.pos, Number(v) || 0, true);
			this.pos += 4;
		}
		bytes(u8arr) {
			if (!u8arr || u8arr.byteLength === 0) return;
			this.ensure(u8arr.byteLength);
			this.buf.set(u8arr, this.pos);
			this.pos += u8arr.byteLength;
		}
		hasPending() {
			return this.pos > CMD_HDR_LEN;
		}
	}

	/* ---- HostWebGLRenderingContext ---- */
	class HostWebGLRenderingContext {
		constructor(canvas, version, options) {
			this.canvas = canvas;
			this._version = version;
			this._options = options || {};
			this._cmd = new CmdStream();
			this._nextId = 1;
			this._presentQueued = false;
			this._lost = false;
			this._extensions = Object.create(null);
			this._supportedExtensions = null;
			this._unpackAlignment = 4;
			this._unpackRowLength = 0;
			this._unpackSkipRows = 0;
			this._unpackSkipPixels = 0;

			let flags = 0;
			if (this._options.alpha !== false) flags |= 1;
			if (this._options.depth !== false) flags |= 2;
			if (this._options.stencil) flags |= 4;
			if (this._options.antialias !== false) flags |= 8;
			if (this._options.premultipliedAlpha !== false) flags |= 16;
			if (this._options.preserveDrawingBuffer) flags |= 32;

			const w = Math.max(1, Math.trunc(canvas.width || 300));
			const h = Math.max(1, Math.trunc(canvas.height || 150));
			const rawId = g.__rw_gl_create_ctx(version, w, h, flags);
			const id = typeof rawId === 'string' ? Number(rawId) : Number(rawId);
			if (!Number.isFinite(id) || id <= 0) {
				throw new Error('__rw_gl_create_ctx failed');
			}
			this._ctxId = id;
		}

		get drawingBufferWidth() {
			return Math.max(1, Math.trunc(this.canvas.width || 300));
		}
		get drawingBufferHeight() {
			return Math.max(1, Math.trunc(this.canvas.height || 150));
		}

		_flush() {
			if (!this._cmd.hasPending()) return;
			const slice = this._cmd.buf.subarray(0, this._cmd.pos);
			const b64 = encodeBase64(slice);
			this._cmd.reset();
			g.__rw_gl_exec_batch(this._ctxId, b64);
		}

		_schedulePresent() {
			if (this._presentQueued) return;
			this._presentQueued = true;
			const schedule =
				typeof queueMicrotask === 'function'
					? queueMicrotask
					: (fn) => Promise.resolve().then(fn);
			schedule(() => {
				this._presentQueued = false;
				this._flush();
				const c = this.canvas;
				const nodeId =
					c && typeof c.nodeId === 'number' && c.nodeId > 0 ? c.nodeId : 0;
				if (nodeId > 0 && typeof g.__rw_gl_present === 'function') {
					g.__rw_gl_present(this._ctxId, nodeId);
				}
			});
		}

		_query(op, argsObj) {
			this._flush();
			const raw = g.__rw_gl_query(
				this._ctxId,
				op,
				JSON.stringify(argsObj || {}),
			);
			if (raw === null || raw === undefined) return null;
			if (typeof raw === 'string') {
				if (raw.length === 0) return '';
				try {
					return JSON.parse(raw);
				} catch {
					return raw;
				}
			}
			return raw;
		}

		_idOf(obj) {
			return obj && typeof obj._id === 'number' ? obj._id : 0;
		}
		_locOf(loc) {
			return loc && typeof loc._loc === 'number'
				? loc._loc
				: typeof loc === 'number'
					? loc
					: -1;
		}

		/* State */
		viewport(x, y, w, h) {
			const c = this._cmd;
			c.u8(OP.VIEWPORT);
			c.i32(x);
			c.i32(y);
			c.i32(w);
			c.i32(h);
		}
		scissor(x, y, w, h) {
			const c = this._cmd;
			c.u8(OP.SCISSOR);
			c.i32(x);
			c.i32(y);
			c.i32(w);
			c.i32(h);
		}
		clearColor(r, gg, b, a) {
			const c = this._cmd;
			c.u8(OP.CLEAR_COLOR);
			c.f32(r);
			c.f32(gg);
			c.f32(b);
			c.f32(a);
		}
		clearDepth(d) {
			const c = this._cmd;
			c.u8(OP.CLEAR_DEPTH);
			c.f32(d);
		}
		clearStencil(s) {
			const c = this._cmd;
			c.u8(OP.CLEAR_STENCIL);
			c.i32(s);
		}
		clear(mask) {
			const c = this._cmd;
			c.u8(OP.CLEAR);
			c.u32(mask);
			this._schedulePresent();
		}
		enable(cap) {
			const c = this._cmd;
			c.u8(OP.ENABLE);
			c.u32(cap);
		}
		disable(cap) {
			const c = this._cmd;
			c.u8(OP.DISABLE);
			c.u32(cap);
		}
		colorMask(r, gg, b, a) {
			const c = this._cmd;
			c.u8(OP.COLOR_MASK);
			c.u8(r ? 1 : 0);
			c.u8(gg ? 1 : 0);
			c.u8(b ? 1 : 0);
			c.u8(a ? 1 : 0);
		}
		depthMask(f) {
			const c = this._cmd;
			c.u8(OP.DEPTH_MASK);
			c.u8(f ? 1 : 0);
		}
		depthFunc(fn) {
			const c = this._cmd;
			c.u8(OP.DEPTH_FUNC);
			c.u32(fn);
		}
		depthRange(zn, zf) {
			const c = this._cmd;
			c.u8(OP.DEPTH_RANGE);
			c.f32(zn);
			c.f32(zf);
		}
		cullFace(m) {
			const c = this._cmd;
			c.u8(OP.CULL_FACE);
			c.u32(m);
		}
		frontFace(m) {
			const c = this._cmd;
			c.u8(OP.FRONT_FACE);
			c.u32(m);
		}
		blendFunc(s, d) {
			const c = this._cmd;
			c.u8(OP.BLEND_FUNC);
			c.u32(s);
			c.u32(d);
		}
		blendFuncSeparate(sr, dr, sa, da) {
			const c = this._cmd;
			c.u8(OP.BLEND_FUNC_SEPARATE);
			c.u32(sr);
			c.u32(dr);
			c.u32(sa);
			c.u32(da);
		}
		blendEquation(m) {
			const c = this._cmd;
			c.u8(OP.BLEND_EQUATION);
			c.u32(m);
		}
		blendEquationSeparate(mr, ma) {
			const c = this._cmd;
			c.u8(OP.BLEND_EQUATION_SEPARATE);
			c.u32(mr);
			c.u32(ma);
		}
		blendColor(r, gg, b, a) {
			const c = this._cmd;
			c.u8(OP.BLEND_COLOR);
			c.f32(r);
			c.f32(gg);
			c.f32(b);
			c.f32(a);
		}
		stencilFunc(fn, ref, m) {
			const c = this._cmd;
			c.u8(OP.STENCIL_FUNC);
			c.u32(fn);
			c.i32(ref);
			c.u32(m);
		}
		stencilFuncSeparate(face, fn, ref, m) {
			const c = this._cmd;
			c.u8(OP.STENCIL_FUNC_SEPARATE);
			c.u32(face);
			c.u32(fn);
			c.i32(ref);
			c.u32(m);
		}
		stencilOp(f, zf, zp) {
			const c = this._cmd;
			c.u8(OP.STENCIL_OP);
			c.u32(f);
			c.u32(zf);
			c.u32(zp);
		}
		stencilOpSeparate(face, f, zf, zp) {
			const c = this._cmd;
			c.u8(OP.STENCIL_OP_SEPARATE);
			c.u32(face);
			c.u32(f);
			c.u32(zf);
			c.u32(zp);
		}
		stencilMask(m) {
			const c = this._cmd;
			c.u8(OP.STENCIL_MASK);
			c.u32(m);
		}
		stencilMaskSeparate(face, m) {
			const c = this._cmd;
			c.u8(OP.STENCIL_MASK_SEPARATE);
			c.u32(face);
			c.u32(m);
		}
		pixelStorei(pname, param) {
			const v = param ? (typeof param === 'boolean' ? 1 : param | 0) : 0;
			if (pname === 0x0cf5 && (v === 1 || v === 2 || v === 4 || v === 8)) {
				this._unpackAlignment = v;
			} else if (pname === 0x0cf2 && v >= 0) {
				this._unpackRowLength = v;
			} else if (pname === 0x0cf3 && v >= 0) {
				this._unpackSkipRows = v;
			} else if (pname === 0x0cf4 && v >= 0) {
				this._unpackSkipPixels = v;
			}
			const c = this._cmd;
			c.u8(OP.PIXEL_STOREI);
			c.u32(pname);
			c.i32(v);
		}
		lineWidth(w) {
			const c = this._cmd;
			c.u8(OP.LINE_WIDTH);
			c.f32(w);
		}
		polygonOffset(f, u) {
			const c = this._cmd;
			c.u8(OP.POLYGON_OFFSET);
			c.f32(f);
			c.f32(u);
		}
		flush() {
			this._cmd.u8(OP.FLUSH);
			this._flush();
		}
		finish() {
			this._cmd.u8(OP.FINISH);
			this._flush();
		}

		/* Buffers */
		createBuffer() {
			const id = this._nextId++;
			this._cmd.u8(OP.CREATE_BUFFER);
			this._cmd.u32(id);
			return new WebGLHandle(id, 'buffer');
		}
		deleteBuffer(b) {
			const id = this._idOf(b);
			if (id) {
				this._cmd.u8(OP.DELETE_BUFFER);
				this._cmd.u32(id);
			}
		}
		bindBuffer(target, b) {
			this._cmd.u8(OP.BIND_BUFFER);
			this._cmd.u32(target);
			this._cmd.u32(this._idOf(b));
		}
		bufferData(target, dataOrSize, usage, srcOffset, srcLength) {
			const c = this._cmd;
			if (typeof dataOrSize === 'number') {
				c.u8(OP.BUFFER_DATA);
				c.u32(target);
				c.u32(usage);
				c.u32(dataOrSize >>> 0);
				c.u8(0);
			} else {
				const u8 = toUint8Slice(dataOrSize, srcOffset, srcLength);
				const len = u8 ? u8.byteLength : 0;
				c.u8(OP.BUFFER_DATA);
				c.u32(target);
				c.u32(usage);
				c.u32(len);
				c.u8(u8 ? 1 : 0);
				if (u8) c.bytes(u8);
			}
		}
		bufferSubData(target, offset, data, srcOffset, srcLength) {
			const u8 = toUint8Slice(data, srcOffset, srcLength);
			if (!u8) return;
			const c = this._cmd;
			c.u8(OP.BUFFER_SUB_DATA);
			c.u32(target);
			c.u32(offset >>> 0);
			c.u32(u8.byteLength);
			c.bytes(u8);
		}

		/* Shaders & Programs */
		createShader(type) {
			const id = this._nextId++;
			this._cmd.u8(OP.CREATE_SHADER);
			this._cmd.u32(id);
			this._cmd.u32(type);
			return new WebGLHandle(id, 'shader');
		}
		deleteShader(s) {
			const id = this._idOf(s);
			if (id) {
				this._cmd.u8(OP.DELETE_SHADER);
				this._cmd.u32(id);
			}
		}
		shaderSource(s, src) {
			const id = this._idOf(s);
			if (!id) return;
			const bytes = encodeUtf8(src);
			const c = this._cmd;
			c.u8(OP.SHADER_SOURCE);
			c.u32(id);
			c.u32(bytes.byteLength);
			c.bytes(bytes);
		}
		compileShader(s) {
			const id = this._idOf(s);
			if (id) {
				this._cmd.u8(OP.COMPILE_SHADER);
				this._cmd.u32(id);
			}
		}
		createProgram() {
			const id = this._nextId++;
			this._cmd.u8(OP.CREATE_PROGRAM);
			this._cmd.u32(id);
			return new WebGLHandle(id, 'program');
		}
		deleteProgram(p) {
			const id = this._idOf(p);
			if (id) {
				this._cmd.u8(OP.DELETE_PROGRAM);
				this._cmd.u32(id);
			}
		}
		attachShader(p, s) {
			this._cmd.u8(OP.ATTACH_SHADER);
			this._cmd.u32(this._idOf(p));
			this._cmd.u32(this._idOf(s));
		}
		detachShader(p, s) {
			this._cmd.u8(OP.DETACH_SHADER);
			this._cmd.u32(this._idOf(p));
			this._cmd.u32(this._idOf(s));
		}
		linkProgram(p) {
			const id = this._idOf(p);
			if (id) {
				this._cmd.u8(OP.LINK_PROGRAM);
				this._cmd.u32(id);
			}
		}
		useProgram(p) {
			this._cmd.u8(OP.USE_PROGRAM);
			this._cmd.u32(this._idOf(p));
		}
		bindAttribLocation(p, idx, name) {
			const bytes = encodeUtf8(name);
			const c = this._cmd;
			c.u8(OP.BIND_ATTRIB_LOCATION);
			c.u32(this._idOf(p));
			c.u32(idx);
			c.u32(bytes.byteLength);
			c.bytes(bytes);
		}

		/* Uniforms */
		uniform1i(loc, v0) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_1I);
			this._cmd.i32(l);
			this._cmd.i32(v0);
		}
		uniform2i(loc, v0, v1) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_2I);
			this._cmd.i32(l);
			this._cmd.i32(v0);
			this._cmd.i32(v1);
		}
		uniform3i(loc, v0, v1, v2) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_3I);
			this._cmd.i32(l);
			this._cmd.i32(v0);
			this._cmd.i32(v1);
			this._cmd.i32(v2);
		}
		uniform4i(loc, v0, v1, v2, v3) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_4I);
			this._cmd.i32(l);
			this._cmd.i32(v0);
			this._cmd.i32(v1);
			this._cmd.i32(v2);
			this._cmd.i32(v3);
		}
		uniform1f(loc, v0) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_1F);
			this._cmd.i32(l);
			this._cmd.f32(v0);
		}
		uniform2f(loc, v0, v1) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_2F);
			this._cmd.i32(l);
			this._cmd.f32(v0);
			this._cmd.f32(v1);
		}
		uniform3f(loc, v0, v1, v2) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_3F);
			this._cmd.i32(l);
			this._cmd.f32(v0);
			this._cmd.f32(v1);
			this._cmd.f32(v2);
		}
		uniform4f(loc, v0, v1, v2, v3) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_4F);
			this._cmd.i32(l);
			this._cmd.f32(v0);
			this._cmd.f32(v1);
			this._cmd.f32(v2);
			this._cmd.f32(v3);
		}
		_uniformFv(loc, comp, vals, srcOffset, srcLength) {
			const l = this._locOf(loc);
			if (l < 0 || !vals) return;
			let f32 = vals instanceof Float32Array ? vals : new Float32Array(vals);
			const off = srcOffset ? srcOffset >>> 0 : 0;
			const len = srcLength ? srcLength >>> 0 : Math.max(0, f32.length - off);
			if (off > 0 || len < f32.length) {
				f32 = f32.subarray(off, Math.min(f32.length, off + len));
			}
			const count = Math.floor(f32.length / comp);
			if (count <= 0) return;
			const c = this._cmd;
			c.u8(OP.UNIFORM_FV);
			c.i32(l);
			c.u8(comp);
			c.u32(count);
			c.bytes(new Uint8Array(f32.buffer, f32.byteOffset, count * comp * 4));
		}
		_uniformIv(loc, comp, vals, srcOffset, srcLength) {
			const l = this._locOf(loc);
			if (l < 0 || !vals) return;
			let i32 = vals instanceof Int32Array ? vals : new Int32Array(vals);
			const off = srcOffset ? srcOffset >>> 0 : 0;
			const len = srcLength ? srcLength >>> 0 : Math.max(0, i32.length - off);
			if (off > 0 || len < i32.length) {
				i32 = i32.subarray(off, Math.min(i32.length, off + len));
			}
			const count = Math.floor(i32.length / comp);
			if (count <= 0) return;
			const c = this._cmd;
			c.u8(OP.UNIFORM_IV);
			c.i32(l);
			c.u8(comp);
			c.u32(count);
			c.bytes(new Uint8Array(i32.buffer, i32.byteOffset, count * comp * 4));
		}
		_uniformMat(loc, dim, transpose, vals, srcOffset, srcLength) {
			const l = this._locOf(loc);
			if (l < 0 || !vals) return;
			let f32 = vals instanceof Float32Array ? vals : new Float32Array(vals);
			const off = srcOffset ? srcOffset >>> 0 : 0;
			const len = srcLength ? srcLength >>> 0 : Math.max(0, f32.length - off);
			if (off > 0 || len < f32.length) {
				f32 = f32.subarray(off, Math.min(f32.length, off + len));
			}
			const count = Math.floor(f32.length / (dim * dim));
			if (count <= 0) return;
			const c = this._cmd;
			c.u8(OP.UNIFORM_MATRIX_FV);
			c.i32(l);
			c.u8(dim);
			c.u8(transpose ? 1 : 0);
			c.u32(count);
			c.bytes(
				new Uint8Array(f32.buffer, f32.byteOffset, count * dim * dim * 4),
			);
		}
		uniform1fv(l, v, o, n) {
			this._uniformFv(l, 1, v, o, n);
		}
		uniform2fv(l, v, o, n) {
			this._uniformFv(l, 2, v, o, n);
		}
		uniform3fv(l, v, o, n) {
			this._uniformFv(l, 3, v, o, n);
		}
		uniform4fv(l, v, o, n) {
			this._uniformFv(l, 4, v, o, n);
		}
		uniform1iv(l, v, o, n) {
			this._uniformIv(l, 1, v, o, n);
		}
		uniform2iv(l, v, o, n) {
			this._uniformIv(l, 2, v, o, n);
		}
		uniform3iv(l, v, o, n) {
			this._uniformIv(l, 3, v, o, n);
		}
		uniform4iv(l, v, o, n) {
			this._uniformIv(l, 4, v, o, n);
		}
		uniformMatrix2fv(l, t, v, o, n) {
			this._uniformMat(l, 2, t, v, o, n);
		}
		uniformMatrix3fv(l, t, v, o, n) {
			this._uniformMat(l, 3, t, v, o, n);
		}
		uniformMatrix4fv(l, t, v, o, n) {
			this._uniformMat(l, 4, t, v, o, n);
		}

		/* Attributes */
		enableVertexAttribArray(idx) {
			this._cmd.u8(OP.ENABLE_VERTEX_ATTRIB);
			this._cmd.u32(idx);
		}
		disableVertexAttribArray(idx) {
			this._cmd.u8(OP.DISABLE_VERTEX_ATTRIB);
			this._cmd.u32(idx);
		}
		vertexAttribPointer(idx, size, type, norm, stride, off) {
			const c = this._cmd;
			c.u8(OP.VERTEX_ATTRIB_POINTER);
			c.u32(idx);
			c.i32(size);
			c.u32(type);
			c.u8(norm ? 1 : 0);
			c.i32(stride);
			c.u32(off >>> 0);
		}
		vertexAttrib1f(i, x) {
			this.vertexAttrib4f(i, x, 0, 0, 1);
		}
		vertexAttrib2f(i, x, y) {
			this.vertexAttrib4f(i, x, y, 0, 1);
		}
		vertexAttrib3f(i, x, y, z) {
			this.vertexAttrib4f(i, x, y, z, 1);
		}
		vertexAttrib4f(i, x, y, z, w) {
			const c = this._cmd;
			c.u8(OP.VERTEX_ATTRIB_4F);
			c.u32(i);
			c.f32(x);
			c.f32(y);
			c.f32(z);
			c.f32(w);
		}

		/* Textures */
		createTexture() {
			const id = this._nextId++;
			this._cmd.u8(OP.CREATE_TEXTURE);
			this._cmd.u32(id);
			return new WebGLHandle(id, 'texture');
		}
		deleteTexture(t) {
			const id = this._idOf(t);
			if (id) {
				this._cmd.u8(OP.DELETE_TEXTURE);
				this._cmd.u32(id);
			}
		}
		activeTexture(u) {
			this._cmd.u8(OP.ACTIVE_TEXTURE);
			this._cmd.u32(u);
		}
		bindTexture(target, t) {
			this._cmd.u8(OP.BIND_TEXTURE);
			this._cmd.u32(target);
			this._cmd.u32(this._idOf(t));
		}
		_sliceTexPixels(pixels, w, h, fmt, type, srcOffset) {
			let u8 = toUint8Slice(pixels, srcOffset, 0);
			if (!u8) return null;
			const req = texByteLength(
				w,
				h,
				fmt,
				type,
				this._unpackAlignment,
				this._unpackRowLength,
				this._unpackSkipRows,
				this._unpackSkipPixels,
			);
			if (req >= 0 && u8.byteLength > req) {
				u8 = u8.subarray(0, req);
			}
			return u8;
		}
		texImage2D(target, level, ifmt, a3, a4, a5, a6, a7, a8, a9) {
			let w, h, border, fmt, type, pixels;
			let srcOffset = 0;
			if (arguments.length >= 9) {
				w = a3;
				h = a4;
				border = a5;
				fmt = a6;
				type = a7;
				pixels = a8;
				if (arguments.length >= 10 && a9) srcOffset = a9 >>> 0;
			} else {
				fmt = a3;
				type = a4;
				const src = a5;
				w = src ? src.width || 0 : 0;
				h = src ? src.height || 0 : 0;
				border = 0;
				pixels = src && (src.data || src._rgba) ? src.data || src._rgba : null;
			}
			const u8 = this._sliceTexPixels(pixels, w, h, fmt, type, srcOffset);
			const len = u8 ? u8.byteLength : 0;
			const c = this._cmd;
			c.u8(OP.TEX_IMAGE_2D);
			c.u32(target);
			c.i32(level);
			c.i32(ifmt);
			c.i32(w);
			c.i32(h);
			c.i32(border);
			c.u32(fmt);
			c.u32(type);
			c.u32(len);
			c.u8(u8 ? 1 : 0);
			if (u8) c.bytes(u8);
		}
		texSubImage2D(target, level, xoff, yoff, a4, a5, a6, a7, a8, a9) {
			let w, h, fmt, type, pixels;
			let srcOffset = 0;
			if (arguments.length >= 9) {
				w = a4;
				h = a5;
				fmt = a6;
				type = a7;
				pixels = a8;
				if (arguments.length >= 10 && a9) srcOffset = a9 >>> 0;
			} else {
				fmt = a4;
				type = a5;
				const src = a6;
				w = src ? src.width || 0 : 0;
				h = src ? src.height || 0 : 0;
				pixels = src && (src.data || src._rgba) ? src.data || src._rgba : null;
			}
			const u8 = this._sliceTexPixels(pixels, w, h, fmt, type, srcOffset);
			if (!u8) return;
			const c = this._cmd;
			c.u8(OP.TEX_SUB_IMAGE_2D);
			c.u32(target);
			c.i32(level);
			c.i32(xoff);
			c.i32(yoff);
			c.i32(w);
			c.i32(h);
			c.u32(fmt);
			c.u32(type);
			c.u32(u8.byteLength);
			c.bytes(u8);
		}
		texParameteri(target, pname, param) {
			const c = this._cmd;
			c.u8(OP.TEX_PARAMETERI);
			c.u32(target);
			c.u32(pname);
			c.i32(param);
		}
		texParameterf(target, pname, param) {
			const c = this._cmd;
			c.u8(OP.TEX_PARAMETERF);
			c.u32(target);
			c.u32(pname);
			c.f32(param);
		}
		generateMipmap(target) {
			this._cmd.u8(OP.GENERATE_MIPMAP);
			this._cmd.u32(target);
		}

		/* Framebuffers & Renderbuffers */
		createFramebuffer() {
			const id = this._nextId++;
			this._cmd.u8(OP.CREATE_FRAMEBUFFER);
			this._cmd.u32(id);
			return new WebGLHandle(id, 'framebuffer');
		}
		deleteFramebuffer(fb) {
			const id = this._idOf(fb);
			if (id) {
				this._cmd.u8(OP.DELETE_FRAMEBUFFER);
				this._cmd.u32(id);
			}
		}
		bindFramebuffer(target, fb) {
			this._cmd.u8(OP.BIND_FRAMEBUFFER);
			this._cmd.u32(target);
			this._cmd.u32(this._idOf(fb));
		}
		framebufferTexture2D(target, att, textarget, tex, level) {
			const c = this._cmd;
			c.u8(OP.FRAMEBUFFER_TEXTURE_2D);
			c.u32(target);
			c.u32(att);
			c.u32(textarget);
			c.u32(this._idOf(tex));
			c.i32(level);
		}
		createRenderbuffer() {
			const id = this._nextId++;
			this._cmd.u8(OP.CREATE_RENDERBUFFER);
			this._cmd.u32(id);
			return new WebGLHandle(id, 'renderbuffer');
		}
		deleteRenderbuffer(rb) {
			const id = this._idOf(rb);
			if (id) {
				this._cmd.u8(OP.DELETE_RENDERBUFFER);
				this._cmd.u32(id);
			}
		}
		bindRenderbuffer(target, rb) {
			this._cmd.u8(OP.BIND_RENDERBUFFER);
			this._cmd.u32(target);
			this._cmd.u32(this._idOf(rb));
		}
		renderbufferStorage(target, ifmt, w, h) {
			const c = this._cmd;
			c.u8(OP.RENDERBUFFER_STORAGE);
			c.u32(target);
			c.u32(ifmt);
			c.i32(w);
			c.i32(h);
		}
		framebufferRenderbuffer(target, att, rbt, rb) {
			const c = this._cmd;
			c.u8(OP.FRAMEBUFFER_RENDERBUFFER);
			c.u32(target);
			c.u32(att);
			c.u32(rbt);
			c.u32(this._idOf(rb));
		}

		/* Draw calls */
		drawArrays(mode, first, count) {
			const c = this._cmd;
			c.u8(OP.DRAW_ARRAYS);
			c.u32(mode);
			c.i32(first);
			c.i32(count);
			this._schedulePresent();
		}
		drawElements(mode, count, type, offset) {
			const c = this._cmd;
			c.u8(OP.DRAW_ELEMENTS);
			c.u32(mode);
			c.i32(count);
			c.u32(type);
			c.u32(offset >>> 0);
			this._schedulePresent();
		}

		/* Synchronous queries */
		getError() {
			return Number(this._query(QOP.GET_ERROR, {})) || 0;
		}
		getParameter(pname) {
			return this._query(QOP.GET_PARAMETER, { pname: pname >>> 0 });
		}
		getShaderParameter(s, pname) {
			return this._query(QOP.GET_SHADER_PARAMETER, {
				shader: this._idOf(s),
				pname: pname >>> 0,
			});
		}
		getShaderInfoLog(s) {
			return (
				this._query(QOP.GET_SHADER_INFO_LOG, { shader: this._idOf(s) }) || ''
			);
		}
		getProgramParameter(p, pname) {
			return this._query(QOP.GET_PROGRAM_PARAMETER, {
				program: this._idOf(p),
				pname: pname >>> 0,
			});
		}
		getProgramInfoLog(p) {
			return (
				this._query(QOP.GET_PROGRAM_INFO_LOG, { program: this._idOf(p) }) || ''
			);
		}
		getAttribLocation(p, name) {
			return Number(
				this._query(QOP.GET_ATTRIB_LOCATION, {
					program: this._idOf(p),
					name: String(name),
				}),
			);
		}
		getUniformLocation(p, name) {
			const loc = Number(
				this._query(QOP.GET_UNIFORM_LOCATION, {
					program: this._idOf(p),
					name: String(name),
				}),
			);
			return loc >= 0 ? new WebGLUniformLocation(loc) : null;
		}
		checkFramebufferStatus(target) {
			return (
				Number(
					this._query(QOP.CHECK_FRAMEBUFFER_STATUS, { target: target >>> 0 }),
				) || 0
			);
		}
		getSupportedExtensions() {
			if (!this._supportedExtensions) {
				const raw = this._query(QOP.GET_SUPPORTED_EXTENSIONS, {});
				this._supportedExtensions = Array.isArray(raw) ? raw : [];
			}
			return this._supportedExtensions.slice();
		}
		getExtension(name) {
			if (typeof name !== 'string' || name.length === 0) return null;
			const key = name.toLowerCase();
			if (key in this._extensions) return this._extensions[key];

			const supported = this.getSupportedExtensions();
			let canonical = null;
			for (let i = 0; i < supported.length; i++) {
				if (String(supported[i]).toLowerCase() === key) {
					canonical = supported[i];
					break;
				}
			}
			if (!canonical) return null;

			let ext = null;
			if (canonical === 'WEBGL_lose_context') {
				ext = {
					loseContext: () => {
						this._lost = true;
					},
					restoreContext: () => {
						this._lost = false;
					},
				};
			} else if (canonical === 'WEBGL_debug_renderer_info') {
				ext = {
					UNMASKED_VENDOR_WEBGL: 0x9245,
					UNMASKED_RENDERER_WEBGL: 0x9246,
				};
			} else if (canonical === 'OES_vertex_array_object') {
				ext = {
					VERTEX_ARRAY_BINDING_OES: 0x85b5,
					createVertexArrayOES: () => {
						const id = this._nextId++;
						this._cmd.u8(OP.CREATE_VAO);
						this._cmd.u32(id);
						return new WebGLHandle(id, 'vao');
					},
					deleteVertexArrayOES: (v) => {
						const id = this._idOf(v);
						if (id) {
							this._cmd.u8(OP.DELETE_VAO);
							this._cmd.u32(id);
							v._deleted = true;
						}
					},
					isVertexArrayOES: (v) =>
						Boolean(v && v._kind === 'vao' && v._id > 0 && !v._deleted),
					bindVertexArrayOES: (v) => {
						this._cmd.u8(OP.BIND_VAO);
						this._cmd.u32(this._idOf(v));
					},
				};
			} else if (canonical === 'ANGLE_instanced_arrays') {
				ext = {
					VERTEX_ATTRIB_ARRAY_DIVISOR_ANGLE: 0x88fe,
					drawArraysInstancedANGLE: (mode, first, count, primcount) => {
						const c = this._cmd;
						c.u8(OP.DRAW_ARRAYS_INSTANCED);
						c.u32(mode);
						c.i32(first);
						c.i32(count);
						c.i32(primcount);
						this._schedulePresent();
					},
					drawElementsInstancedANGLE: (
						mode,
						count,
						type,
						offset,
						primcount,
					) => {
						const c = this._cmd;
						c.u8(OP.DRAW_ELEMENTS_INSTANCED);
						c.u32(mode);
						c.i32(count);
						c.u32(type);
						c.u32(offset >>> 0);
						c.i32(primcount);
						this._schedulePresent();
					},
					vertexAttribDivisorANGLE: (index, divisor) => {
						this._cmd.u8(OP.VERTEX_ATTRIB_DIVISOR);
						this._cmd.u32(index);
						this._cmd.u32(divisor);
					},
				};
			} else if (canonical === 'EXT_texture_filter_anisotropic') {
				ext = {
					TEXTURE_MAX_ANISOTROPY_EXT: 0x84fe,
					MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff,
				};
			} else if (canonical === 'WEBGL_depth_texture') {
				ext = {
					UNSIGNED_INT_24_8_WEBGL: 0x84fa,
				};
			} else if (
				canonical === 'OES_texture_float' ||
				canonical === 'OES_texture_float_linear' ||
				canonical === 'EXT_color_buffer_float'
			) {
				ext = {};
			}

			if (ext) this._extensions[key] = ext;
			return ext;
		}
		getActiveAttrib(p, idx) {
			return this._query(QOP.GET_ACTIVE_ATTRIB, {
				program: this._idOf(p),
				index: idx | 0,
			});
		}
		getActiveUniform(p, idx) {
			return this._query(QOP.GET_ACTIVE_UNIFORM, {
				program: this._idOf(p),
				index: idx | 0,
			});
		}
		getBufferParameter(target, pname) {
			return this._query(QOP.GET_BUFFER_PARAMETER, {
				target: target >>> 0,
				pname: pname >>> 0,
			});
		}
		readPixels(x, y, w, h, fmt, type, dst, dstOffset) {
			const res = this._query(QOP.READ_PIXELS, {
				x: x | 0,
				y: y | 0,
				width: w | 0,
				height: h | 0,
				format: fmt >>> 0,
				type: type >>> 0,
			});
			if (res && res.data && dst) {
				const bytes = decodeBase64(res.data);
				const out = toUint8View(dst);
				if (out) {
					const bpe = dst.BYTES_PER_ELEMENT || 1;
					const byteOff = dstOffset ? (dstOffset >>> 0) * bpe : 0;
					if (byteOff < out.byteLength) {
						const avail = out.byteLength - byteOff;
						out.set(
							bytes.subarray(0, Math.min(bytes.byteLength, avail)),
							byteOff,
						);
					}
				}
			}
		}
		getContextAttributes() {
			return {
				alpha: this._options.alpha !== false,
				antialias: this._options.antialias !== false,
				depth: this._options.depth !== false,
				failIfMajorPerformanceCaveat: false,
				powerPreference: this._options.powerPreference || 'default',
				premultipliedAlpha: this._options.premultipliedAlpha !== false,
				preserveDrawingBuffer: Boolean(this._options.preserveDrawingBuffer),
				stencil: Boolean(this._options.stencil),
				desynchronized: false,
			};
		}
		isContextLost() {
			return this._lost;
		}
		getShaderPrecisionFormat() {
			return { rangeMin: 127, rangeMax: 127, precision: 23 };
		}
	}

	/* ---- HostWebGL2RenderingContext ---- */
	class HostWebGL2RenderingContext extends HostWebGLRenderingContext {
		constructor(canvas, options) {
			super(canvas, 2, options);
		}
		createVertexArray() {
			const id = this._nextId++;
			this._cmd.u8(OP.CREATE_VAO);
			this._cmd.u32(id);
			return new WebGLHandle(id, 'vao');
		}
		deleteVertexArray(v) {
			const id = this._idOf(v);
			if (id) {
				this._cmd.u8(OP.DELETE_VAO);
				this._cmd.u32(id);
			}
		}
		bindVertexArray(v) {
			this._cmd.u8(OP.BIND_VAO);
			this._cmd.u32(this._idOf(v));
		}
		vertexAttribIPointer(idx, size, type, stride, off) {
			const c = this._cmd;
			c.u8(OP.VERTEX_ATTRIB_IPOINTER);
			c.u32(idx);
			c.i32(size);
			c.u32(type);
			c.i32(stride);
			c.u32(off >>> 0);
		}
		vertexAttribDivisor(idx, div) {
			this._cmd.u8(OP.VERTEX_ATTRIB_DIVISOR);
			this._cmd.u32(idx);
			this._cmd.u32(div);
		}
		drawArraysInstanced(mode, first, count, inst) {
			const c = this._cmd;
			c.u8(OP.DRAW_ARRAYS_INSTANCED);
			c.u32(mode);
			c.i32(first);
			c.i32(count);
			c.i32(inst);
			this._schedulePresent();
		}
		drawElementsInstanced(mode, count, type, offset, inst) {
			const c = this._cmd;
			c.u8(OP.DRAW_ELEMENTS_INSTANCED);
			c.u32(mode);
			c.i32(count);
			c.u32(type);
			c.u32(offset >>> 0);
			c.i32(inst);
			this._schedulePresent();
		}
		bindBufferBase(target, idx, buf) {
			this._cmd.u8(OP.BIND_BUFFER_BASE);
			this._cmd.u32(target);
			this._cmd.u32(idx);
			this._cmd.u32(this._idOf(buf));
		}
		bindBufferRange(target, idx, buf, off, sz) {
			const c = this._cmd;
			c.u8(OP.BIND_BUFFER_RANGE);
			c.u32(target);
			c.u32(idx);
			c.u32(this._idOf(buf));
			c.u32(off >>> 0);
			c.u32(sz >>> 0);
		}
		getUniformBlockIndex(p, name) {
			return Number(
				this._query(QOP.GET_UNIFORM_BLOCK_INDEX, {
					program: this._idOf(p),
					name: String(name),
				}),
			);
		}
		uniformBlockBinding(p, bidx, bind) {
			this._cmd.u8(OP.UNIFORM_BLOCK_BINDING);
			this._cmd.u32(this._idOf(p));
			this._cmd.u32(bidx);
			this._cmd.u32(bind);
		}
		texStorage2D(target, levels, ifmt, w, h) {
			const c = this._cmd;
			c.u8(OP.TEX_STORAGE_2D);
			c.u32(target);
			c.i32(levels);
			c.u32(ifmt);
			c.i32(w);
			c.i32(h);
		}
		createSampler() {
			const id = this._nextId++;
			this._cmd.u8(OP.CREATE_SAMPLER);
			this._cmd.u32(id);
			return new WebGLHandle(id, 'sampler');
		}
		deleteSampler(s) {
			const id = this._idOf(s);
			if (id) {
				this._cmd.u8(OP.DELETE_SAMPLER);
				this._cmd.u32(id);
			}
		}
		bindSampler(unit, s) {
			this._cmd.u8(OP.BIND_SAMPLER);
			this._cmd.u32(unit);
			this._cmd.u32(this._idOf(s));
		}
		samplerParameteri(s, pname, param) {
			this._cmd.u8(OP.SAMPLER_PARAMETERI);
			this._cmd.u32(this._idOf(s));
			this._cmd.u32(pname);
			this._cmd.i32(param);
		}
		samplerParameterf(s, pname, param) {
			this._cmd.u8(OP.SAMPLER_PARAMETERF);
			this._cmd.u32(this._idOf(s));
			this._cmd.u32(pname);
			this._cmd.f32(param);
		}
		drawBuffers(bufs) {
			const arr = Array.isArray(bufs) ? bufs : [];
			const c = this._cmd;
			c.u8(OP.DRAW_BUFFERS);
			c.u32(arr.length);
			for (let i = 0; i < arr.length; i++) c.u32(arr[i] >>> 0);
		}
		blitFramebuffer(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, mask, filter) {
			const c = this._cmd;
			c.u8(OP.BLIT_FRAMEBUFFER);
			c.i32(sx0);
			c.i32(sy0);
			c.i32(sx1);
			c.i32(sy1);
			c.i32(dx0);
			c.i32(dy0);
			c.i32(dx1);
			c.i32(dy1);
			c.u32(mask);
			c.u32(filter);
		}
		readBuffer(src) {
			this._cmd.u8(OP.READ_BUFFER);
			this._cmd.u32(src >>> 0);
		}
		renderbufferStorageMultisample(target, samples, ifmt, w, h) {
			const c = this._cmd;
			c.u8(OP.RENDERBUFFER_STORAGE_MULTISAMPLE);
			c.u32(target);
			c.i32(samples);
			c.u32(ifmt);
			c.i32(w);
			c.i32(h);
		}
		framebufferTextureLayer(target, att, tex, level, layer) {
			const c = this._cmd;
			c.u8(OP.FRAMEBUFFER_TEXTURE_LAYER);
			c.u32(target);
			c.u32(att);
			c.u32(this._idOf(tex));
			c.i32(level);
			c.i32(layer);
		}
		drawRangeElements(mode, start, end, count, type, offset) {
			const c = this._cmd;
			c.u8(OP.DRAW_RANGE_ELEMENTS);
			c.u32(mode);
			c.u32(start >>> 0);
			c.u32(end >>> 0);
			c.i32(count);
			c.u32(type);
			c.u32(offset >>> 0);
			this._schedulePresent();
		}
		clearBufferfv(buffer, drawbuffer, values, srcOffset) {
			if (!values) return;
			const off = srcOffset ? srcOffset >>> 0 : 0;
			const count = buffer === 0x1800 ? 4 : 1;
			const c = this._cmd;
			c.u8(OP.CLEAR_BUFFER_FV);
			c.u32(buffer >>> 0);
			c.i32(drawbuffer);
			c.u8(count);
			for (let i = 0; i < count; i++) c.f32(values[off + i]);
			this._schedulePresent();
		}
		clearBufferiv(buffer, drawbuffer, values, srcOffset) {
			if (!values) return;
			const off = srcOffset ? srcOffset >>> 0 : 0;
			const count = buffer === 0x1800 ? 4 : 1;
			const c = this._cmd;
			c.u8(OP.CLEAR_BUFFER_IV);
			c.u32(buffer >>> 0);
			c.i32(drawbuffer);
			c.u8(count);
			for (let i = 0; i < count; i++) c.i32(values[off + i]);
			this._schedulePresent();
		}
		clearBufferuiv(buffer, drawbuffer, values, srcOffset) {
			if (!values) return;
			const off = srcOffset ? srcOffset >>> 0 : 0;
			const count = buffer === 0x1800 ? 4 : 1;
			const c = this._cmd;
			c.u8(OP.CLEAR_BUFFER_UIV);
			c.u32(buffer >>> 0);
			c.i32(drawbuffer);
			c.u8(count);
			for (let i = 0; i < count; i++) c.u32(values[off + i]);
			this._schedulePresent();
		}
		clearBufferfi(buffer, drawbuffer, depth, stencil) {
			const c = this._cmd;
			c.u8(OP.CLEAR_BUFFER_FI);
			c.u32(buffer >>> 0);
			c.i32(drawbuffer);
			c.f32(depth);
			c.i32(stencil);
			this._schedulePresent();
		}
		uniform1ui(loc, v0) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_1UI);
			this._cmd.i32(l);
			this._cmd.u32(v0);
		}
		uniform2ui(loc, v0, v1) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_2UI);
			this._cmd.i32(l);
			this._cmd.u32(v0);
			this._cmd.u32(v1);
		}
		uniform3ui(loc, v0, v1, v2) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_3UI);
			this._cmd.i32(l);
			this._cmd.u32(v0);
			this._cmd.u32(v1);
			this._cmd.u32(v2);
		}
		uniform4ui(loc, v0, v1, v2, v3) {
			const l = this._locOf(loc);
			if (l < 0) return;
			this._cmd.u8(OP.UNIFORM_4UI);
			this._cmd.i32(l);
			this._cmd.u32(v0);
			this._cmd.u32(v1);
			this._cmd.u32(v2);
			this._cmd.u32(v3);
		}
		_uniformUiv(loc, comp, vals, srcOffset, srcLength) {
			const l = this._locOf(loc);
			if (l < 0 || !vals) return;
			let u32 = vals instanceof Uint32Array ? vals : new Uint32Array(vals);
			const off = srcOffset ? srcOffset >>> 0 : 0;
			const len = srcLength ? srcLength >>> 0 : Math.max(0, u32.length - off);
			if (off > 0 || len < u32.length) {
				u32 = u32.subarray(off, Math.min(u32.length, off + len));
			}
			const count = Math.floor(u32.length / comp);
			if (count <= 0) return;
			const c = this._cmd;
			c.u8(OP.UNIFORM_UIV);
			c.i32(l);
			c.u8(comp);
			c.u32(count);
			c.bytes(new Uint8Array(u32.buffer, u32.byteOffset, count * comp * 4));
		}
		uniform1uiv(l, v, o, n) {
			this._uniformUiv(l, 1, v, o, n);
		}
		uniform2uiv(l, v, o, n) {
			this._uniformUiv(l, 2, v, o, n);
		}
		uniform3uiv(l, v, o, n) {
			this._uniformUiv(l, 3, v, o, n);
		}
		uniform4uiv(l, v, o, n) {
			this._uniformUiv(l, 4, v, o, n);
		}
	}

	Object.assign(HostWebGLRenderingContext.prototype, GL_CONSTANTS);
	Object.assign(HostWebGLRenderingContext, GL_CONSTANTS);
	Object.assign(HostWebGL2RenderingContext.prototype, GL_CONSTANTS);
	Object.assign(HostWebGL2RenderingContext, GL_CONSTANTS);

	/* ---- ImageBitmap + createImageBitmap ---- */
	class HostImageBitmap {
		constructor(width, height, rgba) {
			this._width = width | 0;
			this._height = height | 0;
			this._rgba = rgba || null;
			this._closed = false;
		}
		get width() {
			return this._closed ? 0 : this._width;
		}
		get height() {
			return this._closed ? 0 : this._height;
		}
		close() {
			this._closed = true;
			this._rgba = null;
		}
	}

	function createImageBitmap(source) {
		if (!source)
			return Promise.reject(
				new TypeError('createImageBitmap requires a source'),
			);
		if (source instanceof HostImageBitmap) {
			const copy = source._rgba ? new Uint8Array(source._rgba) : null;
			return Promise.resolve(
				new HostImageBitmap(source.width, source.height, copy),
			);
		}
		if (source instanceof HostOffscreenCanvas) {
			return Promise.resolve(source.transferToImageBitmap());
		}
		if (
			source &&
			typeof source.width === 'number' &&
			typeof source.height === 'number'
		) {
			const data = source.data
				? new Uint8Array(
						source.data.buffer,
						source.data.byteOffset,
						source.data.byteLength,
					)
				: null;
			return Promise.resolve(
				new HostImageBitmap(source.width, source.height, data),
			);
		}
		return Promise.reject(
			new TypeError('createImageBitmap: unsupported source type'),
		);
	}

	/* ---- OffscreenCanvas ---- */
	class HostOffscreenCanvas {
		constructor(width, height) {
			this._width = Math.max(0, Math.trunc(Number(width) || 0));
			this._height = Math.max(0, Math.trunc(Number(height) || 0));
			this._ctx = null;
			this._ctxType = null;
		}
		get width() {
			return this._width;
		}
		set width(v) {
			const nw = Math.max(0, Math.trunc(Number(v) || 0));
			if (nw === this._width) return;
			this._width = nw;
			if (
				this._ctx &&
				this._ctx._ctxId &&
				typeof g.__rw_gl_resize === 'function'
			) {
				g.__rw_gl_resize(
					this._ctx._ctxId,
					Math.max(1, this._width),
					Math.max(1, this._height),
				);
			}
		}
		get height() {
			return this._height;
		}
		set height(v) {
			const nh = Math.max(0, Math.trunc(Number(v) || 0));
			if (nh === this._height) return;
			this._height = nh;
			if (
				this._ctx &&
				this._ctx._ctxId &&
				typeof g.__rw_gl_resize === 'function'
			) {
				g.__rw_gl_resize(
					this._ctx._ctxId,
					Math.max(1, this._width),
					Math.max(1, this._height),
				);
			}
		}
		getContext(contextId, options) {
			const id = String(contextId || '').toLowerCase();
			if (this._ctx) {
				if (
					(id === 'webgl' || id === 'experimental-webgl') &&
					this._ctxType === 'webgl'
				)
					return this._ctx;
				if (id === 'webgl2' && this._ctxType === 'webgl2') return this._ctx;
				return null;
			}
			if (id === 'webgl' || id === 'experimental-webgl') {
				if (!hasHostGlBindings()) return null;
				try {
					this._ctx = new HostWebGLRenderingContext(this, 1, options);
					this._ctxType = 'webgl';
					return this._ctx;
				} catch {
					return null;
				}
			}
			if (id === 'webgl2') {
				if (!hasHostGlBindings()) return null;
				try {
					this._ctx = new HostWebGL2RenderingContext(this, options);
					this._ctxType = 'webgl2';
					return this._ctx;
				} catch {
					return null;
				}
			}
			return null;
		}
		transferToImageBitmap() {
			if (this._ctx && this._ctx._ctxId) {
				this._ctx._flush();
				if (typeof g.__rw_gl_readback === 'function') {
					const raw = g.__rw_gl_readback(this._ctx._ctxId);
					const parsed =
						typeof raw === 'string'
							? raw.length > 0
								? JSON.parse(raw)
								: null
							: raw;
					if (parsed && parsed.data) {
						const bytes = decodeBase64(parsed.data);
						return new HostImageBitmap(
							parsed.width || this._width,
							parsed.height || this._height,
							bytes,
						);
					}
				}
			}
			return new HostImageBitmap(this._width, this._height, null);
		}
		convertToBlob(options) {
			const type = (options && options.type) || 'image/png';
			const bm = this.transferToImageBitmap();
			const bytes = bm._rgba || new Uint8Array(0);
			if (typeof g.Blob === 'function') {
				return Promise.resolve(new g.Blob([bytes], { type }));
			}
			return Promise.resolve({
				size: bytes.byteLength,
				type,
				arrayBuffer: () => Promise.resolve(bytes.buffer),
			});
		}
	}

	g.HostWebGLRenderingContext = HostWebGLRenderingContext;
	g.HostWebGL2RenderingContext = HostWebGL2RenderingContext;
	if (typeof g.WebGLRenderingContext !== 'function')
		g.WebGLRenderingContext = HostWebGLRenderingContext;
	if (typeof g.WebGL2RenderingContext !== 'function')
		g.WebGL2RenderingContext = HostWebGL2RenderingContext;
	if (typeof g.ImageBitmap !== 'function') g.ImageBitmap = HostImageBitmap;
	if (typeof g.createImageBitmap !== 'function')
		g.createImageBitmap = createImageBitmap;
	if (typeof g.OffscreenCanvas !== 'function')
		g.OffscreenCanvas = HostOffscreenCanvas;
})(typeof globalThis !== 'undefined' ? globalThis : self);
