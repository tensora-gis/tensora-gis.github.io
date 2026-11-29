/**
 * Instant Simulation Result Cache
 *
 * Provides fast retrieval of previously computed 2D CFD results keyed by deterministic hash
 * of full mesh topology, boundaries, serialized structures, turbulence, and sediment params.
 * Deep-clones all TypedArray buffers so downstream readers/steppers cannot corrupt cache entries.
 */

import {
  HydrodynamicsState,
  RiverCfdSummary,
  RiverGridMesh,
  RiverBoundaryConditions,
} from '../types/riverReach';
import { TurbulenceParameters, TurbulenceState } from '../types/turbulence';
import { SedimentParameters, SedimentState } from '../types/sediment';
import { RiverHydraulicStructure } from '../structures/structureTypes';

export interface CachedSimulationEntry {
  hashKey: string;
  timestamp: number;
  reachId: string;
  summary: RiverCfdSummary;
  hydro: HydrodynamicsState;
  turb: TurbulenceState;
  sed: SedimentState;
}

const MEMORY_CACHE = new Map<string, CachedSimulationEntry>();
const MAX_CACHE_SIZE = 20;

function cloneHydroState(h: HydrodynamicsState): HydrodynamicsState {
  return {
    ...h,
    depth: new Float32Array(h.depth),
    u: new Float32Array(h.u),
    v: new Float32Array(h.v),
    wse: new Float32Array(h.wse),
    velocityMag: new Float32Array(h.velocityMag),
    froude: new Float32Array(h.froude),
    shearStress: new Float32Array(h.shearStress),
    isWet: new Uint8Array(h.isWet),
    ltsTier: h.ltsTier ? new Uint8Array(h.ltsTier) : undefined,
    dynamicPressure: h.dynamicPressure ? new Float32Array(h.dynamicPressure) : undefined,
  };
}

function cloneTurbState(t: TurbulenceState): TurbulenceState {
  return {
    k: new Float32Array(t.k),
    epsOrOmega: new Float32Array(t.epsOrOmega),
    nuT: new Float32Array(t.nuT),
    pK: new Float32Array(t.pK),
  };
}

function cloneSedState(s: SedimentState): SedimentState {
  return {
    ...s,
    concentrationKgM3: new Float32Array(s.concentrationKgM3),
    transportRateM2s: new Float32Array(s.transportRateM2s),
    shields: new Float32Array(s.shields),
    criticalShearStressPa: new Float32Array(s.criticalShearStressPa),
    bedElevationChangeM: new Float32Array(s.bedElevationChangeM),
  };
}

/**
 * Compute comprehensive deterministic hash key covering mesh, BCs, full structure configs,
 * turbulence closure, and sediment transport parameters.
 */
export function computeSimulationHash(
  reachId: string,
  structures: RiverHydraulicStructure[],
  upstreamDischargeM3s: number,
  manningN: number,
  turbParams: TurbulenceParameters,
  sedParams: SedimentParameters,
  mesh?: RiverGridMesh,
  boundaries?: RiverBoundaryConditions
): string {
  const activeStructs = structures
    .filter((s) => s.enabled)
    .map((s) =>
      JSON.stringify({
        id: s.id,
        type: s.type,
        cells: s.cellIndices,
        solid: (s as any).solidMasking,
        perm: (s as any).permeability,
        crest: (s as any).crestElevationM,
        deck: (s as any).deckElevationM,
        lowChord: (s as any).lowChordElevationM,
        open: (s as any).openingM,
      })
    )
    .sort()
    .join('|');

  let bedChecksum = 0;
  if (mesh && mesh.cells.length > 0) {
    const stride = Math.max(1, Math.floor(mesh.cells.length / 16));
    for (let i = 0; i < mesh.cells.length; i += stride) {
      bedChecksum += Math.round(mesh.cells[i].bedElevation * 100);
    }
  }

  const meshKey = mesh
    ? `mesh:${mesh.nx}x${mesh.ny}:${mesh.cells.length}:${mesh.reachLengthM.toFixed(1)}:${mesh.meanWidthM.toFixed(1)}:${mesh.surveyedBathymetryApplied ? mesh.lidarMetadata?.appliedAtIso || 'lidar' : 'base'}:${bedChecksum}`
    : 'mesh:none';

  const bcKey = boundaries
    ? JSON.stringify({
        ut: boundaries.upstreamType,
        q: upstreamDischargeM3s,
        uh: boundaries.upstreamHydrograph,
        dt: boundaries.downstreamType,
        ds: boundaries.downstreamStageM,
        dsl: boundaries.downstreamSlope,
        rain: boundaries.rainfallMmPerHour,
        h0: boundaries.initialWaterDepthM,
        n: manningN,
        trib: boundaries.tributaryInflows,
      })
    : `Q:${upstreamDischargeM3s.toFixed(2)}:n:${manningN.toFixed(4)}`;

  return [
    reachId,
    meshKey,
    bcKey,
    `structs:${activeStructs}`,
    `turb:${JSON.stringify(turbParams)}`,
    `sed:${JSON.stringify(sedParams)}`,
  ].join('##');
}

export function getCachedSimulation(hashKey: string): CachedSimulationEntry | null {
  const entry = MEMORY_CACHE.get(hashKey);
  if (!entry) return null;

  MEMORY_CACHE.delete(hashKey);
  MEMORY_CACHE.set(hashKey, entry);

  return {
    ...entry,
    hydro: cloneHydroState(entry.hydro),
    turb: cloneTurbState(entry.turb),
    sed: cloneSedState(entry.sed),
  };
}

export function storeCachedSimulation(
  hashKey: string,
  reachId: string,
  summary: RiverCfdSummary,
  hydro: HydrodynamicsState,
  turb: TurbulenceState,
  sed: SedimentState
): void {
  if (MEMORY_CACHE.size >= MAX_CACHE_SIZE) {
    const oldestKey = MEMORY_CACHE.keys().next().value;
    if (oldestKey) MEMORY_CACHE.delete(oldestKey);
  }

  MEMORY_CACHE.set(hashKey, {
    hashKey,
    timestamp: Date.now(),
    reachId,
    summary,
    hydro: cloneHydroState(hydro),
    turb: cloneTurbState(turb),
    sed: cloneSedState(sed),
  });
}

export function clearSimulationCache(): void {
  MEMORY_CACHE.clear();
}
