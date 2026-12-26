#include "rw_video_enc.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifdef RW_HAS_VAAPI
#include <va/va.h>
#include <va/va_drm.h>
#include <va/va_enc_h264.h>
#endif

#ifdef RW_HAS_AVCODEC
#include <libavcodec/avcodec.h>
#include <libavutil/frame.h>
#include <libavutil/imgutils.h>
#include <libavutil/opt.h>
#endif

/*
 * Hardware-accelerated H.264 Constrained Baseline encoder for STomp remote
 * rendering frames.
 *
 * Color space: BT.709 limited range (Y in 16..235, Cb/Cr in 16..240).
 * Why BT.709: WebCodecs VideoDecoder and browsers assume BT.709 for HD
 * (>= 720p) H.264 streams, and BT.709 primaries match sRGB so web UI colors
 * decode without hue shifts.
 *
 * VA-API call sequence follows FFmpeg's libavcodec/vaapi_encode.c and
 * libavcodec/vaapi_encode_h264.c:
 *   1. open("/dev/dri/renderD128", O_RDWR) -> vaGetDisplayDRM -> vaInitialize
 *   2. vaQueryConfigEntrypoints(VAProfileH264ConstrainedBaseline) ->
 *      confirm VAEntrypointEncSlice
 *   3. vaGetConfigAttributes -> RTFormat (YUV420), RateControl, PackedHeaders
 *   4. vaCreateConfig -> vaCreateSurfaces (NV12 input + 2 ref surfaces) ->
 *      vaCreateContext -> vaCreateBuffer(VAEncCodedBufferType)
 *   5. Per frame: upload NV12 via vaDeriveImage/vaMapBuffer (or vaPutImage),
 *      vaBeginPicture, vaRenderPicture for Sequence/Misc(RC+HRD+FR)/Packed
 *      SPS+PPS on IDR, Picture + Slice every frame, vaEndPicture,
 *      vaSyncSurface, vaMapBuffer(coded_buf) to copy Annex B access unit.
 */

static inline uint8_t clamp_u8(int v) {
	if (v < 0) return 0;
	if (v > 255) return 255;
	return (uint8_t)v;
}

/* BT.709 limited range fixed-point coefficients (scaled by 256):
 *   Y  = (( 47*R + 157*G +  16*B + 128) >> 8) + 16
 *   Cb = ((-26*R -  87*G + 112*B + 128) >> 8) + 128
 *   Cr = ((112*R - 102*G -  10*B + 128) >> 8) + 128
 */
void rw_rgba_to_nv12_bt709(const uint8_t *rgba,
                           uint32_t rgba_stride,
                           uint32_t width,
                           uint32_t height,
                           uint8_t *y_plane,
                           uint32_t y_stride,
                           uint8_t *uv_plane,
                           uint32_t uv_stride) {
	for (uint32_t y = 0; y < height; y++) {
		const uint8_t *row = rgba + (size_t)y * rgba_stride;
		uint8_t *ydst = y_plane + (size_t)y * y_stride;
		for (uint32_t x = 0; x < width; x++) {
			int r = row[x * 4 + 0];
			int g = row[x * 4 + 1];
			int b = row[x * 4 + 2];
			int luma = ((47 * r + 157 * g + 16 * b + 128) >> 8) + 16;
			ydst[x] = clamp_u8(luma);
		}
	}

	uint32_t half_h = height / 2;
	uint32_t half_w = width / 2;
	for (uint32_t y = 0; y < half_h; y++) {
		const uint8_t *row0 = rgba + (size_t)(y * 2) * rgba_stride;
		const uint8_t *row1 = rgba + (size_t)(y * 2 + 1) * rgba_stride;
		uint8_t *uvdst = uv_plane + (size_t)y * uv_stride;
		for (uint32_t x = 0; x < half_w; x++) {
			uint32_t i0 = (x * 2) * 4;
			uint32_t i1 = (x * 2 + 1) * 4;
			int r = (row0[i0 + 0] + row0[i1 + 0] + row1[i0 + 0] + row1[i1 + 0] + 2) >> 2;
			int g = (row0[i0 + 1] + row0[i1 + 1] + row1[i0 + 1] + row1[i1 + 1] + 2) >> 2;
			int b = (row0[i0 + 2] + row0[i1 + 2] + row1[i0 + 2] + row1[i1 + 2] + 2) >> 2;
			int cb = ((-26 * r - 87 * g + 112 * b + 128) >> 8) + 128;
			int cr = ((112 * r - 102 * g - 10 * b + 128) >> 8) + 128;
			uvdst[x * 2 + 0] = clamp_u8(cb);
			uvdst[x * 2 + 1] = clamp_u8(cr);
		}
	}
}

static uint8_t select_h264_level_idc(uint32_t width, uint32_t height, uint32_t fps) {
	uint32_t mb_w = (width + 15) / 16;
	uint32_t mb_h = (height + 15) / 16;
	uint32_t mbs = mb_w * mb_h;
	uint64_t mbps = (uint64_t)mbs * (fps ? fps : 30);
	/* Level 3.1 (0x1F): 3600 MBs, 108000 MB/s (720p30)
	 * Level 3.2 (0x20): 5120 MBs, 216000 MB/s (720p60)
	 * Level 4.2 (0x2A): 8704 MBs, 522240 MB/s (1080p60) */
	if (mbs <= 5120 && mbps <= 216000) return 32; /* 0x20: avc1.42E020 */
	if (mbs <= 8704 && mbps <= 522240) return 42; /* 0x2A: avc1.42E02A */
	return 51;                                    /* 0x33: avc1.42E033 */
}

#ifdef RW_HAS_VAAPI

/* Minimal H.264 Annex B bitstream writer for packed SPS and PPS NAL units. */
typedef struct h264_bs {
	uint8_t buf[256];
	size_t bit_pos;
} h264_bs;

static void bs_put_bit(h264_bs *bs, uint32_t bit) {
	size_t byte_idx = bs->bit_pos >> 3;
	size_t bit_idx = 7 - (bs->bit_pos & 7);
	if (byte_idx >= sizeof(bs->buf)) return;
	if (bit) bs->buf[byte_idx] |= (uint8_t)(1u << bit_idx);
	else bs->buf[byte_idx] &= (uint8_t)~(1u << bit_idx);
	bs->bit_pos++;
}

static void bs_put_bits(h264_bs *bs, uint32_t val, int n) {
	for (int i = n - 1; i >= 0; i--) {
		bs_put_bit(bs, (val >> i) & 1u);
	}
}

static void bs_put_ue(h264_bs *bs, uint32_t val) {
	uint32_t v = val + 1;
	int bits = 0;
	for (uint32_t tmp = v; tmp > 0; tmp >>= 1) bits++;
	int leading_zeros = bits - 1;
	for (int i = 0; i < leading_zeros; i++) bs_put_bit(bs, 0);
	bs_put_bits(bs, v, bits);
}

static void bs_put_se(h264_bs *bs, int32_t val) {
	uint32_t mapped = (val <= 0) ? (uint32_t)(-2 * val) : (uint32_t)(2 * val - 1);
	bs_put_ue(bs, mapped);
}

static void bs_rbsp_trailing(h264_bs *bs) {
	bs_put_bit(bs, 1);
	while (bs->bit_pos & 7) bs_put_bit(bs, 0);
}

/* Wrap RBSP payload with Annex B start code (00 00 00 01), NAL header,
 * and H.264 emulation prevention bytes (0x03 after 00 00 before 00..03). */
static size_t bs_emit_annexb_nal(const h264_bs *rbsp, uint8_t nal_hdr, uint8_t *out, size_t cap) {
	size_t rbsp_bytes = (rbsp->bit_pos + 7) >> 3;
	if (cap < 5 + rbsp_bytes * 2) return 0;
	size_t pos = 0;
	out[pos++] = 0x00;
	out[pos++] = 0x00;
	out[pos++] = 0x00;
	out[pos++] = 0x01;
	out[pos++] = nal_hdr;
	int zeros = 0;
	for (size_t i = 0; i < rbsp_bytes; i++) {
		uint8_t b = rbsp->buf[i];
		if (zeros == 2 && b <= 0x03) {
			out[pos++] = 0x03;
			zeros = 0;
		}
		out[pos++] = b;
		zeros = (b == 0x00) ? (zeros + 1) : 0;
	}
	return pos;
}

static size_t build_h264_sps_nal(uint32_t width,
                                 uint32_t height,
                                 uint32_t fps,
                                 uint8_t level_idc,
                                 uint8_t *out,
                                 size_t cap) {
	uint32_t mb_w = (width + 15) / 16;
	uint32_t mb_h = (height + 15) / 16;
	uint32_t crop_r = (mb_w * 16 - width) / 2;
	uint32_t crop_b = (mb_h * 16 - height) / 2;
	int cropping = (crop_r > 0 || crop_b > 0) ? 1 : 0;

	h264_bs bs;
	memset(&bs, 0, sizeof(bs));
	bs_put_bits(&bs, 66, 8);        /* profile_idc = Baseline (66) */
	bs_put_bits(&bs, 0xE0, 8);      /* constraint_set0..2 = 1 (Constrained Baseline) */
	bs_put_bits(&bs, level_idc, 8); /* level_idc */
	bs_put_ue(&bs, 0);              /* seq_parameter_set_id */
	bs_put_ue(&bs, 0);              /* log2_max_frame_num_minus4 (max_frame_num = 16) */
	bs_put_ue(&bs, 2);              /* pic_order_cnt_type = 2 (no reordering) */
	bs_put_ue(&bs, 1);              /* max_num_ref_frames = 1 */
	bs_put_bit(&bs, 0);             /* gaps_in_frame_num_value_allowed_flag */
	bs_put_ue(&bs, mb_w - 1);       /* pic_width_in_mbs_minus1 */
	bs_put_ue(&bs, mb_h - 1);       /* pic_height_in_map_units_minus1 */
	bs_put_bit(&bs, 1);             /* frame_mbs_only_flag */
	bs_put_bit(&bs, 1);             /* direct_8x8_inference_flag */
	bs_put_bit(&bs, (uint32_t)cropping);
	if (cropping) {
		bs_put_ue(&bs, 0);
		bs_put_ue(&bs, crop_r);
		bs_put_ue(&bs, 0);
		bs_put_ue(&bs, crop_b);
	}
	/* VUI parameters: BT.709 limited range + low-delay bitstream restriction. */
	bs_put_bit(&bs, 1); /* vui_parameters_present_flag */
	bs_put_bit(&bs, 0); /* aspect_ratio_info_present_flag */
	bs_put_bit(&bs, 0); /* overscan_info_present_flag */
	bs_put_bit(&bs, 1); /* video_signal_type_present_flag */
	bs_put_bits(&bs, 5, 3); /* video_format = unspecified */
	bs_put_bit(&bs, 0); /* video_full_range_flag = 0 (limited) */
	bs_put_bit(&bs, 1); /* colour_description_present_flag */
	bs_put_bits(&bs, 1, 8); /* colour_primaries = BT.709 */
	bs_put_bits(&bs, 1, 8); /* transfer_characteristics = BT.709 */
	bs_put_bits(&bs, 1, 8); /* matrix_coefficients = BT.709 */
	bs_put_bit(&bs, 0); /* chroma_loc_info_present_flag */
	bs_put_bit(&bs, 1); /* timing_info_present_flag */
	bs_put_bits(&bs, 1, 32);
	bs_put_bits(&bs, (fps ? fps : 30) * 2, 32);
	bs_put_bit(&bs, 1); /* fixed_frame_rate_flag */
	bs_put_bit(&bs, 0); /* nal_hrd_parameters_present_flag */
	bs_put_bit(&bs, 0); /* vcl_hrd_parameters_present_flag */
	bs_put_bit(&bs, 0); /* pic_struct_present_flag */
	bs_put_bit(&bs, 1); /* bitstream_restriction_flag */
	bs_put_bit(&bs, 1); /* motion_vectors_over_pic_boundaries_flag */
	bs_put_ue(&bs, 0);  /* max_bytes_per_pic_denom */
	bs_put_ue(&bs, 0);  /* max_bits_per_mb_denom */
	bs_put_ue(&bs, 15); /* log2_max_mv_length_horizontal */
	bs_put_ue(&bs, 15); /* log2_max_mv_length_vertical */
	bs_put_ue(&bs, 0);  /* max_num_reorder_frames = 0 */
	bs_put_ue(&bs, 1);  /* max_dec_frame_buffering = 1 */
	bs_rbsp_trailing(&bs);
	return bs_emit_annexb_nal(&bs, 0x67, out, cap);
}

static size_t build_h264_pps_nal(int init_qp, uint8_t *out, size_t cap) {
	h264_bs bs;
	memset(&bs, 0, sizeof(bs));
	bs_put_ue(&bs, 0);            /* pic_parameter_set_id */
	bs_put_ue(&bs, 0);            /* seq_parameter_set_id */
	bs_put_bit(&bs, 0);           /* entropy_coding_mode_flag = 0 (CAVLC) */
	bs_put_bit(&bs, 0);           /* bottom_field_pic_order_in_frame_present_flag */
	bs_put_ue(&bs, 0);            /* num_slice_groups_minus1 */
	bs_put_ue(&bs, 0);            /* num_ref_idx_l0_default_active_minus1 */
	bs_put_ue(&bs, 0);            /* num_ref_idx_l1_default_active_minus1 */
	bs_put_bit(&bs, 0);           /* weighted_pred_flag */
	bs_put_bits(&bs, 0, 2);       /* weighted_bipred_idc */
	bs_put_se(&bs, init_qp - 26); /* pic_init_qp_minus26 */
	bs_put_se(&bs, 0);            /* pic_init_qs_minus26 */
	bs_put_se(&bs, 0);            /* chroma_qp_index_offset */
	bs_put_bit(&bs, 1);           /* deblocking_filter_control_present_flag */
	bs_put_bit(&bs, 0);           /* constrained_intra_pred_flag */
	bs_put_bit(&bs, 0);           /* redundant_pic_cnt_present_flag */
	bs_rbsp_trailing(&bs);
	return bs_emit_annexb_nal(&bs, 0x68, out, cap);
}

/* Build packed H.264 slice header (Annex B start code + NAL header +
 * slice_header() without trailing bits, matching VAEncPackedHeaderSlice).
 * Returns bit length; writes byte-aligned buffer to out. */
static size_t build_h264_slice_hdr(bool is_idr,
                                   uint32_t frame_num_mod,
                                   uint16_t idr_pic_id,
                                   uint8_t *out,
                                   size_t cap) {
	h264_bs bs;
	memset(&bs, 0, sizeof(bs));
	/* Annex B 4-byte start code + NAL header (0x65 IDR, 0x41 P-ref). */
	bs_put_bits(&bs, 0x00000001u, 32);
	bs_put_bits(&bs, is_idr ? 0x65u : 0x41u, 8);
	bs_put_ue(&bs, 0);                     /* first_mb_in_slice = 0 */
	bs_put_ue(&bs, is_idr ? 7u : 5u);      /* slice_type: 7=all-I, 5=all-P */
	bs_put_ue(&bs, 0);                     /* pic_parameter_set_id = 0 */
	bs_put_bits(&bs, frame_num_mod & 0xfu, 4); /* frame_num (log2_max=4) */
	if (is_idr) {
		bs_put_ue(&bs, idr_pic_id);        /* idr_pic_id */
		bs_put_bit(&bs, 0);                /* no_output_of_prior_pics_flag */
		bs_put_bit(&bs, 0);                /* long_term_reference_flag */
	} else {
		bs_put_bit(&bs, 0);                /* num_ref_idx_active_override_flag */
		bs_put_bit(&bs, 0);                /* ref_pic_list_modification_flag_l0 */
		bs_put_bit(&bs, 0);                /* adaptive_ref_pic_marking_mode_flag */
	}
	bs_put_se(&bs, 0);                     /* slice_qp_delta = 0 */
	bs_put_ue(&bs, 0);                     /* disable_deblocking_filter_idc = 0 */
	bs_put_se(&bs, 0);                     /* slice_alpha_c0_offset_div2 = 0 */
	bs_put_se(&bs, 0);                     /* slice_beta_offset_div2 = 0 */
	size_t nbytes = (bs.bit_pos + 7) >> 3;
	if (nbytes > cap) return 0;
	memcpy(out, bs.buf, nbytes);
	return bs.bit_pos;
}

#endif /* RW_HAS_VAAPI */

struct rw_video_enc {
	rw_video_backend backend;
	uint32_t width;
	uint32_t height;
	uint32_t aligned_w;
	uint32_t aligned_h;
	uint32_t fps;
	uint32_t target_bitrate;
	uint8_t level_idc;
	char codec_str[24];
	uint64_t frame_num;
	uint16_t idr_pic_id;
	bool need_idr;

#ifdef RW_HAS_VAAPI
	int drm_fd;
	VADisplay va_dpy;
	VAConfigID va_cfg;
	VAContextID va_ctx;
	VASurfaceID input_surface;
	VASurfaceID ref_surfaces[2];
	int ref_idx;
	VABufferID coded_buf;
	uint32_t rc_mode;
	uint32_t packed_headers;
	int init_qp;
#endif

#ifdef RW_HAS_AVCODEC
	AVCodecContext *av_ctx;
	AVFrame *av_frame;
	AVPacket *av_pkt;
#endif
};

#ifdef RW_HAS_VAAPI

static int vaapi_init(rw_video_enc *enc, const char *dri_device) {
	const char *dev = (dri_device && *dri_device) ? dri_device : "/dev/dri/renderD128";
	enc->drm_fd = open(dev, O_RDWR);
	if (enc->drm_fd < 0) return -1;

	enc->va_dpy = vaGetDisplayDRM(enc->drm_fd);
	if (!enc->va_dpy) goto fail;

	int major = 0, minor = 0;
	if (vaInitialize(enc->va_dpy, &major, &minor) != VA_STATUS_SUCCESS) goto fail;

	int max_ep = vaMaxNumEntrypoints(enc->va_dpy);
	if (max_ep <= 0) goto fail;
	VAEntrypoint *eps = (VAEntrypoint *)calloc((size_t)max_ep, sizeof(VAEntrypoint));
	if (!eps) goto fail;
	int num_ep = 0;
	VAStatus st = vaQueryConfigEntrypoints(enc->va_dpy,
	                                       VAProfileH264ConstrainedBaseline,
	                                       eps,
	                                       &num_ep);
	int has_enc = 0;
	if (st == VA_STATUS_SUCCESS) {
		for (int i = 0; i < num_ep; i++) {
			if (eps[i] == VAEntrypointEncSlice) {
				has_enc = 1;
				break;
			}
		}
	}
	free(eps);
	if (!has_enc) goto fail;

	VAConfigAttrib query[3];
	memset(query, 0, sizeof(query));
	query[0].type = VAConfigAttribRTFormat;
	query[1].type = VAConfigAttribRateControl;
	query[2].type = VAConfigAttribEncPackedHeaders;
	if (vaGetConfigAttributes(enc->va_dpy,
	                          VAProfileH264ConstrainedBaseline,
	                          VAEntrypointEncSlice,
	                          query,
	                          3) != VA_STATUS_SUCCESS) {
		goto fail;
	}
	if (!(query[0].value & VA_RT_FORMAT_YUV420)) goto fail;

	uint32_t rc_avail = query[1].value;
	if (rc_avail != VA_ATTRIB_NOT_SUPPORTED && (rc_avail & VA_RC_CBR)) {
		enc->rc_mode = VA_RC_CBR;
	} else if (rc_avail != VA_ATTRIB_NOT_SUPPORTED && (rc_avail & VA_RC_VBR)) {
		enc->rc_mode = VA_RC_VBR;
	} else {
		enc->rc_mode = VA_RC_CQP;
	}

	enc->packed_headers = 0;
	if (query[2].value != VA_ATTRIB_NOT_SUPPORTED) {
		if (query[2].value & VA_ENC_PACKED_HEADER_SEQUENCE) {
			enc->packed_headers |= VA_ENC_PACKED_HEADER_SEQUENCE;
		}
		if (query[2].value & VA_ENC_PACKED_HEADER_PICTURE) {
			enc->packed_headers |= VA_ENC_PACKED_HEADER_PICTURE;
		}
		if (query[2].value & VA_ENC_PACKED_HEADER_SLICE) {
			enc->packed_headers |= VA_ENC_PACKED_HEADER_SLICE;
		}
	}

	VAConfigAttrib attribs[3];
	int n_attribs = 0;
	attribs[n_attribs].type = VAConfigAttribRTFormat;
	attribs[n_attribs].value = VA_RT_FORMAT_YUV420;
	n_attribs++;
	attribs[n_attribs].type = VAConfigAttribRateControl;
	attribs[n_attribs].value = enc->rc_mode;
	n_attribs++;
	attribs[n_attribs].type = VAConfigAttribEncPackedHeaders;
	attribs[n_attribs].value = enc->packed_headers;
	n_attribs++;

	if (vaCreateConfig(enc->va_dpy,
	                   VAProfileH264ConstrainedBaseline,
	                   VAEntrypointEncSlice,
	                   attribs,
	                   n_attribs,
	                   &enc->va_cfg) != VA_STATUS_SUCCESS) {
		goto fail;
	}

	VASurfaceAttrib surf_attr;
	memset(&surf_attr, 0, sizeof(surf_attr));
	surf_attr.type = VASurfaceAttribPixelFormat;
	surf_attr.flags = VA_SURFACE_ATTRIB_SETTABLE;
	surf_attr.value.type = VAGenericValueTypeInteger;
	surf_attr.value.value.i = VA_FOURCC_NV12;

	VASurfaceID all_surfs[3] = {VA_INVALID_SURFACE, VA_INVALID_SURFACE, VA_INVALID_SURFACE};
	if (vaCreateSurfaces(enc->va_dpy,
	                     VA_RT_FORMAT_YUV420,
	                     enc->aligned_w,
	                     enc->aligned_h,
	                     all_surfs,
	                     3,
	                     &surf_attr,
	                     1) != VA_STATUS_SUCCESS) {
		goto fail;
	}
	enc->input_surface = all_surfs[0];
	enc->ref_surfaces[0] = all_surfs[1];
	enc->ref_surfaces[1] = all_surfs[2];

	if (vaCreateContext(enc->va_dpy,
	                    enc->va_cfg,
	                    (int)enc->aligned_w,
	                    (int)enc->aligned_h,
	                    VA_PROGRESSIVE,
	                    all_surfs,
	                    3,
	                    &enc->va_ctx) != VA_STATUS_SUCCESS) {
		goto fail;
	}

	unsigned int coded_size = (unsigned int)((size_t)enc->aligned_w * enc->aligned_h * 3 / 2);
	if (coded_size < 1024 * 1024) coded_size = 1024 * 1024;
	if (vaCreateBuffer(enc->va_dpy,
	                   enc->va_ctx,
	                   VAEncCodedBufferType,
	                   coded_size,
	                   1,
	                   NULL,
	                   &enc->coded_buf) != VA_STATUS_SUCCESS) {
		goto fail;
	}

	enc->init_qp = 26;
	enc->backend = RW_VIDEO_BACKEND_VAAPI;
	return 0;

fail:
	if (enc->va_dpy) {
		if (enc->coded_buf != VA_INVALID_ID) vaDestroyBuffer(enc->va_dpy, enc->coded_buf);
		if (enc->va_ctx != VA_INVALID_ID) vaDestroyContext(enc->va_dpy, enc->va_ctx);
		VASurfaceID surfs[3] = {enc->input_surface, enc->ref_surfaces[0], enc->ref_surfaces[1]};
		for (int i = 0; i < 3; i++) {
			if (surfs[i] != VA_INVALID_SURFACE) vaDestroySurfaces(enc->va_dpy, &surfs[i], 1);
		}
		if (enc->va_cfg != VA_INVALID_ID) vaDestroyConfig(enc->va_dpy, enc->va_cfg);
		vaTerminate(enc->va_dpy);
		enc->va_dpy = NULL;
	}
	if (enc->drm_fd >= 0) {
		close(enc->drm_fd);
		enc->drm_fd = -1;
	}
	enc->va_cfg = VA_INVALID_ID;
	enc->va_ctx = VA_INVALID_ID;
	enc->coded_buf = VA_INVALID_ID;
	enc->input_surface = VA_INVALID_SURFACE;
	enc->ref_surfaces[0] = VA_INVALID_SURFACE;
	enc->ref_surfaces[1] = VA_INVALID_SURFACE;
	return -1;
}

static int vaapi_upload_rgba(rw_video_enc *enc, const uint8_t *rgba, uint32_t stride) {
	VAImage img;
	memset(&img, 0, sizeof(img));
	int derived = 0;
	if (vaDeriveImage(enc->va_dpy, enc->input_surface, &img) == VA_STATUS_SUCCESS &&
	    img.format.fourcc == VA_FOURCC_NV12) {
		derived = 1;
	} else {
		if (img.image_id != 0) vaDestroyImage(enc->va_dpy, img.image_id);
		memset(&img, 0, sizeof(img));
		VAImageFormat fmt;
		memset(&fmt, 0, sizeof(fmt));
		fmt.fourcc = VA_FOURCC_NV12;
		fmt.byte_order = VA_LSB_FIRST;
		fmt.bits_per_pixel = 12;
		if (vaCreateImage(enc->va_dpy, &fmt, (int)enc->aligned_w, (int)enc->aligned_h, &img) != VA_STATUS_SUCCESS) {
			return -1;
		}
	}

	void *mapped = NULL;
	if (vaMapBuffer(enc->va_dpy, img.buf, &mapped) != VA_STATUS_SUCCESS || !mapped) {
		vaDestroyImage(enc->va_dpy, img.image_id);
		return -1;
	}

	uint8_t *base = (uint8_t *)mapped;
	uint8_t *y_dst = base + img.offsets[0];
	uint8_t *uv_dst = base + img.offsets[1];
	rw_rgba_to_nv12_bt709(rgba,
	                      stride,
	                      enc->width,
	                      enc->height,
	                      y_dst,
	                      img.pitches[0],
	                      uv_dst,
	                      img.pitches[1]);

	/* Pad bottom/right macroblock alignment rows if height or width is not % 16. */
	if (enc->aligned_h > enc->height) {
		uint32_t last_y = enc->height - 1;
		for (uint32_t y = enc->height; y < enc->aligned_h; y++) {
			memcpy(y_dst + (size_t)y * img.pitches[0],
			       y_dst + (size_t)last_y * img.pitches[0],
			       enc->width);
		}
		uint32_t uv_h = enc->height / 2;
		uint32_t uv_aligned_h = enc->aligned_h / 2;
		for (uint32_t y = uv_h; y < uv_aligned_h; y++) {
			memcpy(uv_dst + (size_t)y * img.pitches[1],
			       uv_dst + (size_t)(uv_h - 1) * img.pitches[1],
			       enc->width);
		}
	}

	vaUnmapBuffer(enc->va_dpy, img.buf);
	int rc = 0;
	if (!derived) {
		if (vaPutImage(enc->va_dpy,
		               enc->input_surface,
		               img.image_id,
		               0,
		               0,
		               enc->aligned_w,
		               enc->aligned_h,
		               0,
		               0,
		               enc->aligned_w,
		               enc->aligned_h) != VA_STATUS_SUCCESS) {
			rc = -1;
		}
	}
	vaDestroyImage(enc->va_dpy, img.image_id);
	return rc;
}

static int vaapi_render_packed(rw_video_enc *enc,
                               VAEncPackedHeaderType type,
                               const uint8_t *nal,
                               size_t bit_len,
                               uint8_t has_emulation_bytes,
                               VABufferID *buf_list,
                               int *buf_count) {
	size_t byte_len = (bit_len + 7) >> 3;
	VAEncPackedHeaderParameterBuffer ph;
	memset(&ph, 0, sizeof(ph));
	ph.type = (unsigned int)type;
	ph.bit_length = (unsigned int)bit_len;
	ph.has_emulation_bytes = has_emulation_bytes;

	VABufferID ph_buf = VA_INVALID_ID;
	VABufferID pd_buf = VA_INVALID_ID;
	if (vaCreateBuffer(enc->va_dpy,
	                   enc->va_ctx,
	                   VAEncPackedHeaderParameterBufferType,
	                   sizeof(ph),
	                   1,
	                   &ph,
	                   &ph_buf) != VA_STATUS_SUCCESS) {
		return -1;
	}
	if (vaCreateBuffer(enc->va_dpy,
	                   enc->va_ctx,
	                   VAEncPackedHeaderDataBufferType,
	                   (unsigned int)byte_len,
	                   1,
	                   (void *)nal,
	                   &pd_buf) != VA_STATUS_SUCCESS) {
		vaDestroyBuffer(enc->va_dpy, ph_buf);
		return -1;
	}
	VABufferID pair[2] = {ph_buf, pd_buf};
	VAStatus st = vaRenderPicture(enc->va_dpy, enc->va_ctx, pair, 2);
	buf_list[(*buf_count)++] = ph_buf;
	buf_list[(*buf_count)++] = pd_buf;
	return (st == VA_STATUS_SUCCESS) ? 0 : -1;
}

static int vaapi_encode_rgba(rw_video_enc *enc,
                             const uint8_t *rgba,
                             uint32_t stride,
                             bool force_idr,
                             uint8_t **out_data,
                             size_t *out_len,
                             bool *out_is_keyframe) {
	if (vaapi_upload_rgba(enc, rgba, stride) != 0) return -1;

	bool is_idr = force_idr || enc->need_idr || enc->frame_num == 0;
	if (is_idr) {
		enc->frame_num = 0;
		enc->need_idr = false;
	}

	uint32_t mb_w = enc->aligned_w / 16;
	uint32_t mb_h = enc->aligned_h / 16;
	uint32_t cur_ref_slot = (uint32_t)(enc->ref_idx & 1);
	uint32_t prev_ref_slot = (uint32_t)((enc->ref_idx ^ 1) & 1);
	VASurfaceID cur_recon = enc->ref_surfaces[cur_ref_slot];
	VASurfaceID prev_recon = enc->ref_surfaces[prev_ref_slot];

	if (vaBeginPicture(enc->va_dpy, enc->va_ctx, enc->input_surface) != VA_STATUS_SUCCESS) {
		return -1;
	}

	VABufferID bufs[16];
	int nbufs = 0;
	int rc = -1;

	if (is_idr) {
		VAEncSequenceParameterBufferH264 seq;
		memset(&seq, 0, sizeof(seq));
		seq.seq_parameter_set_id = 0;
		seq.level_idc = enc->level_idc;
		seq.intra_period = 0x7fffffff;     /* infinite GOP; IDR only on demand */
		seq.intra_idr_period = 0x7fffffff;
		seq.ip_period = 1;                 /* no B-frames (max_b_frames = 0) */
		seq.bits_per_second = enc->target_bitrate;
		seq.max_num_ref_frames = 1;
		seq.picture_width_in_mbs = (unsigned short)mb_w;
		seq.picture_height_in_mbs = (unsigned short)mb_h;
		seq.seq_fields.bits.chroma_format_idc = 1; /* 4:2:0 */
		seq.seq_fields.bits.frame_mbs_only_flag = 1;
		seq.seq_fields.bits.direct_8x8_inference_flag = 1;
		seq.seq_fields.bits.log2_max_frame_num_minus4 = 0;
		seq.seq_fields.bits.pic_order_cnt_type = 2; /* low-delay, no reorder */
		if (enc->aligned_w != enc->width || enc->aligned_h != enc->height) {
			seq.frame_cropping_flag = 1;
			seq.frame_crop_right_offset = (enc->aligned_w - enc->width) / 2;
			seq.frame_crop_bottom_offset = (enc->aligned_h - enc->height) / 2;
		}
		seq.vui_parameters_present_flag = 1;
		seq.vui_fields.bits.timing_info_present_flag = 1;
		seq.vui_fields.bits.fixed_frame_rate_flag = 1;
		seq.vui_fields.bits.bitstream_restriction_flag = 1;
		seq.num_units_in_tick = 1;
		seq.time_scale = enc->fps * 2;

		VABufferID seq_buf = VA_INVALID_ID;
		if (vaCreateBuffer(enc->va_dpy,
		                   enc->va_ctx,
		                   VAEncSequenceParameterBufferType,
		                   sizeof(seq),
		                   1,
		                   &seq,
		                   &seq_buf) != VA_STATUS_SUCCESS) {
			goto end_pic;
		}
		bufs[nbufs++] = seq_buf;
		if (vaRenderPicture(enc->va_dpy, enc->va_ctx, &seq_buf, 1) != VA_STATUS_SUCCESS) {
			goto end_pic;
		}

		/* Rate control misc parameter */
		struct {
			VAEncMiscParameterBuffer hdr;
			VAEncMiscParameterRateControl rc;
		} rc_param;
		memset(&rc_param, 0, sizeof(rc_param));
		rc_param.hdr.type = VAEncMiscParameterTypeRateControl;
		rc_param.rc.bits_per_second = enc->target_bitrate;
		rc_param.rc.target_percentage = 95;
		rc_param.rc.window_size = 500;
		rc_param.rc.initial_qp = (unsigned int)enc->init_qp;
		rc_param.rc.min_qp = 18;
		rc_param.rc.max_qp = 44;

		VABufferID rc_buf = VA_INVALID_ID;
		if (vaCreateBuffer(enc->va_dpy,
		                   enc->va_ctx,
		                   VAEncMiscParameterBufferType,
		                   sizeof(rc_param),
		                   1,
		                   &rc_param,
		                   &rc_buf) == VA_STATUS_SUCCESS) {
			bufs[nbufs++] = rc_buf;
			(void)vaRenderPicture(enc->va_dpy, enc->va_ctx, &rc_buf, 1);
		}

		/* Single-frame VBV HRD parameter (VBVControlBufferSize >= 1 frame) */
		uint32_t one_frame_bits = enc->target_bitrate / (enc->fps ? enc->fps : 30);
		if (one_frame_bits < 65536) one_frame_bits = 65536;
		struct {
			VAEncMiscParameterBuffer hdr;
			VAEncMiscParameterHRD hrd;
		} hrd_param;
		memset(&hrd_param, 0, sizeof(hrd_param));
		hrd_param.hdr.type = VAEncMiscParameterTypeHRD;
		hrd_param.hrd.buffer_size = one_frame_bits;
		hrd_param.hrd.initial_buffer_fullness = one_frame_bits;

		VABufferID hrd_buf = VA_INVALID_ID;
		if (vaCreateBuffer(enc->va_dpy,
		                   enc->va_ctx,
		                   VAEncMiscParameterBufferType,
		                   sizeof(hrd_param),
		                   1,
		                   &hrd_param,
		                   &hrd_buf) == VA_STATUS_SUCCESS) {
			bufs[nbufs++] = hrd_buf;
			(void)vaRenderPicture(enc->va_dpy, enc->va_ctx, &hrd_buf, 1);
		}

		/* Frame rate misc parameter */
		struct {
			VAEncMiscParameterBuffer hdr;
			VAEncMiscParameterFrameRate fr;
		} fr_param;
		memset(&fr_param, 0, sizeof(fr_param));
		fr_param.hdr.type = VAEncMiscParameterTypeFrameRate;
		fr_param.fr.framerate = enc->fps;

		VABufferID fr_buf = VA_INVALID_ID;
		if (vaCreateBuffer(enc->va_dpy,
		                   enc->va_ctx,
		                   VAEncMiscParameterBufferType,
		                   sizeof(fr_param),
		                   1,
		                   &fr_param,
		                   &fr_buf) == VA_STATUS_SUCCESS) {
			bufs[nbufs++] = fr_buf;
			(void)vaRenderPicture(enc->va_dpy, enc->va_ctx, &fr_buf, 1);
		}
	}

	uint32_t fnum_mod = (uint32_t)(enc->frame_num & 0x0f);
	int32_t poc = (int32_t)((enc->frame_num * 2) & 0x7fffffff);

	VAEncPictureParameterBufferH264 pic;
	memset(&pic, 0, sizeof(pic));
	pic.CurrPic.picture_id = cur_recon;
	pic.CurrPic.frame_idx = (unsigned int)fnum_mod;
	pic.CurrPic.flags = 0;
	pic.CurrPic.TopFieldOrderCnt = poc;
	pic.CurrPic.BottomFieldOrderCnt = poc;
	for (int i = 0; i < 16; i++) {
		pic.ReferenceFrames[i].picture_id = VA_INVALID_SURFACE;
		pic.ReferenceFrames[i].flags = VA_PICTURE_H264_INVALID;
	}
	if (!is_idr) {
		uint32_t prev_fnum = (uint32_t)((enc->frame_num - 1) & 0x0f);
		int32_t prev_poc = (int32_t)(((enc->frame_num - 1) * 2) & 0x7fffffff);
		pic.ReferenceFrames[0].picture_id = prev_recon;
		pic.ReferenceFrames[0].frame_idx = prev_fnum;
		pic.ReferenceFrames[0].flags = VA_PICTURE_H264_SHORT_TERM_REFERENCE;
		pic.ReferenceFrames[0].TopFieldOrderCnt = prev_poc;
		pic.ReferenceFrames[0].BottomFieldOrderCnt = prev_poc;
	}
	pic.coded_buf = enc->coded_buf;
	pic.pic_parameter_set_id = 0;
	pic.seq_parameter_set_id = 0;
	pic.last_picture = 0;
	pic.frame_num = (unsigned short)fnum_mod;
	pic.pic_init_qp = (unsigned char)enc->init_qp;
	pic.num_ref_idx_l0_active_minus1 = 0;
	pic.num_ref_idx_l1_active_minus1 = 0;
	pic.pic_fields.bits.idr_pic_flag = is_idr ? 1 : 0;
	pic.pic_fields.bits.reference_pic_flag = 1;
	pic.pic_fields.bits.entropy_coding_mode_flag = 0; /* CAVLC */
	pic.pic_fields.bits.deblocking_filter_control_present_flag = 1;

	VABufferID pic_buf = VA_INVALID_ID;
	if (vaCreateBuffer(enc->va_dpy,
	                   enc->va_ctx,
	                   VAEncPictureParameterBufferType,
	                   sizeof(pic),
	                   1,
	                   &pic,
	                   &pic_buf) != VA_STATUS_SUCCESS) {
		goto end_pic;
	}
	bufs[nbufs++] = pic_buf;
	if (vaRenderPicture(enc->va_dpy, enc->va_ctx, &pic_buf, 1) != VA_STATUS_SUCCESS) {
		goto end_pic;
	}

	/* Inline SPS and PPS Annex B NAL units on every IDR (rendered after
	 * PictureParameterBuffer so Mesa radeonsi retains them in raw_headers). */
	if (is_idr && (enc->packed_headers & VA_ENC_PACKED_HEADER_SEQUENCE)) {
		uint8_t sps_nal[256];
		size_t sps_len = build_h264_sps_nal(enc->width,
		                                    enc->height,
		                                    enc->fps,
		                                    enc->level_idc,
		                                    sps_nal,
		                                    sizeof(sps_nal));
		if (sps_len > 0) {
			if (vaapi_render_packed(enc, VAEncPackedHeaderSequence, sps_nal, sps_len * 8, 1, bufs, &nbufs) != 0) {
				goto end_pic;
			}
		}
	}
	if (is_idr && (enc->packed_headers & VA_ENC_PACKED_HEADER_PICTURE)) {
		uint8_t pps_nal[128];
		size_t pps_len = build_h264_pps_nal(enc->init_qp, pps_nal, sizeof(pps_nal));
		if (pps_len > 0) {
			if (vaapi_render_packed(enc, VAEncPackedHeaderPicture, pps_nal, pps_len * 8, 1, bufs, &nbufs) != 0) {
				goto end_pic;
			}
		}
	}

	uint16_t cur_idr_id = is_idr ? (enc->idr_pic_id++) : 0;

	VAEncSliceParameterBufferH264 slice;
	memset(&slice, 0, sizeof(slice));
	slice.macroblock_address = 0;
	slice.num_macroblocks = mb_w * mb_h;
	slice.macroblock_info = VA_INVALID_ID;
	slice.slice_type = is_idr ? 2 : 0; /* 2 = I slice, 0 = P slice */
	slice.pic_parameter_set_id = 0;
	slice.idr_pic_id = cur_idr_id;
	slice.pic_order_cnt_lsb = 0;
	slice.num_ref_idx_active_override_flag = 0;
	slice.num_ref_idx_l0_active_minus1 = 0;
	slice.num_ref_idx_l1_active_minus1 = 0;
	for (int i = 0; i < 32; i++) {
		slice.RefPicList0[i].picture_id = VA_INVALID_SURFACE;
		slice.RefPicList0[i].flags = VA_PICTURE_H264_INVALID;
		slice.RefPicList1[i].picture_id = VA_INVALID_SURFACE;
		slice.RefPicList1[i].flags = VA_PICTURE_H264_INVALID;
	}
	if (!is_idr) {
		slice.RefPicList0[0] = pic.ReferenceFrames[0];
	}
	slice.slice_qp_delta = 0;
	slice.disable_deblocking_filter_idc = 0;

	VABufferID slice_buf = VA_INVALID_ID;
	if (vaCreateBuffer(enc->va_dpy,
	                   enc->va_ctx,
	                   VAEncSliceParameterBufferType,
	                   sizeof(slice),
	                   1,
	                   &slice,
	                   &slice_buf) != VA_STATUS_SUCCESS) {
		goto end_pic;
	}
	bufs[nbufs++] = slice_buf;
	if (vaRenderPicture(enc->va_dpy, enc->va_ctx, &slice_buf, 1) != VA_STATUS_SUCCESS) {
		goto end_pic;
	}

	if (enc->packed_headers & VA_ENC_PACKED_HEADER_SLICE) {
		uint8_t slice_hdr[64];
		size_t sh_bits = build_h264_slice_hdr(is_idr, fnum_mod, cur_idr_id, slice_hdr, sizeof(slice_hdr));
		if (sh_bits > 0) {
			if (vaapi_render_packed(enc, VAEncPackedHeaderSlice, slice_hdr, sh_bits, 0, bufs, &nbufs) != 0) {
				goto end_pic;
			}
		}
	}

	if (vaEndPicture(enc->va_dpy, enc->va_ctx) != VA_STATUS_SUCCESS) {
		goto cleanup_bufs;
	}
	if (vaSyncSurface(enc->va_dpy, enc->input_surface) != VA_STATUS_SUCCESS) {
		goto cleanup_bufs;
	}

	VACodedBufferSegment *seg = NULL;
	if (vaMapBuffer(enc->va_dpy, enc->coded_buf, (void **)&seg) != VA_STATUS_SUCCESS || !seg) {
		goto cleanup_bufs;
	}

	size_t total = 0;
	for (VACodedBufferSegment *s = seg; s; s = (VACodedBufferSegment *)s->next) {
		total += s->size;
	}
	if (total == 0) {
		vaUnmapBuffer(enc->va_dpy, enc->coded_buf);
		goto cleanup_bufs;
	}

	uint8_t *out = (uint8_t *)malloc(total);
	if (!out) {
		vaUnmapBuffer(enc->va_dpy, enc->coded_buf);
		goto cleanup_bufs;
	}
	size_t off = 0;
	for (VACodedBufferSegment *s = seg; s; s = (VACodedBufferSegment *)s->next) {
		if (s->size > 0 && s->buf) {
			memcpy(out + off, s->buf, s->size);
			off += s->size;
		}
	}
	vaUnmapBuffer(enc->va_dpy, enc->coded_buf);

	*out_data = out;
	*out_len = off;
	if (out_is_keyframe) *out_is_keyframe = is_idr;
	enc->frame_num++;
	enc->ref_idx ^= 1;
	rc = 0;
	goto cleanup_bufs;

end_pic:
	(void)vaEndPicture(enc->va_dpy, enc->va_ctx);
cleanup_bufs:
	for (int i = 0; i < nbufs; i++) {
		if (bufs[i] != VA_INVALID_ID) vaDestroyBuffer(enc->va_dpy, bufs[i]);
	}
	return rc;
}

#endif /* RW_HAS_VAAPI */

#ifdef RW_HAS_AVCODEC

static void rw_rgba_to_i420_bt709(const uint8_t *rgba,
                                  uint32_t rgba_stride,
                                  uint32_t width,
                                  uint32_t height,
                                  uint8_t *y_plane,
                                  uint32_t y_stride,
                                  uint8_t *u_plane,
                                  uint32_t u_stride,
                                  uint8_t *v_plane,
                                  uint32_t v_stride) {
	for (uint32_t y = 0; y < height; y++) {
		const uint8_t *row = rgba + (size_t)y * rgba_stride;
		uint8_t *ydst = y_plane + (size_t)y * y_stride;
		for (uint32_t x = 0; x < width; x++) {
			int r = row[x * 4 + 0];
			int g = row[x * 4 + 1];
			int b = row[x * 4 + 2];
			int luma = ((47 * r + 157 * g + 16 * b + 128) >> 8) + 16;
			ydst[x] = clamp_u8(luma);
		}
	}

	uint32_t half_h = height / 2;
	uint32_t half_w = width / 2;
	for (uint32_t y = 0; y < half_h; y++) {
		const uint8_t *row0 = rgba + (size_t)(y * 2) * rgba_stride;
		const uint8_t *row1 = rgba + (size_t)(y * 2 + 1) * rgba_stride;
		uint8_t *udst = u_plane + (size_t)y * u_stride;
		uint8_t *vdst = v_plane + (size_t)y * v_stride;
		for (uint32_t x = 0; x < half_w; x++) {
			uint32_t i0 = (x * 2) * 4;
			uint32_t i1 = (x * 2 + 1) * 4;
			int r = (row0[i0 + 0] + row0[i1 + 0] + row1[i0 + 0] + row1[i1 + 0] + 2) >> 2;
			int g = (row0[i0 + 1] + row0[i1 + 1] + row1[i0 + 1] + row1[i1 + 1] + 2) >> 2;
			int b = (row0[i0 + 2] + row0[i1 + 2] + row1[i0 + 2] + row1[i1 + 2] + 2) >> 2;
			int cb = ((-26 * r - 87 * g + 112 * b + 128) >> 8) + 128;
			int cr = ((112 * r - 102 * g - 10 * b + 128) >> 8) + 128;
			udst[x] = clamp_u8(cb);
			vdst[x] = clamp_u8(cr);
		}
	}
}

static enum AVPixelFormat select_avcodec_pix_fmt(const AVCodec *codec) {
	const enum AVPixelFormat *fmts = NULL;
	int num_fmts = 0;
#if LIBAVCODEC_VERSION_INT >= AV_VERSION_INT(61, 13, 100)
	if (avcodec_get_supported_config(NULL,
	                                 codec,
	                                 AV_CODEC_CONFIG_PIX_FORMAT,
	                                 0,
	                                 (const void **)&fmts,
	                                 &num_fmts) < 0) {
		fmts = NULL;
		num_fmts = 0;
	}
#else
	fmts = codec->pix_fmts;
	if (fmts) {
		while (fmts[num_fmts] != AV_PIX_FMT_NONE) num_fmts++;
	}
#endif
	bool has_nv12 = false;
	bool has_yuv420p = false;
	if (fmts) {
		for (int i = 0; i < num_fmts; i++) {
			if (fmts[i] == AV_PIX_FMT_NV12) has_nv12 = true;
			if (fmts[i] == AV_PIX_FMT_YUV420P) has_yuv420p = true;
		}
	}
	if (has_nv12) return AV_PIX_FMT_NV12;
	if (has_yuv420p) return AV_PIX_FMT_YUV420P;
	return AV_PIX_FMT_YUV420P;
}

static AVCodecContext *avcodec_x264_open_ctx(const rw_video_enc *enc,
                                             const AVCodec *codec,
                                             enum AVPixelFormat pix_fmt) {
	AVCodecContext *ctx = avcodec_alloc_context3(codec);
	if (!ctx) return NULL;

	ctx->width = (int)enc->width;
	ctx->height = (int)enc->height;
	ctx->pix_fmt = pix_fmt;
	ctx->time_base = (AVRational){1, (int)enc->fps};
	ctx->framerate = (AVRational){(int)enc->fps, 1};
	ctx->bit_rate = (int64_t)enc->target_bitrate;
	ctx->rc_max_rate = (int64_t)enc->target_bitrate;
	int vbv = (int)(enc->target_bitrate / (enc->fps ? enc->fps : 30));
	if (vbv < 65536) vbv = 65536;
	ctx->rc_buffer_size = vbv;
	ctx->max_b_frames = 0;
	ctx->gop_size = 0x3fffffff; /* infinite GOP, IDR on demand */
	ctx->flags |= AV_CODEC_FLAG_LOW_DELAY;
	ctx->color_primaries = AVCOL_PRI_BT709;
	ctx->color_trc = AVCOL_TRC_BT709;
	ctx->colorspace = AVCOL_SPC_BT709;
	ctx->color_range = AVCOL_RANGE_MPEG;
	ctx->thread_count = 2;
	ctx->thread_type = FF_THREAD_SLICE;

	(void)av_opt_set(ctx->priv_data, "preset", "ultrafast", 0);
	(void)av_opt_set(ctx->priv_data, "tune", "zerolatency", 0);
	(void)av_opt_set(ctx->priv_data, "profile", "baseline", 0);
	(void)av_opt_set(ctx->priv_data,
	                 "x264-params",
	                 "repeat-headers=1:annexb=1:bframes=0:sliced-threads=1",
	                 0);

	if (avcodec_open2(ctx, codec, NULL) < 0) {
		avcodec_free_context(&ctx);
		return NULL;
	}
	return ctx;
}

static int avcodec_x264_init(rw_video_enc *enc) {
	const AVCodec *codec = avcodec_find_encoder_by_name("libx264");
	if (!codec) codec = avcodec_find_encoder(AV_CODEC_ID_H264);
	if (!codec) return -1;

	enum AVPixelFormat pix_fmt = select_avcodec_pix_fmt(codec);
	enc->av_ctx = avcodec_x264_open_ctx(enc, codec, pix_fmt);
	if (!enc->av_ctx && pix_fmt != AV_PIX_FMT_YUV420P) {
		pix_fmt = AV_PIX_FMT_YUV420P;
		enc->av_ctx = avcodec_x264_open_ctx(enc, codec, pix_fmt);
	}
	if (!enc->av_ctx) return -1;

	enc->av_frame = av_frame_alloc();
	enc->av_pkt = av_packet_alloc();
	if (!enc->av_frame || !enc->av_pkt) goto fail;

	enc->av_frame->format = pix_fmt;
	enc->av_frame->width = (int)enc->width;
	enc->av_frame->height = (int)enc->height;
	if (av_frame_get_buffer(enc->av_frame, 32) < 0) goto fail;

	enc->backend = RW_VIDEO_BACKEND_LIBX264;
	return 0;

fail:
	if (enc->av_pkt) av_packet_free(&enc->av_pkt);
	if (enc->av_frame) av_frame_free(&enc->av_frame);
	if (enc->av_ctx) avcodec_free_context(&enc->av_ctx);
	return -1;
}

static int avcodec_x264_encode_rgba(rw_video_enc *enc,
                                    const uint8_t *rgba,
                                    uint32_t stride,
                                    bool force_idr,
                                    uint8_t **out_data,
                                    size_t *out_len,
                                    bool *out_is_keyframe) {
	if (av_frame_make_writable(enc->av_frame) < 0) return -1;
	if (enc->av_frame->format == AV_PIX_FMT_YUV420P) {
		rw_rgba_to_i420_bt709(rgba,
		                      stride,
		                      enc->width,
		                      enc->height,
		                      enc->av_frame->data[0],
		                      (uint32_t)enc->av_frame->linesize[0],
		                      enc->av_frame->data[1],
		                      (uint32_t)enc->av_frame->linesize[1],
		                      enc->av_frame->data[2],
		                      (uint32_t)enc->av_frame->linesize[2]);
	} else {
		rw_rgba_to_nv12_bt709(rgba,
		                      stride,
		                      enc->width,
		                      enc->height,
		                      enc->av_frame->data[0],
		                      (uint32_t)enc->av_frame->linesize[0],
		                      enc->av_frame->data[1],
		                      (uint32_t)enc->av_frame->linesize[1]);
	}

	bool is_idr = force_idr || enc->need_idr || enc->frame_num == 0;
	if (is_idr) enc->need_idr = false;
	enc->av_frame->pts = (int64_t)enc->frame_num;
	enc->av_frame->pict_type = is_idr ? AV_PICTURE_TYPE_I : AV_PICTURE_TYPE_NONE;

	if (avcodec_send_frame(enc->av_ctx, enc->av_frame) < 0) return -1;
	int r = avcodec_receive_packet(enc->av_ctx, enc->av_pkt);
	if (r < 0) return -1;

	uint8_t *out = (uint8_t *)malloc((size_t)enc->av_pkt->size);
	if (!out) {
		av_packet_unref(enc->av_pkt);
		return -1;
	}
	memcpy(out, enc->av_pkt->data, (size_t)enc->av_pkt->size);
	*out_data = out;
	*out_len = (size_t)enc->av_pkt->size;
	if (out_is_keyframe) *out_is_keyframe = (enc->av_pkt->flags & AV_PKT_FLAG_KEY) != 0;
	av_packet_unref(enc->av_pkt);
	enc->frame_num++;
	return 0;
}

#endif /* RW_HAS_AVCODEC */

rw_video_enc *rw_video_enc_create(const rw_video_enc_config *cfg) {
	if (!cfg || cfg->width < 16 || cfg->height < 16) return NULL;
	/* H.264 4:2:0 requires even dimensions. */
	uint32_t w = cfg->width & ~1u;
	uint32_t h = cfg->height & ~1u;
	uint32_t fps = cfg->fps ? cfg->fps : 30;
	if (fps > 120) fps = 120;
	uint32_t bitrate = cfg->target_bitrate ? cfg->target_bitrate : 2000000;

	rw_video_enc *enc = (rw_video_enc *)calloc(1, sizeof(rw_video_enc));
	if (!enc) return NULL;
	enc->width = w;
	enc->height = h;
	enc->aligned_w = (w + 15) & ~15u;
	enc->aligned_h = (h + 15) & ~15u;
	enc->fps = fps;
	enc->target_bitrate = bitrate;
	enc->level_idc = select_h264_level_idc(w, h, fps);
	snprintf(enc->codec_str, sizeof(enc->codec_str), "avc1.42E0%02X", enc->level_idc);
	enc->need_idr = true;

#ifdef RW_HAS_VAAPI
	enc->drm_fd = -1;
	enc->va_cfg = VA_INVALID_ID;
	enc->va_ctx = VA_INVALID_ID;
	enc->coded_buf = VA_INVALID_ID;
	enc->input_surface = VA_INVALID_SURFACE;
	enc->ref_surfaces[0] = VA_INVALID_SURFACE;
	enc->ref_surfaces[1] = VA_INVALID_SURFACE;
#endif

	const char *env_backend = getenv("STOMP_VIDEO_BACKEND");
	bool want_sw = cfg->force_software || (env_backend && strcmp(env_backend, "sw") == 0);
	const char *dri_dev = cfg->dri_device;
	if (!dri_dev || !*dri_dev) dri_dev = getenv("STOMP_VAAPI_DEVICE");

#ifdef RW_HAS_VAAPI
	if (!want_sw) {
		if (vaapi_init(enc, dri_dev) == 0) {
			return enc;
		}
	}
#else
	(void)want_sw;
	(void)dri_dev;
#endif

#ifdef RW_HAS_AVCODEC
	if (avcodec_x264_init(enc) == 0) {
		return enc;
	}
#endif

	free(enc);
	return NULL;
}

void rw_video_enc_destroy(rw_video_enc *enc) {
	if (!enc) return;
#ifdef RW_HAS_VAAPI
	if (enc->va_dpy) {
		if (enc->coded_buf != VA_INVALID_ID) vaDestroyBuffer(enc->va_dpy, enc->coded_buf);
		if (enc->va_ctx != VA_INVALID_ID) vaDestroyContext(enc->va_dpy, enc->va_ctx);
		VASurfaceID surfs[3] = {enc->input_surface, enc->ref_surfaces[0], enc->ref_surfaces[1]};
		for (int i = 0; i < 3; i++) {
			if (surfs[i] != VA_INVALID_SURFACE) vaDestroySurfaces(enc->va_dpy, &surfs[i], 1);
		}
		if (enc->va_cfg != VA_INVALID_ID) vaDestroyConfig(enc->va_dpy, enc->va_cfg);
		vaTerminate(enc->va_dpy);
	}
	if (enc->drm_fd >= 0) close(enc->drm_fd);
#endif
#ifdef RW_HAS_AVCODEC
	if (enc->av_pkt) av_packet_free(&enc->av_pkt);
	if (enc->av_frame) av_frame_free(&enc->av_frame);
	if (enc->av_ctx) avcodec_free_context(&enc->av_ctx);
#endif
	free(enc);
}

rw_video_backend rw_video_enc_backend(const rw_video_enc *enc) {
	return enc ? enc->backend : RW_VIDEO_BACKEND_NONE;
}

const char *rw_video_enc_backend_name(const rw_video_enc *enc) {
	if (!enc) return "none";
	if (enc->backend == RW_VIDEO_BACKEND_VAAPI) return "vaapi";
	if (enc->backend == RW_VIDEO_BACKEND_LIBX264) return "libx264";
	return "none";
}

const char *rw_video_enc_codec_string(const rw_video_enc *enc) {
	return enc ? enc->codec_str : "avc1.42E020";
}

void rw_video_enc_request_idr(rw_video_enc *enc) {
	if (enc) enc->need_idr = true;
}

int rw_video_enc_encode_rgba(rw_video_enc *enc,
                             const uint8_t *rgba,
                             uint32_t stride,
                             bool force_idr,
                             uint8_t **out_data,
                             size_t *out_len,
                             bool *out_is_keyframe) {
	if (!enc || !rgba || !out_data || !out_len) return -1;
#ifdef RW_HAS_VAAPI
	if (enc->backend == RW_VIDEO_BACKEND_VAAPI) {
		return vaapi_encode_rgba(enc, rgba, stride, force_idr, out_data, out_len, out_is_keyframe);
	}
#endif
#ifdef RW_HAS_AVCODEC
	if (enc->backend == RW_VIDEO_BACKEND_LIBX264) {
		return avcodec_x264_encode_rgba(enc, rgba, stride, force_idr, out_data, out_len, out_is_keyframe);
	}
#endif
	(void)stride;
	(void)force_idr;
	(void)out_is_keyframe;
	return -1;
}
