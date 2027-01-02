/**
 * Price lists of OpenRouter's public `/api/v1/videos/models`, read on 2027-01-02 without a key (#740). The tests read
 * these copies, never the list itself.
 */
const seconds = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** The records (the fields this server reads) of the five models whose price names #740 reads. */
export const NEW_VIDEO_MODELS = [
  {
    id: "alibaba/wan-3.0",
    supported_durations: seconds(2, 30),
    supported_resolutions: ["480p", "720p", "1080p"],
    supported_aspect_ratios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"],
    supported_frame_images: ["first_frame", "last_frame"],
    generate_audio: true,
    pricing_skus: {
      duration_seconds_480p: "0.05",
      duration_seconds_720p: "0.1",
      duration_seconds_1080p: "0.2",
      input_video_seconds_480p: "0.05",
      input_video_seconds_720p: "0.1",
      input_video_seconds_1080p: "0.2",
    },
  },
  {
    id: "alibaba/wan-3.0-prime",
    supported_durations: seconds(2, 30),
    supported_resolutions: ["480p", "720p", "1080p"],
    supported_aspect_ratios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"],
    supported_frame_images: ["first_frame", "last_frame"],
    generate_audio: true,
    pricing_skus: {
      duration_seconds_480p: "0.068",
      duration_seconds_720p: "0.14",
      duration_seconds_1080p: "0.28",
      input_video_seconds_480p: "0.068",
      input_video_seconds_720p: "0.14",
      input_video_seconds_1080p: "0.28",
    },
  },
  {
    id: "alibaba/happywan",
    supported_durations: seconds(2, 45),
    supported_resolutions: ["480p", "720p", "1080p"],
    supported_aspect_ratios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"],
    supported_frame_images: ["first_frame", "last_frame"],
    generate_audio: true,
    pricing_skus: {
      duration_seconds_480p: "0.05",
      duration_seconds_720p: "0.1",
      duration_seconds_1080p: "0.2",
      input_video_seconds_480p: "0.05",
      input_video_seconds_720p: "0.1",
      input_video_seconds_1080p: "0.2",
    },
  },
  {
    id: "alibaba/happywan-prime",
    supported_durations: seconds(2, 45),
    supported_resolutions: ["480p", "720p", "1080p", "4K"],
    supported_aspect_ratios: ["16:9", "4:3", "1:1", "3:4", "9:16", "21:9"],
    supported_frame_images: ["first_frame", "last_frame"],
    generate_audio: true,
    pricing_skus: {
      duration_seconds_4k: "0.51",
      duration_seconds_480p: "0.068",
      duration_seconds_720p: "0.14",
      duration_seconds_1080p: "0.28",
      input_video_seconds_4k: "0.31",
      duration_seconds_4k_hdr: "0.59",
      input_video_seconds_480p: "0.0408",
      input_video_seconds_720p: "0.084",
      input_video_seconds_1080p: "0.168",
    },
  },
  {
    id: "meta/muse-video-2",
    supported_durations: seconds(4, 30),
    supported_resolutions: ["720p"],
    supported_aspect_ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
    supported_frame_images: [],
    generate_audio: true,
    pricing_skus: { video_input_seconds: "0.08", video_output_seconds_720p: "0.08" },
  },
];

/**
 * The 17 models usable before #740, with what the code answered **before** it: the list's price text, and per usable
 * resolution the bound in micro-USD of `seconds[0]` (a card's default), of `seconds[1]` (the longest) and of the
 * longest with a first frame.
 */
export const VIDEO_MODELS_BEFORE: {
  id: string;
  seconds: [number, number];
  skus: Record<string, string>;
  price: string;
  micros: Record<string, [number, number, number]>;
}[] = [
  {
    id: "tbc/mischief-2",
    seconds: [5, 15],
    skus: { cents_per_video_output_second_768p: "2" },
    price: "$0.02/초 (768p)",
    micros: { "768p": [120000, 360000, 360000] },
  },
  {
    id: "google/gemini-omni-1.2-flash",
    seconds: [8, 15],
    skus: {
      duration_seconds_with_audio: "0.104256",
      duration_seconds_with_audio_4k: "0.208512",
      duration_seconds_with_audio_360p: "0.023172",
      duration_seconds_with_audio_720p: "0.069504",
    },
    price: "$0.104256/초, $0.208512/초 (4k), $0.023172/초 (360p), $0.069504/초 (720p)",
    micros: {
      "360p": [1000858, 1876608, 1876608],
      "720p": [1000858, 1876608, 1876608],
      "1080p": [1000858, 1876608, 1876608],
    },
  },
  {
    id: "google/gemini-omni-1.1-flash",
    seconds: [8, 10],
    skus: {
      duration_seconds_with_audio: "0.104256",
      duration_seconds_with_audio_4k: "0.208512",
      duration_seconds_with_audio_360p: "0.023172",
      duration_seconds_with_audio_720p: "0.069504",
    },
    price: "$0.104256/초, $0.208512/초 (4k), $0.023172/초 (360p), $0.069504/초 (720p)",
    micros: {
      "360p": [1000858, 1251072, 1251072],
      "720p": [1000858, 1251072, 1251072],
      "1080p": [1000858, 1251072, 1251072],
    },
  },
  {
    id: "tbc/mischief-1",
    seconds: [5, 5],
    skus: { cents_per_video_output_second_480p: "0.5", cents_per_video_output_second_720p: "1" },
    price: "$0.005/초 (480p), $0.01/초 (720p)",
    micros: { "480p": [30000, 30000, 30000], "720p": [60000, 60000, 60000] },
  },
  {
    id: "x-ai/grok-imagine-video-1.5-lite",
    seconds: [8, 15],
    skus: {
      cents_per_image_input: "1",
      cents_per_video_output_second_480p: "2",
      cents_per_video_output_second_720p: "3",
      cents_per_video_output_second_1080p: "14",
    },
    price: "$0.02/초 (480p), $0.03/초 (720p), $0.14/초 (1080p)",
    micros: {
      "480p": [192000, 360000, 372000],
      "720p": [288000, 540000, 552000],
      "1080p": [1344000, 2520000, 2532000],
    },
  },
  {
    id: "heygen/heygen-video-1",
    seconds: [8, 30],
    skus: {
      duration_seconds_2k: "0.075",
      duration_seconds_480p: "0.02",
      duration_seconds_768p: "0.035",
      duration_seconds_1080p: "0.075",
      reference_input_images: "0.04",
      long_duration_seconds_2k: "0.075",
      long_duration_seconds_480p: "0.02",
      long_duration_seconds_768p: "0.035",
      long_duration_seconds_1080p: "0.075",
      reference_duration_seconds_2k: "0.095",
      reference_duration_seconds_480p: "0.025",
      reference_duration_seconds_768p: "0.05",
      reference_duration_seconds_1080p: "0.08",
      long_reference_duration_seconds_2k: "0.095",
      long_reference_duration_seconds_480p: "0.025",
      long_reference_duration_seconds_768p: "0.05",
      long_reference_duration_seconds_1080p: "0.08",
    },
    price: "$0.095/초 (2k), $0.025/초 (480p), $0.05/초 (768p), $0.08/초 (1080p)",
    micros: {
      "480p": [240000, 900000, 948000],
      "768p": [480000, 1800000, 1848000],
      "1080p": [768000, 2880000, 2928000],
    },
  },
  {
    id: "minimax/hailuo-3-max",
    seconds: [8, 15],
    skus: { duration_seconds: "0.08", duration_seconds_480p: "0.05", duration_seconds_768p: "0.08" },
    price: "$0.08/초, $0.05/초 (480p), $0.08/초 (768p)",
    micros: { "480p": [768000, 1440000, 1440000], "768p": [768000, 1440000, 1440000] },
  },
  {
    id: "black-forest-labs/flux-3-video",
    seconds: [8, 20],
    skus: {
      cents_per_second_output: "15",
      cents_per_second_output_2k: "28",
      cents_per_second_output_4k: "41",
      cents_per_second_output_720p: "15",
      cents_per_second_output_1080p: "24",
      cents_per_second_video_continuation_2k: "31",
      cents_per_second_video_continuation_4k: "45",
      cents_per_second_video_continuation_720p: "21",
      cents_per_second_video_continuation_1080p: "27",
    },
    price: "$0.15/초, $0.28/초 (2k), $0.41/초 (4k), $0.15/초 (720p)",
    micros: { "720p": [1440000, 3600000, 3600000], "1080p": [2304000, 5760000, 5760000] },
  },
  {
    id: "runway/gen-4.5",
    seconds: [8, 10],
    skus: { cents_per_second_output: "12" },
    price: "$0.12/초",
    micros: { "720p": [1152000, 1440000, 1440000] },
  },
  {
    id: "x-ai/grok-imagine-video-1.5",
    seconds: [8, 15],
    skus: {
      cents_per_image_input: "1",
      cents_per_video_output_second_480p: "8",
      cents_per_video_output_second_720p: "14",
      cents_per_video_output_second_1080p: "25",
    },
    price: "$0.08/초 (480p), $0.14/초 (720p), $0.25/초 (1080p)",
    micros: {
      "480p": [768000, 1440000, 1452000],
      "720p": [1344000, 2520000, 2532000],
      "1080p": [2400000, 4500000, 4512000],
    },
  },
  {
    id: "alibaba/happyhorse-1.1",
    seconds: [8, 15],
    skus: { duration_seconds_720p: "0.0988", duration_seconds_1080p: "0.1278" },
    price: "$0.0988/초 (720p), $0.1278/초 (1080p)",
    micros: { "720p": [948480, 1778400, 1778400], "1080p": [1226880, 2300400, 2300400] },
  },
  {
    id: "alibaba/happyhorse-1.0",
    seconds: [8, 15],
    skus: { duration_seconds_720p: "0.0988", duration_seconds_1080p: "0.1694" },
    price: "$0.0988/초 (720p), $0.1694/초 (1080p)",
    micros: { "720p": [948480, 1778400, 1778400], "1080p": [1626240, 3049200, 3049200] },
  },
  {
    id: "x-ai/grok-imagine-video",
    seconds: [8, 15],
    skus: {
      cents_per_image_input: "0.2",
      cents_per_video_output_second_480p: "5",
      cents_per_video_output_second_720p: "7",
    },
    price: "$0.05/초 (480p), $0.07/초 (720p)",
    micros: { "480p": [480000, 900000, 902400], "720p": [672000, 1260000, 1262400] },
  },
  {
    id: "google/veo-3.1-fast",
    seconds: [8, 8],
    skus: {
      duration_seconds_with_audio: "0.12",
      duration_seconds_with_audio_4k: "0.30",
      duration_seconds_without_audio: "0.10",
      duration_seconds_with_audio_720p: "0.10",
      duration_seconds_without_audio_4k: "0.25",
      duration_seconds_without_audio_720p: "0.08",
    },
    price: "$0.12/초, $0.3/초 (4k), $0.1/초 (720p)",
    micros: { "720p": [1152000, 1152000, 1152000], "1080p": [1152000, 1152000, 1152000] },
  },
  {
    id: "google/veo-3.1-lite",
    seconds: [8, 8],
    skus: {
      duration_seconds_with_audio: "0.08",
      duration_seconds_without_audio: "0.05",
      duration_seconds_with_audio_720p: "0.05",
      duration_seconds_without_audio_720p: "0.03",
    },
    price: "$0.08/초, $0.05/초 (720p)",
    micros: { "720p": [768000, 768000, 768000], "1080p": [768000, 768000, 768000] },
  },
  {
    id: "minimax/hailuo-2.3",
    seconds: [6, 10],
    skus: { duration_seconds: "0.0817" },
    price: "$0.0817/초",
    micros: { "1080p": [588240, 980400, 980400] },
  },
  {
    id: "google/veo-3.1",
    seconds: [8, 8],
    skus: {
      duration_seconds_with_audio: "0.40",
      duration_seconds_with_audio_4k: "0.60",
      duration_seconds_without_audio: "0.20",
      duration_seconds_without_audio_4k: "0.40",
    },
    price: "$0.4/초, $0.6/초 (4k)",
    micros: { "720p": [3840000, 3840000, 3840000], "1080p": [3840000, 3840000, 3840000] },
  },
];
