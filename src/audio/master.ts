// The last stretch of the signal path. What is heard live and what is
// downloaded both go through it, so a download sounds like the studio did.

/** Headroom for twelve voices on several tracks */
export const MASTER_GAIN = 0.8;

/** Instruments under edit can get loud: catch it before the speakers, or the file, do */
export const LIMITER: DynamicsCompressorOptions = { threshold: -8, knee: 6, ratio: 20, attack: 0.002, release: 0.15 };

/** How many notes one instrument can sound at once */
export const VOICES = 12;

/** Flush denormals: decaying filters otherwise slow to a crawl near silence */
export const FAUST_ARGS = "-ftz 2";
