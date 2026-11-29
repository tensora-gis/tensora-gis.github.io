/**
 * SWOT-River-Volume Bathymetry Ingestion Module
 *
 * Ingests estimated active channel shapes for 126,674 reaches globally.
 * Source: NASA / CNES / Zenodo Open Data
 */

export interface SwotRiverVolumeRecord {
  reachId: string;
  crossSectionShape: 'trapezoidal' | 'parabolic' | 'compound';
  bottomWidthM: number;
  bankSlopeHtoV: number;
  activeChannelDepthM: number;
  uncalibratedVolumeM3: number;
}

export function parseSwotRiverVolume(raw: any): SwotRiverVolumeRecord {
  const numOr = (v: unknown, fb: number) => (v !== undefined && v !== null && Number.isFinite(Number(v)) ? Number(v) : fb);
  return {
    reachId: String(raw.reach_id),
    crossSectionShape: raw.shape ?? 'trapezoidal',
    bottomWidthM: numOr(raw.w_bottom, 0),
    bankSlopeHtoV: numOr(raw.side_slope, 2.0),
    activeChannelDepthM: numOr(raw.depth, 0),
    uncalibratedVolumeM3: numOr(raw.volume, 0),
  };
}
