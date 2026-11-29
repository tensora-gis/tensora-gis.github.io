/**
 * Local Domain Extractor for Global River Digital Twin
 *
 * Implements Section 6 (Phase 2) of the Global River Digital Twin Plan (Draft v4.0).
 * Carves out an optimized local computational domain (reach corridor + floodplain)
 * around the target river reach and hydraulic structure site.
 *
 * Handles Tributary Confluences:
 * - Detects contributing tributary branches within the domain buffer
 * - Aggregates multi-branch upstream discharge into finite-volume boundary conditions
 * - Maps confluence entry points to bank mesh cells for realistic lateral inflows
 */

import {
  RiverReachDefinition,
  RiverGridMesh,
  RiverCoordinate,
  TributaryConfluence,
  RiverCenterlinePoint,
} from '../types/riverReach';
import { generateRiverGridMesh } from './meshGenerator';
import { applyTerrainAndCarveBathymetry } from './geometryBuilder';

export interface DomainExtractionOptions {
  reachLengthM?: number;
  bufferRadiusM?: number;
  targetCellSizeM?: number;
  maxCells?: number;
  structureLocation?: RiverCoordinate;
  carveBathymetry?: boolean;
  includeTributaries?: boolean;
}

export interface ExtractedDomainResult {
  localReach: RiverReachDefinition;
  mesh: RiverGridMesh;
  cellCount: number;
  estimatedMemoryMb: number;
  recommendedBackend: 'webgpu' | 'webgl2' | 'cpu';
  totalDischargeM3s: number;
  activeTributaries: TributaryConfluence[];
  tributaryInflows: {
    confluenceId: string;
    cellIndices: number[];
    dischargeM3s: number;
  }[];
}

/**
 * Carves out a localized domain from the global reach definition.
 * Dynamically rightsizes cell count: <= 150k for WebGPU, <= 50k for CPU.
 */
export async function extractLocalDomain(
  sourceReach: RiverReachDefinition,
  options: DomainExtractionOptions = {}
): Promise<ExtractedDomainResult> {
  const targetLen = options.reachLengthM || sourceReach.reachLengthM || 3000.0;
  const targetCellSize = options.targetCellSizeM || Math.max(10.0, Math.min(30.0, sourceReach.meanWidthM / 8.0));
  const maxCells = options.maxCells || 150000;
  const includeTributaries = options.includeTributaries !== false;

  // 1. Structure Centering (if structure location provided)
  let subCenterline = [...sourceReach.centerline];
  let startStation = 0;
  let endStation = sourceReach.reachLengthM;

  if (options.structureLocation && sourceReach.centerline.length > 2) {
    const sLoc = options.structureLocation;
    let closestStation = 0;
    let minDist = Infinity;

    for (const pt of sourceReach.centerline) {
      const dLat = (pt.lat - sLoc.lat) * 111320;
      const dLng = (pt.lng - sLoc.lng) * 111320 * Math.cos((sLoc.lat * Math.PI) / 180.0);
      const dist = Math.hypot(dLat, dLng);
      if (dist < minDist) {
        minDist = dist;
        closestStation = pt.stationM;
      }
    }

    const halfLen = targetLen * 0.5;
    startStation = Math.max(0, closestStation - halfLen);
    endStation = Math.min(sourceReach.reachLengthM, startStation + targetLen);

    // Linearly interpolate exact centerline endpoints at startStation and endStation
    const interpAtStation = (targetS: number): RiverCenterlinePoint => {
      const pts = sourceReach.centerline;
      if (targetS <= pts[0].stationM) return { ...pts[0], stationM: targetS };
      const last = pts[pts.length - 1];
      if (targetS >= last.stationM) return { ...last, stationM: targetS };
      for (let k = 0; k < pts.length - 1; k++) {
        const a = pts[k];
        const b = pts[k + 1];
        if (targetS >= a.stationM && targetS <= b.stationM) {
          const ds = Math.max(1e-5, b.stationM - a.stationM);
          const f = (targetS - a.stationM) / ds;
          return {
            lat: a.lat + f * (b.lat - a.lat),
            lng: a.lng + f * (b.lng - a.lng),
            stationM: targetS,
            widthM:
              a.widthM !== undefined && b.widthM !== undefined
                ? a.widthM + f * (b.widthM - a.widthM)
                : a.widthM ?? b.widthM,
            bedElevationM:
              a.bedElevationM !== undefined && b.bedElevationM !== undefined
                ? a.bedElevationM + f * (b.bedElevationM - a.bedElevationM)
                : a.bedElevationM ?? b.bedElevationM,
          };
        }
      }
      return { ...last, stationM: targetS };
    };

    const interior = sourceReach.centerline.filter(
      (p) => p.stationM > startStation + 1e-3 && p.stationM < endStation - 1e-3
    );
    const clipped = [interpAtStation(startStation), ...interior, interpAtStation(endStation)];
    subCenterline = clipped.map((p) => ({
      ...p,
      stationM: p.stationM - startStation,
    }));
  }

  const clippedLenM = Math.max(
    10.0,
    subCenterline[subCenterline.length - 1]?.stationM ?? (endStation - startStation)
  );

  // 2. Calculate optimal grid dimensions (streamwise nx, transverse ny)
  let ny = Math.max(6, Math.min(24, Math.round((sourceReach.meanWidthM * 2.2) / targetCellSize)));
  let nx = Math.max(20, Math.min(500, Math.round(clippedLenM / targetCellSize)));

  // If cell count exceeds limit, rescale
  if (nx * ny > maxCells) {
    const scale = Math.sqrt(maxCells / (nx * ny));
    nx = Math.max(15, Math.floor(nx * scale));
    ny = Math.max(4, Math.floor(ny * scale));
  }

  // 3. Construct local reach representation with matching clipped cross-sections & length
  const clippedCrossSections = (sourceReach.crossSections || [])
    .filter((cs) => cs.stationM >= startStation - 1e-3 && cs.stationM <= endStation + 1e-3)
    .map((cs) => ({ ...cs, stationM: cs.stationM - startStation }));

  const localReach: RiverReachDefinition = {
    ...sourceReach,
    centerline: subCenterline,
    crossSections:
      clippedCrossSections.length > 0 ? clippedCrossSections : sourceReach.crossSections,
    reachLengthM: clippedLenM,
  };

  // 4. Build local finite-volume computational mesh
  let localMesh = generateRiverGridMesh(localReach, {
    targetStreamwiseSpacingM: targetCellSize,
    streamwiseCellsCount: nx,
    transverseCellsCount: ny,
  });

  const cellCount = localMesh.cells.length;
  const estimatedMemoryMb = parseFloat(((cellCount * 256) / (1024 * 1024)).toFixed(2));

  // Determine recommended backend
  let recommendedBackend: 'webgpu' | 'webgl2' | 'cpu' = 'cpu';
  if (typeof navigator !== 'undefined' && (navigator as any).gpu && cellCount > 1000) {
    recommendedBackend = 'webgpu';
  } else if (cellCount > 8000) {
    recommendedBackend = 'webgl2';
  }

  // 5. Optional DEM terrain & bathymetry carving
  if (options.carveBathymetry !== false) {
    try {
      localMesh = await applyTerrainAndCarveBathymetry(localMesh, {
        carveDepthM: Math.max(1.5, Math.min(6.0, sourceReach.meanWidthM * 0.03)),
      });
    } catch (err) {
      console.warn('Terrain bathymetry sampling failed, using hydraulic geometry:', err);
    }
  }

  // 6. Confluence and Tributary Network Integration using exact localMesh nx/ny
  const activeTributaries: TributaryConfluence[] = [];
  const tributaryInflows: {
    confluenceId: string;
    cellIndices: number[];
    dischargeM3s: number;
  }[] = [];

  let totalDischargeM3s = sourceReach.upstreamDischargeEstimateM3s || 100.0;
  const meshNx = localMesh.nx;
  const meshNy = localMesh.ny;
  const meshLen = Math.max(1.0, localMesh.reachLengthM);

  if (includeTributaries && sourceReach.tributaries && sourceReach.tributaries.length > 0) {
    for (const trib of sourceReach.tributaries) {
      if (trib.confluenceStationM >= startStation && trib.confluenceStationM <= endStation) {
        activeTributaries.push(trib);
        totalDischargeM3s += trib.dischargeM3s;

        const relStationM = trib.confluenceStationM - startStation;
        const streamwiseI = Math.max(
          1,
          Math.min(meshNx - 2, Math.floor((relStationM / meshLen) * meshNx))
        );

        // In meshGenerator, j = 0 is right bank (-leftNorm) and j = ny - 1 is left bank (+leftNorm)
        const transverseJ = trib.bank === 'left' ? meshNy - 1 : 0;

        const entryCellIndices: number[] = [];
        for (let di = -1; di <= 1; di++) {
          const targetI = streamwiseI + di;
          if (targetI >= 0 && targetI < meshNx) {
            const cellId = targetI * meshNy + transverseJ;
            if (cellId >= 0 && cellId < localMesh.cells.length) {
              entryCellIndices.push(cellId);
            }
          }
        }

        tributaryInflows.push({
          confluenceId: trib.id,
          cellIndices: entryCellIndices,
          dischargeM3s: trib.dischargeM3s,
        });
      }
    }
  }

  return {
    localReach,
    mesh: localMesh,
    cellCount,
    estimatedMemoryMb,
    recommendedBackend,
    totalDischargeM3s,
    activeTributaries,
    tributaryInflows,
  };
}
