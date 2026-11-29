import { HydrologyReport, HydrologyRunFailure, AnalysisScopeM } from '../types/hydrology';
import { decimalToDMS, formatChainageNumber } from './geoUtils';
import {
  buildDemGrid,
  demGridSamplePoints,
  delineateUpstreamCatchment,
  DemUnavailableError,
  DelineationResult,
  MIN_REQUIRED_DROP_M,
} from './flowDelineation';
import { fetchBulkElevations, PROVIDER_LABELS } from './elevationService';

/**
 * CULVERT CATCHMENT ANALYSIS
 *
 * Implements the specified rule:
 *
 *   - Find the ground that actually drains TO the specified chainage point.
 *   - Report the drop between the culvert invert and the highest ground in the
 *     contributing catchment.
 *   - If that drop is less than 5 m the catchment is inadequate, so the
 *     analysis scope is widened and re-run until a real catchment with at
 *     least 5 m of drop is found, or the search is exhausted.
 *
 * Distance is NOT fixed: the source of the flow is wherever the divide is, and
 * that may be a few hundred metres or a few kilometres away. Every figure is
 * measured. The drop is never rounded up to meet the threshold - if no
 * catchment with 5 m of drop exists, that is reported as a finding.
 */

/** Scope ladder. Each step is attempted only if the previous one fell short. */
const SCOPE_LADDER: number[] = [500, 1000, 2000];

export interface DelineationOptions {
  targetChainage: number;
  /** The chainage point. Stormwater must arrive here. */
  lat: number;
  lng: number;
  corridorBearing?: number;
  /** Ground-truth reduced level from an uploaded survey file, if available. */
  surveyElevation?: number;
  chainageLabel?: string;
  /** Corridor alignment, needed to model the formation. */
  corridor?: [number, number][];
  corridorStartChainage?: number;
}

export interface DelineationOutcome {
  report: HydrologyReport | null;
  failure: HydrologyRunFailure | null;
}

/**
 * Samples the DEM over a scope and reports its relief.
 * The DEM cache is shared and deduplicated, so widening the scope only costs
 * the newly added outer ring.
 */
async function sampleScope(
  lat: number,
  lng: number,
  bearing: number,
  radiusM: number
): Promise<{
  grid: ReturnType<typeof buildDemGrid>;
  elevations: (number | null)[];
  cellIndices: number[];
  reliefM: number | null;
  providerLabels: string[];
}> {
  const grid = buildDemGrid(lat, lng, bearing, radiusM);
  const { points, cellIndices } = demGridSamplePoints(grid);
  const bulk = await fetchBulkElevations(points);

  const valid = bulk.elevations.filter((v): v is number => v !== null);
  const reliefM = valid.length > 0 ? Math.max(...valid) - Math.min(...valid) : null;

  return {
    grid,
    elevations: bulk.elevations,
    cellIndices,
    reliefM,
    providerLabels: bulk.providers.map((p) => PROVIDER_LABELS[p]).filter(Boolean),
  };
}

function describeProviders(labels: string[]): string {
  const unique = [...new Set(labels)].filter(Boolean);
  if (unique.length === 0) return 'None';
  return unique.join(' / ');
}

function coverageOf(elevations: (number | null)[]): number {
  const valid = elevations.filter((v): v is number => v !== null).length;
  return elevations.length > 0 ? valid / elevations.length : 0;
}

/**
 * Runs the analysis for one target point.
 * Returns either a measured report or an explicit failure - never a report
 * containing substituted numbers.
 */
export async function delineateCatchment(
  options: DelineationOptions
): Promise<DelineationOutcome> {
  const {
    targetChainage,
    lat,
    lng,
    corridorBearing,
    surveyElevation,
    chainageLabel,
    corridor,
    corridorStartChainage = 0,
  } = options;

  const bearing =
    typeof corridorBearing === 'number' && isFinite(corridorBearing)
      ? ((corridorBearing % 360) + 360) % 360
      : 0;
  const targetChainageFormatted = chainageLabel || formatChainageNumber(targetChainage);

  let scopeM = SCOPE_LADDER[0];
  let bestScopeM = SCOPE_LADDER[0];
  let best: {
    sampled: Awaited<ReturnType<typeof sampleScope>>;
    result: DelineationResult;
  } | null = null;
  let lastError = '';
  let providerLabels: string[] = [];
  let lastCoverage = 0;

  // Widen the scope until a catchment with adequate drop is found. Each step is
  // attempted only when the previous one could not satisfy the rule.
  for (const candidateScope of SCOPE_LADDER) {
    const sampled = await sampleScope(lat, lng, bearing, candidateScope);
    providerLabels = sampled.providerLabels;
    lastCoverage = coverageOf(sampled.elevations);
    scopeM = candidateScope;

    if (sampled.reliefM === null) {
      lastError =
        `Elevation service is unreachable, so no terrain could be sampled ` +
        `(DEM coverage 0%). Connect to the internet and retry, or upload a survey sheet.`;
      continue;
    }

    try {
      const result = delineateUpstreamCatchment({
        targetLat: lat,
        targetLng: lng,
        corridorBearingDeg: bearing,
        radiusM: candidateScope,
        elevations: sampled.elevations,
        cellIndices: sampled.cellIndices,
        corridor,
        corridorStartChainage,
      });

      if (result.reliefM >= MIN_REQUIRED_DROP_M) {
        best = { sampled, result };
        bestScopeM = candidateScope;
        break;
      }

      if (!best || result.reliefM > best.result.reliefM) {
        best = { sampled, result };
        bestScopeM = candidateScope;
      }
    } catch (err) {
      lastError =
        err instanceof DemUnavailableError
          ? err.message
          : `Delineation failed: ${(err as Error)?.message ?? 'unknown error'}`;
    }
  }

  const effectiveScopeM = best ? bestScopeM : scopeM;
  const expanded = effectiveScopeM !== SCOPE_LADDER[0];
  const scopeNote =
    effectiveScopeM === SCOPE_LADDER[0]
      ? `Analysed over a ${effectiveScopeM} m scope.`
      : `Analysed over a ${effectiveScopeM} m scope, widened from ${SCOPE_LADDER[0]} m because the smaller scope did not yield a catchment with at least ${MIN_REQUIRED_DROP_M} m of drop.`;

  if (!best) {
    return {
      report: null,
      failure: {
        targetChainage,
        targetChainageFormatted,
        latitudeDD: lat,
        longitudeDD: lng,
        scopeAppliedM: Math.min(effectiveScopeM, 2000) as AnalysisScopeM,
        scopeExpandedDueToFlatRelief: expanded,
        demCoverage: lastCoverage,
        message:
          `${lastError || 'The catchment could not be delineated.'} ${scopeNote} ` +
          `No stormwater was found draining to this chainage.`,
      },
    };
  }

  const { result, sampled: bestSampled } = best;

  // --- Derived hydraulic metrics (measured, invert resolved BEFORE slope & tc) ---
  let originElevationM = result.originElevationM;
  let elevationOriginKind: HydrologyReport['elevationOriginKind'] = 'dem';
  if (typeof surveyElevation === 'number' && isFinite(surveyElevation)) {
    originElevationM = Math.round(surveyElevation * 10) / 10;
    elevationOriginKind = 'survey';
  }

  const reliefFromChosenOrigin = Math.round((result.highestContourM - originElevationM) * 10) / 10;
  const finalMeetsThreshold = reliefFromChosenOrigin >= MIN_REQUIRED_DROP_M;

  const streamLengthM = result.streamLengthKm * 1000;
  const effectiveDropForSlope = Math.max(0.0, reliefFromChosenOrigin);
  const streamSlopePercent =
    streamLengthM > 0
      ? Math.round(((effectiveDropForSlope / streamLengthM) * 100) * 100) / 100
      : null;

  const L = Math.max(0.05, result.streamLengthKm);
  const H = Math.max(0.1, effectiveDropForSlope);
  const timeOfConcentrationHours = Math.round(Math.pow((0.87 * Math.pow(L, 3)) / H, 0.385) * 100) / 100;

  const crossVerifyGoogleEarthUrl =
    `https://earth.google.com/web/@${lat.toFixed(6)},${lng.toFixed(6)},${originElevationM.toFixed(1)}a,` +
    `${Math.max(400, Math.round(effectiveScopeM * 2))}d,35y,0h,0t,0r`;

  const arrivalSide =
    result.flowArrivalBearingDeg === null
      ? ''
      : ` Flow arrives from bearing ${result.flowArrivalBearingDeg}°.`;

  const report: HydrologyReport = {
    targetChainage,
    targetChainageFormatted,
    latitudeDMS: decimalToDMS(lat, true),
    longitudeDMS: decimalToDMS(lng, false),
    latitudeDD: Math.round(lat * 1000000) / 1000000,
    longitudeDD: Math.round(lng * 1000000) / 1000000,

    catchmentAreaKm2: result.catchmentAreaKm2,
    lengthOfStreamKm: result.streamLengthKm,
    levelStreamOriginM: originElevationM,
    highestContourM: result.highestContourM,

    elevationDropM: reliefFromChosenOrigin,
    scopeAppliedM: Math.min(effectiveScopeM, 2000) as AnalysisScopeM,
    scopeExpandedDueToFlatRelief: expanded,
    reliefWithinScopeM:
      bestSampled.reliefM !== null ? Math.round(bestSampled.reliefM * 10) / 10 : Math.round(result.reliefM * 10) / 10,
    meetsReliefThreshold: finalMeetsThreshold,

    streamCoordinates: result.streamPath,
    catchmentPolygon: result.catchmentPolygon,
    tributaryPaths: result.tributaryPaths,
    contours: result.contours.map((c) => ({ elevation: c.elevationM, coordinates: c.coordinates })),
    elevationProfile: result.elevationProfile,
    hypsometryBands: result.hypsometryBands,
    corridorCrossSection: result.corridorCrossSection,

    elevationSource: describeProviders(providerLabels),
    elevationOriginKind,
    demCoverage: result.demCoverage,
    contributingCells: result.contributingCells,
    flowArrivesAtCrossing: result.flowArrivesAtCrossing,
    flowArrivalBearingDeg: result.flowArrivalBearingDeg,
    streamHeadElevationM: result.streamHeadElevationM,
    headDistanceM: result.headDistanceM,
    headCoordinates: result.headCoordinates,
    analysisCellSizeM: result.cellSizeM,

    streamSlopePercent,
    timeOfConcentrationHours,
    flowDirectionDeg: bearing,

    crossVerifyGoogleEarthUrl,
    processedTimestamp: new Date().toISOString(),
    notes:
      `${scopeNote} ` +
      `Catchment delineated by D8 flow routing over a ${result.gridSize}×${result.gridSize} grid at ` +
      `${result.cellSizeM} m cell spacing (${(result.demCoverage * 100).toFixed(1)}% DEM coverage). ` +
      `${result.contributingCells} natural-ground cells contribute; the corridor formation is excluded ` +
      `because it is impervious and sheds no runoff. ` +
      `Culvert invert (Level Stream Origin) ${originElevationM} m MSL ` +
      `(${elevationOriginKind === 'survey' ? 'survey sheet' : 'measured drainage invert'}); ` +
      `highest ground in the catchment ${result.highestContourM} m MSL; drop ${reliefFromChosenOrigin} m ` +
      `(${finalMeetsThreshold ? 'meets' : 'does NOT meet'} the ${MIN_REQUIRED_DROP_M} m rule). ` +
      `The head of the watercourse is the divide start within the ${effectiveScopeM.toLocaleString()} m scope that drains here, ` +
      `${result.headDistanceM} m away at ${result.streamHeadElevationM} m MSL.${arrivalSide}`,
  };

  return { report, failure: null };
}

import {
  GreenAmptSoilParameters,
  USDA_SOIL_TEXTURE_PARAMETERS,
  UsdaSoilTexture,
} from './greenAmptInfiltration';
import {
  CulvertBarrelsDefinition,
  solveCulvertRating,
  solveCulvertDischargeForHeadwater,
  CulvertRatingPoint,
} from './culvertRatingHds5';
import {
  OverlandGridDefinition,
  createInitialOverlandState,
  stepOverlandDiffusiveSimulation,
  OverlandSimulationState,
} from './overlandDiffusiveSolver';

export interface CatchmentHydrographOptions {
  stormDurationHours: number;
  peakRainfallIntensityMmPerHour: number;
  soilTexture?: UsdaSoilTexture;
  culvert?: CulvertBarrelsDefinition;
}

import { destinationPoint } from './geoUtils';

export interface OverlandPondingCellSnapshot {
  lat: number;
  lng: number;
  depthM: number;
  wseM: number;
  bedElevM: number;
  cellSizeM: number;
}

export interface CatchmentHydrographResult {
  peakDischargeM3s: number;
  timeToPeakMinutes: number;
  maxHeadwaterElevM: number;
  maxPondingDepthM: number;
  culvertDiameterM: number;
  maxHwdRatio: number;
  governingRegime: 'inlet-control' | 'outlet-control';
  totalRainfallVolumeM3: number;
  totalInfiltrationVolumeM3: number;
  totalCulvertDischargedVolumeM3: number;
  massConservationErrorPct: number;
  pondingCells: OverlandPondingCellSnapshot[];
  timeSeries: {
    timeMinutes: number;
    rainfallIntensityMmPerHour: number;
    culvertDischargeM3s: number;
    headwaterElevM: number;
    pondingDepthM: number;
  }[];
}

/**
 * Simulates transient rainfall-runoff on a delineated catchment using
 * Green-Ampt infiltration, 2D diffusive-wave overland routing, and FHWA HDS-5 culvert rating.
 */
export function simulateCatchmentHydrographAndCulvertRating(
  report: HydrologyReport,
  options: CatchmentHydrographOptions
): CatchmentHydrographResult {
  const soilType: UsdaSoilTexture = options.soilTexture ?? 'Sandy Loam';
  const soil = USDA_SOIL_TEXTURE_PARAMETERS[soilType];

  const streamLenM = Math.max(10.0, report.lengthOfStreamKm * 1000.0);
  const slopeMPerM = Math.max(0.002, Math.max(0.1, report.elevationDropM) / streamLenM);
  const originElev = report.levelStreamOriginM;
  const highestElev = Math.max(originElev + 0.5, report.highestContourM);

  const culvert: CulvertBarrelsDefinition = options.culvert ?? {
    shape: 'circular',
    material: 'concrete-pipe',
    diameterM: 1.2,
    numberOfBarrels: 1,
    lengthM: 24.0, // Across 12 m half-width formation
    slopeMPerM,
    invertInletElevM: originElev,
    invertOutletElevM: originElev - 24.0 * slopeMPerM,
  };
  const barrelD = culvert.shape === 'circular' ? (culvert.diameterM ?? 1.2) : (culvert.riseM ?? 1.2);

  // Build 15x15 overland watershed grid aligned with measured flow arrival bearing and DEM relief profile
  const nx = 15;
  const ny = 15;
  const catchmentAreaM2 = Math.max(900.0, report.catchmentAreaKm2 * 1e6);
  const dxM = Math.max(10.0, Math.sqrt(catchmentAreaM2 / (nx * ny)));
  const dyM = dxM;
  const halfCols = Math.floor(nx / 2);

  const bedElevation = new Float32Array(nx * ny);
  const manningN = new Float32Array(nx * ny);
  const soilParams: GreenAmptSoilParameters[] = [];
  const initialMoisture = new Float32Array(nx * ny);

  const culvertCellIdx = halfCols; // Center of downstream row (j = 0)
  const upstreamBearing =
    typeof report.flowArrivalBearingDeg === 'number' && isFinite(report.flowArrivalBearingDeg)
      ? report.flowArrivalBearingDeg
      : ((report.flowDirectionDeg ?? 0) - 90 + 360) % 360;
  const lateralBearing = (upstreamBearing + 90) % 360;

  // Map profile elevations along channel axis j = 0..ny-1 if available
  const prof = report.elevationProfile;
  const sampleAxisElev = (fracAlong: number): number => {
    if (prof && prof.length >= 2) {
      // elevationProfile goes divide (index 0) -> outlet (index end)
      const tFromDivide = Math.max(0, Math.min(1, 1 - fracAlong));
      const fIdx = tFromDivide * (prof.length - 1);
      const i0 = Math.floor(fIdx);
      const i1 = Math.min(prof.length - 1, i0 + 1);
      const w = fIdx - i0;
      const e = (1 - w) * prof[i0].elevationM + w * prof[i1].elevationM;
      return Math.max(originElev, e);
    }
    return originElev + fracAlong * (highestElev - originElev);
  };

  const cellCoords: [number, number][] = new Array(nx * ny);
  const lateralSlope = Math.max(0.015, Math.min(0.08, slopeMPerM * 1.5));

  for (let j = 0; j < ny; j++) {
    const fracAlong = j / Math.max(1, ny - 1);
    const axisElev = sampleAxisElev(fracAlong);
    const distUpM = j * dyM;
    const axisPt = destinationPoint(report.latitudeDD, report.longitudeDD, distUpM, upstreamBearing);

    for (let i = 0; i < nx; i++) {
      const idx = j * nx + i;
      const lateralOffsetM = (i - halfCols) * dxM;
      cellCoords[idx] =
        Math.abs(lateralOffsetM) > 0.1
          ? destinationPoint(axisPt[0], axisPt[1], lateralOffsetM, lateralBearing)
          : axisPt;

      // V-shaped catchment valley draining into centerline axis and down to culvert toe (j = 0, i = halfCols)
      bedElevation[idx] = axisElev + Math.abs(lateralOffsetM) * lateralSlope;
      manningN[idx] = soil.overlandManningN;
      soilParams.push(soil);
      initialMoisture[idx] = soil.residualThetaR + 0.1 * (soil.porosityThetaS - soil.residualThetaR);
    }
  }
  bedElevation[culvertCellIdx] = originElev;

  const grid: OverlandGridDefinition = {
    nx,
    ny,
    dxM,
    dyM,
    bedElevation,
    manningN,
    soilParameters: soilParams,
    initialMoisture,
    culvertLocation: {
      cellIdx: culvertCellIdx,
      culvert,
      tailwaterDepthM: 0.3,
    },
  };

  let state = createInitialOverlandState(grid);

  const durationSec = Math.max(300.0, options.stormDurationHours * 3600.0);
  const simStepSec = 30.0;
  const numSteps = Math.ceil(durationSec / simStepSec);

  let peakQ = 0.0;
  let timeToPeakSec = 0.0;
  let maxHW = culvert.invertInletElevM;
  let maxPondingDepthM = 0.0;
  let governingRegime: 'inlet-control' | 'outlet-control' = 'inlet-control';
  let peakDepthSnapshot = new Float32Array(state.depthM);
  let peakWseSnapshot = new Float32Array(state.wseM);
  let prevCumCulvertVol = 0.0;

  const timeSeries: CatchmentHydrographResult['timeSeries'] = [];

  for (let step = 0; step < numSteps; step++) {
    const t = step * simStepSec;
    const peakTimeSec = 0.35 * durationSec;
    let rainIntensity: number;
    if (t <= peakTimeSec) {
      rainIntensity = options.peakRainfallIntensityMmPerHour * (t / Math.max(1, peakTimeSec));
    } else {
      rainIntensity = Math.max(
        0.0,
        options.peakRainfallIntensityMmPerHour * (1.0 - (t - peakTimeSec) / Math.max(1, durationSec - peakTimeSec))
      );
    }

    state = stepOverlandDiffusiveSimulation(grid, state, rainIntensity, simStepSec);

    const stepCulvertQ = Math.max(0.0, (state.cumulativeCulvertDischargeM3 - prevCumCulvertVol) / simStepSec);
    prevCumCulvertVol = state.cumulativeCulvertDischargeM3;

    const culvertDepth = state.depthM[culvertCellIdx];
    const headwaterElev = bedElevation[culvertCellIdx] + culvertDepth;
    const instantaneousQ = solveCulvertDischargeForHeadwater(culvert, headwaterElev, 0.3);
    const evalQ = Math.max(instantaneousQ, stepCulvertQ);
    const rating = solveCulvertRating(culvert, evalQ, 0.3);

    if (evalQ >= peakQ) {
      peakQ = evalQ;
      timeToPeakSec = state.timeSec;
      maxHW = headwaterElev;
      maxPondingDepthM = culvertDepth;
      governingRegime = rating.governingRegime;
      peakDepthSnapshot = new Float32Array(state.depthM);
      peakWseSnapshot = new Float32Array(state.wseM);
    }

    // Sample every 2 minutes for output timeseries
    if (step % 4 === 0) {
      timeSeries.push({
        timeMinutes: Math.round(state.timeSec / 60.0),
        rainfallIntensityMmPerHour: Math.round(rainIntensity * 10) / 10,
        culvertDischargeM3s: Math.round(evalQ * 1000) / 1000,
        headwaterElevM: Math.round(headwaterElev * 100) / 100,
        pondingDepthM: Math.round(culvertDepth * 100) / 100,
      });
    }
  }

  const pondingCells: OverlandPondingCellSnapshot[] = [];
  for (let idx = 0; idx < nx * ny; idx++) {
    const d = peakDepthSnapshot[idx];
    if (d >= 0.005) {
      pondingCells.push({
        lat: cellCoords[idx][0],
        lng: cellCoords[idx][1],
        depthM: Math.round(d * 1000) / 1000,
        wseM: Math.round(peakWseSnapshot[idx] * 1000) / 1000,
        bedElevM: Math.round(bedElevation[idx] * 1000) / 1000,
        cellSizeM: Math.round(dxM * 10) / 10,
      });
    }
  }

  const maxHwdRatio = Math.max(0.0, (maxHW - culvert.invertInletElevM) / Math.max(0.1, barrelD));

  return {
    peakDischargeM3s: peakQ,
    timeToPeakMinutes: Math.round(timeToPeakSec / 60.0),
    maxHeadwaterElevM: maxHW,
    maxPondingDepthM,
    culvertDiameterM: barrelD,
    maxHwdRatio,
    governingRegime,
    totalRainfallVolumeM3: state.cumulativeRainfallVolumeM3,
    totalInfiltrationVolumeM3: state.cumulativeInfiltratedVolumeM3,
    totalCulvertDischargedVolumeM3: state.cumulativeCulvertDischargeM3,
    massConservationErrorPct: state.massConservationErrorPct,
    pondingCells,
    timeSeries,
  };
}

