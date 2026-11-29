/**
 * 2D Diffusive-Wave & Local Inertial Overland Routing Solver
 *
 * Implements Bates et al. (2010) local inertial / diffusive-wave shallow overland flow:
 * 1. Semi-implicit face discharge update in x and y directions [Eq. 1.4]
 * 2. 2D cell mass conservation coupled to Green-Ampt net rainfall excess i_eff(t) [Eq. 1.5]
 * 3. Adaptive gravity-wave Courant-Friedrichs-Lewy (CFL) time-stepping [Eq. 1.6]
 * 4. Wetting and drying threshold (h_dry = 1e-4 m)
 * 5. Embankment toe ponding and FHWA HDS-5 culvert rating abstraction coupling
 */

import { GreenAmptCellState, GreenAmptSoilParameters, stepGreenAmptCell } from './greenAmptInfiltration';
import { CulvertBarrelsDefinition, solveCulvertDischargeForHeadwater } from './culvertRatingHds5';

const G = 9.80665; // m/s^2

export interface OverlandGridDefinition {
  nx: number;
  ny: number;
  dxM: number;
  dyM: number;
  bedElevation: Float32Array;   // Ground surface elevation z_b [m] (length nx * ny)
  manningN: Float32Array;       // Overland roughness n (length nx * ny)
  soilParameters: GreenAmptSoilParameters[]; // Soil definition per cell
  initialMoisture: Float32Array;
  // Optional culvert sink at embankment toe
  culvertLocation?: {
    cellIdx: number;            // Cell index where culvert inlet sits
    culvert: CulvertBarrelsDefinition;
    tailwaterDepthM?: number;
  };
}

export interface OverlandSimulationState {
  timeSec: number;
  depthM: Float32Array;        // Overland ponding depth h [m]
  wseM: Float32Array;          // Water surface elevation eta = z_b + h [m]
  qxM2PerSec: Float32Array;    // Unit discharge in x-direction (nx+1) * ny
  qyM2PerSec: Float32Array;    // Unit discharge in y-direction nx * (ny+1)
  greenAmptStates: GreenAmptCellState[];
  cumulativeRainfallVolumeM3: number;
  cumulativeInfiltratedVolumeM3: number;
  cumulativeOverlandStorageM3: number;
  cumulativeCulvertDischargeM3: number;
  massConservationErrorPct: number;
}

/**
 * Initializes the 2D diffusive overland simulation state.
 */
export function createInitialOverlandState(grid: OverlandGridDefinition): OverlandSimulationState {
  const numCells = grid.nx * grid.ny;
  const numFacesX = (grid.nx + 1) * grid.ny;
  const numFacesY = grid.nx * (grid.ny + 1);

  const depthM = new Float32Array(numCells);
  const wseM = new Float32Array(numCells);
  for (let c = 0; c < numCells; c++) {
    wseM[c] = grid.bedElevation[c];
  }

  const greenAmptStates: GreenAmptCellState[] = [];
  for (let c = 0; c < numCells; c++) {
    greenAmptStates.push({
      cumulativeInfiltrationM: 1e-6,
      isPonded: false,
      actualInfiltrationRateMPerSec: 0.0,
      netExcessRainfallRateMPerSec: 0.0,
    });
  }

  return {
    timeSec: 0.0,
    depthM,
    wseM,
    qxM2PerSec: new Float32Array(numFacesX),
    qyM2PerSec: new Float32Array(numFacesY),
    greenAmptStates,
    cumulativeRainfallVolumeM3: 0.0,
    cumulativeInfiltratedVolumeM3: 0.0,
    cumulativeOverlandStorageM3: 0.0,
    cumulativeCulvertDischargeM3: 0.0,
    massConservationErrorPct: 0.0,
  };
}

/**
 * Computes the adaptive CFL timestep according to Eq. 1.6.
 */
export function computeOverlandCflTimestep(
  depthM: Float32Array,
  dxM: number,
  dyM: number,
  alphaCfl: number = 0.5,
  maxDtSec: number = 5.0,
  minDtSec: number = 0.05
): number {
  let maxDepth = 0.0;
  for (let i = 0; i < depthM.length; i++) {
    if (depthM[i] > maxDepth) maxDepth = depthM[i];
  }

  if (maxDepth < 1e-4) {
    return maxDtSec;
  }

  const minCellDim = Math.min(dxM, dyM);
  const celerity = Math.sqrt(G * maxDepth);
  const dtCfl = alphaCfl * (minCellDim / Math.max(1e-4, celerity));

  return Math.max(minDtSec, Math.min(maxDtSec, dtCfl));
}

/**
 * Advances the 2D diffusive overland simulation by dtSec.
 * Couples Green-Ampt infiltration, semi-implicit local inertial momentum fluxes,
 * and culvert hydraulics at the embankment crossing.
 */
/**
 * Advances the 2D diffusive overland simulation over the full targetDtSec
 * via adaptive CFL sub-stepping.
 */
export function stepOverlandDiffusiveSimulation(
  grid: OverlandGridDefinition,
  state: OverlandSimulationState,
  rainfallIntensityMmPerHour: number,
  targetDtSec: number
): OverlandSimulationState {
  if (targetDtSec <= 0) return state;

  let current = state;
  let elapsed = 0.0;
  let subSteps = 0;
  const MAX_SUBSTEPS = 1000;

  while (elapsed < targetDtSec - 1e-9 && subSteps < MAX_SUBSTEPS) {
    const remaining = targetDtSec - elapsed;
    const cflDt = computeOverlandCflTimestep(current.depthM, grid.dxM, grid.dyM);
    const dtSub = Math.min(remaining, cflDt);
    current = stepOverlandDiffusiveSubstep(grid, current, rainfallIntensityMmPerHour, dtSub);
    elapsed += dtSub;
    subSteps++;
  }

  return current;
}

/**
 * Advances a single CFL-stable substep dtSec of the 2D diffusive overland solver.
 * Couples Green-Ampt infiltration, semi-implicit local inertial momentum fluxes,
 * positive-depth flux limiting, and culvert hydraulics at the embankment crossing.
 */
function stepOverlandDiffusiveSubstep(
  grid: OverlandGridDefinition,
  state: OverlandSimulationState,
  rainfallIntensityMmPerHour: number,
  dtSec: number
): OverlandSimulationState {
  const { nx, ny, dxM, dyM, bedElevation, manningN, soilParameters, initialMoisture } = grid;
  const numCells = nx * ny;
  const cellArea = dxM * dyM;
  const rainMPerSec = (rainfallIntensityMmPerHour / 1000.0) / 3600.0;
  const rainDepthM = rainMPerSec * dtSec;

  // 1. Advance Green-Ampt infiltration bounded by available water (standing + rainfall)
  const nextGaStates = new Array<GreenAmptCellState>(numCells);
  const availDepthAfterInfil = new Float32Array(numCells);

  let stepRainfallVolumeM3 = 0.0;
  let stepInfiltratedVolumeM3 = 0.0;

  for (let c = 0; c < numCells; c++) {
    const availableSurfaceM = Math.max(0.0, state.depthM[c]) + rainDepthM;
    const gaRes = stepGreenAmptCell(
      state.greenAmptStates[c],
      soilParameters[c],
      initialMoisture[c],
      rainMPerSec,
      dtSec,
      availableSurfaceM
    );
    nextGaStates[c] = gaRes;
    const infilDepthM = Math.min(availableSurfaceM, gaRes.actualInfiltrationRateMPerSec * dtSec);
    availDepthAfterInfil[c] = Math.max(0.0, availableSurfaceM - infilDepthM);

    stepRainfallVolumeM3 += rainDepthM * cellArea;
    stepInfiltratedVolumeM3 += infilDepthM * cellArea;
  }

  // 2. Compute face discharges in X-direction (nx+1 faces per row, ny rows)
  const nextQx = new Float32Array((nx + 1) * ny);
  const hDry = 1e-4; // 0.1 mm wet/dry threshold

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i <= nx; i++) {
      const faceIdx = j * (nx + 1) + i;

      // Boundary faces have zero flux (reflective / closed catchment divide)
      if (i === 0 || i === nx) {
        nextQx[faceIdx] = 0.0;
        continue;
      }

      const leftCell = j * nx + (i - 1);
      const rightCell = j * nx + i;

      const etaL = state.wseM[leftCell];
      const etaR = state.wseM[rightCell];
      const zbL = bedElevation[leftCell];
      const zbR = bedElevation[rightCell];

      const hFlow = Math.max(0.0, Math.max(etaL, etaR) - Math.max(zbL, zbR));

      if (hFlow < hDry) {
        nextQx[faceIdx] = 0.0;
        continue;
      }

      const dEtaDx = (etaR - etaL) / dxM;
      const qxOld = state.qxM2PerSec[faceIdx];
      const avgManning = 0.5 * (manningN[leftCell] + manningN[rightCell]);

      // Eq. 1.4: Semi-implicit face discharge update
      const numerator = qxOld - G * hFlow * dtSec * dEtaDx;
      const hFlowPow = Math.pow(hFlow, 7.0 / 3.0);
      const denominator = 1.0 + (G * dtSec * avgManning * avgManning * Math.abs(qxOld)) / Math.max(1e-5, hFlowPow);

      nextQx[faceIdx] = numerator / denominator;
    }
  }

  // 3. Compute face discharges in Y-direction (nx cols, ny+1 faces per col)
  const nextQy = new Float32Array(nx * (ny + 1));

  for (let j = 0; j <= ny; j++) {
    for (let i = 0; i < nx; i++) {
      const faceIdx = j * nx + i;

      // Boundary faces have zero flux
      if (j === 0 || j === ny) {
        nextQy[faceIdx] = 0.0;
        continue;
      }

      const bottomCell = (j - 1) * nx + i;
      const topCell = j * nx + i;

      const etaB = state.wseM[bottomCell];
      const etaT = state.wseM[topCell];
      const zbB = bedElevation[bottomCell];
      const zbT = bedElevation[topCell];

      const hFlow = Math.max(0.0, Math.max(etaB, etaT) - Math.max(zbB, zbT));

      if (hFlow < hDry) {
        nextQy[faceIdx] = 0.0;
        continue;
      }

      const dEtaDy = (etaT - etaB) / dyM;
      const qyOld = state.qyM2PerSec[faceIdx];
      const avgManning = 0.5 * (manningN[bottomCell] + manningN[topCell]);

      // Eq. 1.4
      const numerator = qyOld - G * hFlow * dtSec * dEtaDy;
      const hFlowPow = Math.pow(hFlow, 7.0 / 3.0);
      const denominator = 1.0 + (G * dtSec * avgManning * avgManning * Math.abs(qyOld)) / Math.max(1e-5, hFlowPow);

      nextQy[faceIdx] = numerator / denominator;
    }
  }

  // 3b. Mass-conserving positive-depth outflow limiter per donor cell
  const outflowScale = new Float32Array(numCells);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const c = j * nx + i;
      const qxWest = nextQx[j * (nx + 1) + i];
      const qxEast = nextQx[j * (nx + 1) + (i + 1)];
      const qySouth = nextQy[j * nx + i];
      const qyNorth = nextQy[(j + 1) * nx + i];

      const outRateDepth =
        (Math.max(0.0, -qxWest) + Math.max(0.0, qxEast)) / dxM +
        (Math.max(0.0, -qySouth) + Math.max(0.0, qyNorth)) / dyM;
      const outDepth = outRateDepth * dtSec;
      const avail = availDepthAfterInfil[c];
      if (outDepth <= 1e-12) {
        outflowScale[c] = 1.0;
      } else if (avail <= 1e-12) {
        outflowScale[c] = 0.0;
      } else {
        outflowScale[c] = Math.min(1.0, avail / outDepth);
      }
    }
  }

  for (let j = 0; j < ny; j++) {
    for (let i = 1; i < nx; i++) {
      const f = j * (nx + 1) + i;
      const q = nextQx[f];
      if (q > 0) nextQx[f] = q * outflowScale[j * nx + (i - 1)];
      else if (q < 0) nextQx[f] = q * outflowScale[j * nx + i];
    }
  }
  for (let j = 1; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const f = j * nx + i;
      const q = nextQy[f];
      if (q > 0) nextQy[f] = q * outflowScale[(j - 1) * nx + i];
      else if (q < 0) nextQy[f] = q * outflowScale[j * nx + i];
    }
  }

  // 4. Update cell depths via 2D Mass Conservation (Eq. 1.5)
  const nextDepth = new Float32Array(numCells);
  const nextWse = new Float32Array(numCells);

  let stepCulvertDischargeM3 = 0.0;

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const c = j * nx + i;

      const qxWest = nextQx[j * (nx + 1) + i];
      const qxEast = nextQx[j * (nx + 1) + (i + 1)];
      const qySouth = nextQy[j * nx + i];
      const qyNorth = nextQy[(j + 1) * nx + i];

      const divQx = (qxEast - qxWest) / dxM;
      const divQy = (qyNorth - qySouth) / dyM;

      let updatedH = Math.max(0.0, availDepthAfterInfil[c] - (divQx + divQy) * dtSec);

      // 5. Culvert withdrawal if culvert sits on this cell (embankment crossing cut)
      if (grid.culvertLocation && grid.culvertLocation.cellIdx === c) {
        const headwaterElev = bedElevation[c] + updatedH;
        const culvertQ = solveCulvertDischargeForHeadwater(
          grid.culvertLocation.culvert,
          headwaterElev,
          grid.culvertLocation.tailwaterDepthM ?? 0.3
        );
        const actualCulvertDepth = Math.min(updatedH, (culvertQ * dtSec) / cellArea);
        updatedH -= actualCulvertDepth;
        stepCulvertDischargeM3 += actualCulvertDepth * cellArea;
      }

      nextDepth[c] = updatedH;
      nextWse[c] = bedElevation[c] + updatedH;
    }
  }

  // 6. Global Mass Conservation Audit
  let totalOverlandStorageM3 = 0.0;
  for (let c = 0; c < numCells; c++) {
    totalOverlandStorageM3 += nextDepth[c] * cellArea;
  }

  const totalRainfallM3 = state.cumulativeRainfallVolumeM3 + stepRainfallVolumeM3;
  const totalInfilM3 = state.cumulativeInfiltratedVolumeM3 + stepInfiltratedVolumeM3;
  const totalCulvertM3 = state.cumulativeCulvertDischargeM3 + stepCulvertDischargeM3;

  const expectedStorageM3 = Math.max(0.0, totalRainfallM3 - totalInfilM3 - totalCulvertM3);
  const errorPct = totalRainfallM3 > 1e-3
    ? (Math.abs(totalOverlandStorageM3 - expectedStorageM3) / totalRainfallM3) * 100.0
    : 0.0;

  return {
    timeSec: state.timeSec + dtSec,
    depthM: nextDepth,
    wseM: nextWse,
    qxM2PerSec: nextQx,
    qyM2PerSec: nextQy,
    greenAmptStates: nextGaStates,
    cumulativeRainfallVolumeM3: totalRainfallM3,
    cumulativeInfiltratedVolumeM3: totalInfilM3,
    cumulativeOverlandStorageM3: totalOverlandStorageM3,
    cumulativeCulvertDischargeM3: totalCulvertM3,
    massConservationErrorPct: errorPct,
  };
}
