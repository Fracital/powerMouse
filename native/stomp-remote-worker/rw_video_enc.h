#ifndef RW_VIDEO_ENC_H
#define RW_VIDEO_ENC_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum rw_video_backend {
	RW_VIDEO_BACKEND_NONE = 0,
	RW_VIDEO_BACKEND_VAAPI = 1,
	RW_VIDEO_BACKEND_LIBX264 = 2,
} rw_video_backend;

typedef struct rw_video_enc_config {
	uint32_t width;
	uint32_t height;
	uint32_t fps;            /* target fps (default 30, up to 60) */
	uint32_t target_bitrate; /* bits per second (default 2,000,000) */
	const char *dri_device;  /* default "/dev/dri/renderD128" */
	bool force_software;     /* skip VA-API and use libx264 fallback */
} rw_video_enc_config;

typedef struct rw_video_enc rw_video_enc;

/* Create an H.264 Constrained Baseline low-latency encoder.
 * Tries VA-API on /dev/dri/renderD128 first, then falls back to libavcodec
 * libx264 ultrafast zerolatency. Returns NULL if no H.264 backend is available. */
rw_video_enc *rw_video_enc_create(const rw_video_enc_config *cfg);

/* Destroy encoder and release VA-API/DRM or libavcodec resources. */
void rw_video_enc_destroy(rw_video_enc *enc);

/* Return which backend is active (VA-API or libx264). */
rw_video_backend rw_video_enc_backend(const rw_video_enc *enc);

/* Return the active backend name ("vaapi", "libx264", or "none"). */
const char *rw_video_enc_backend_name(const rw_video_enc *enc);

/* Return the H.264 WebCodecs codec string (e.g. "avc1.42E020" for 720p60,
 * "avc1.42E02A" for 1080p60) matching the encoder's profile and level. */
const char *rw_video_enc_codec_string(const rw_video_enc *enc);

/* Request that the next encoded frame be an IDR keyframe with inline SPS/PPS. */
void rw_video_enc_request_idr(rw_video_enc *enc);

/* Encode one RGBA8 straight-alpha frame into an Annex B H.264 access unit.
 * Allocates *out_data (caller frees with free()) and sets *out_len and
 * *out_is_keyframe. Returns 0 on success, -1 on failure. */
int rw_video_enc_encode_rgba(rw_video_enc *enc,
                             const uint8_t *rgba,
                             uint32_t stride,
                             bool force_idr,
                             uint8_t **out_data,
                             size_t *out_len,
                             bool *out_is_keyframe);

/* Convert straight-alpha RGBA8 to NV12 (BT.709 limited range: Y 16..235,
 * UV 16..240). y_stride and uv_stride are byte strides for the output planes. */
void rw_rgba_to_nv12_bt709(const uint8_t *rgba,
                           uint32_t rgba_stride,
                           uint32_t width,
                           uint32_t height,
                           uint8_t *y_plane,
                           uint32_t y_stride,
                           uint8_t *uv_plane,
                           uint32_t uv_stride);

#ifdef __cplusplus
}
#endif

#endif /* RW_VIDEO_ENC_H */
