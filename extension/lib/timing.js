/**
 * Request duration estimates from past samples. The samples are kept with the usage
 * statistics (lib/stats.js).
 */

/** How many samples `appendTimingSample` keeps. */
export const MAX_TIMING_SAMPLES = 30;

function median(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function isValidSample(s) {
  return s && Number.isFinite(s.ms) && s.ms > 0 && Number.isFinite(s.chars) && s.chars >= 0;
}

/**
 * Estimate how long a request for `chars` characters will take, from past samples
 * `[{ ms, chars }]`.
 *
 * A request costs a fixed overhead (connection, prompt, model warm-up) plus time that
 * grows with the email's length, so dividing by length alone would wildly overestimate
 * short emails. With 3+ samples this fits `ms = base + perChar * chars` using
 * Theil–Sen (median of pairwise slopes, then median intercept), which is a median-based
 * fit that one slow outlier cannot drag around. With fewer samples, or when all samples
 * had the same length, it falls back to the plain median duration.
 *
 * Returns milliseconds, or `null` when there is no history yet.
 */
export function estimateDurationMs(samples, chars) {
  const valid = Array.isArray(samples) ? samples.filter(isValidSample) : [];
  if (!valid.length) return null;

  const medianMs = median(valid.map((s) => s.ms));
  if (valid.length < 3) return Math.round(medianMs);

  const slopes = [];
  for (let i = 0; i < valid.length; i += 1) {
    for (let j = i + 1; j < valid.length; j += 1) {
      const dx = valid[j].chars - valid[i].chars;
      if (dx !== 0) slopes.push((valid[j].ms - valid[i].ms) / dx);
    }
  }
  if (!slopes.length) return Math.round(medianMs);

  // Longer emails never take less time; a negative fitted slope is just noise.
  const slope = Math.max(0, median(slopes));
  const intercept = median(valid.map((s) => s.ms - slope * s.chars));
  const estimate = intercept + slope * Math.max(0, Number(chars) || 0);

  // Keep the estimate within the range actually observed, stretched for lengths
  // beyond the longest sample, so an extrapolated fit cannot produce absurd values.
  const minMs = Math.min(...valid.map((s) => s.ms));
  const maxChars = Math.max(...valid.map((s) => s.chars));
  const maxMs = Math.max(...valid.map((s) => s.ms))
    * Math.max(1, (Number(chars) || 0) / Math.max(1, maxChars));
  return Math.round(Math.min(maxMs, Math.max(minMs, estimate)));
}

/**
 * Add one sample to the history list, keeping only the newest `MAX_TIMING_SAMPLES`.
 */
export function appendTimingSample(samples, sample) {
  const list = Array.isArray(samples) ? samples.filter(isValidSample) : [];
  if (!isValidSample(sample)) return list;
  return [...list, { ms: Math.round(sample.ms), chars: Math.round(sample.chars) }]
    .slice(-MAX_TIMING_SAMPLES);
}
