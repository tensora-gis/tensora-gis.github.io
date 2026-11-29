/**
 * NASA SWOT Radar Satellite Observations & Altimetry Loader
 *
 * Provides SWOT RiverSP water surface elevation (WSE), width, and slope
 * observations for validation and calibration.
 */

import { SwotRiverObservation } from '../types/riverReach';

export const SAMPLE_SWOT_OBSERVATIONS: Record<string, SwotRiverObservation> = {
  'reach-rhine-basel': {
    reachId: 'reach-rhine-basel',
    satellitePassDate: '2024-05-18',
    observedWseM: 247.0,
    observedWidthM: 198.0,
    observedSlope: 0.00085,
    observedDischargeM3s: 1050.0,
    uncertaintyWseM: 0.12,
    notes: 'SWOT KaRIn Cycle 14 Pass 228 (Basel reach mid-channel WSE aligned with bathymetry datum)',
  },
  'reach-danube-wachau': {
    reachId: 'reach-danube-wachau',
    satellitePassDate: '2024-07-04',
    observedWseM: 200.5,
    observedWidthM: 292.0,
    observedSlope: 0.00042,
    observedDischargeM3s: 1850.0,
    uncertaintyWseM: 0.10,
    notes: 'Wachau gauge tandem cross-calibration (aligned with bathymetry datum)',
  },
  'reach-mississippi-memphis': {
    reachId: 'reach-mississippi-memphis',
    satellitePassDate: '2024-04-29',
    observedWseM: 61.4,
    observedWidthM: 875.0,
    observedSlope: 0.00009,
    observedDischargeM3s: 14500.0,
    uncertaintyWseM: 0.15,
    notes: 'USGS Memphis gauge validation (aligned with bathymetry datum)',
  },
};

export const SYNTHETIC_BENCHMARK_OBSERVATIONS: Record<string, SwotRiverObservation> = {
  'conical-flume': {
    reachId: 'conical-flume',
    satellitePassDate: 'Analytical Benchmark',
    observedWseM: 101.45,
    observedWidthM: 30.0,
    observedSlope: 0.001,
    observedDischargeM3s: 35.0,
    uncertaintyWseM: 0.05,
    notes: 'Synthetic Laboratory Conical Flume Benchmark Reference',
  },
  'reach-benchmark-500m': {
    reachId: 'reach-benchmark-500m',
    satellitePassDate: 'Analytical Benchmark',
    observedWseM: 101.45,
    observedWidthM: 24.2,
    observedSlope: 0.00098,
    observedDischargeM3s: 34.8,
    uncertaintyWseM: 0.08,
    notes: 'Synthetic 500m Trapezoidal Channel Reference Benchmark',
  },
};

export function fetchSwotObservationForReach(reachId: string): SwotRiverObservation | null {
  return SAMPLE_SWOT_OBSERVATIONS[reachId] || null;
}

export function fetchBenchmarkTargetForReach(reachId: string): SwotRiverObservation | null {
  return SYNTHETIC_BENCHMARK_OBSERVATIONS[reachId] || null;
}
