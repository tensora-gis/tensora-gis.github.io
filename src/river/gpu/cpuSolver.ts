/**
 * Reference CPU 2D Finite-Volume Shallow-Water + RANS + Sediment Solver
 *
 * Implements:
 * 1. Audusse et al. (2004) well-balanced hydrostatic reconstruction (preserves C-property)
 * 2. HLL approximate Riemann solver across arbitrary quad mesh cell faces
 * 3. Semi-implicit Manning friction integration to prevent velocity oscillations in shallow water
 * 4. Wet-dry bed tracking with positive depth preservation (H_dry = 0.001 m)
 * 5. Direct coupling with depth-averaged RANS turbulence (Mixing length, k-eps, k-omega SST)
 * 6. Direct coupling with 6 hydraulic structure formulations
 * 7. Direct coupling with sediment transport & Exner bed morphodynamics
 */

import {
  RiverGridMesh,
  HydrodynamicsState,
  RiverBoundaryConditions,
} from '../types/riverReach';
import {
  TurbulenceParameters,
  TurbulenceState,
  DEFAULT_TURBULENCE_PARAMETERS,
} from '../types/turbulence';
import {
  SedimentParameters,
  SedimentState,
} from '../types/sediment';
import { RiverHydraulicStructure } from '../structures/structureTypes';
import {
  computeStructureFluxModifier,
  evaluateStructureInteraction,
} from '../structures/structureFlux';
import { stepTurbulenceModel } from '../turbulence/turbulenceModels';
import { stepSedimentTransport } from '../sediment/sedimentTransport';

const G = 9.81;
const H_DRY = 0.001; // 1 mm dry threshold

export interface CpuSolverContext {
  mesh: RiverGridMesh;
  hydro: HydrodynamicsState;
  turb: TurbulenceState;
  sed: SedimentState;
  boundaries: RiverBoundaryConditions;
  structures: RiverHydraulicStructure[];
  turbParams: TurbulenceParameters;
  sedParams: SedimentParameters;
  stepCount: number;
  lastStepInflowVolM3?: number;
  lastStepOutflowVolM3?: number;
  lastStepSourceVolM3?: number;
}

/**
 * Shared solid obstacle mask builder for CPU/GPU parity
 */
export function buildStructureSolidMask(
  numCells: number,
  structures?: RiverHydraulicStructure[]
): Uint8Array {
  const solidMask = new Uint8Array(numCells);
  if (!structures || structures.length === 0) return solidMask;

  for (const s of structures) {
    if (!s.enabled || !s.cellIndices) continue;
    const isSolid =
      (s as any).solidMasking === true ||
      (s.type === 'obstacle' && (s as any).solidMasking !== false) ||
      (s.type === 'circle' && (s as any).solidMasking !== false) ||
      (s.type === 'bridge-pier' && (s as any).solidMasking !== false) ||
      (s.type === 'spurdike' &&
        (s as any).solidMasking !== false &&
        (s.permeability === undefined || s.permeability < 0.2)) ||
      ((s.type === 'polygon' ||
        s.type === 'rectangle' ||
        s.type === 'line' ||
        s.type === 'polyline' ||
        s.type === 'levee' ||
        s.type === 'custom-deflector' ||
        s.type === 'gate' ||
        s.type === 'weir') &&
        Boolean((s as any).solidMasking));
    if (isSolid) {
      for (const idx of s.cellIndices) {
        if (idx >= 0 && idx < numCells) solidMask[idx] = 1;
      }
    }
  }
  return solidMask;
}

/**
 * Evaluates time-varying upstream inflow discharge from hydrograph or constant Q
 */
export function interpolateUpstreamDischarge(
  boundaries: RiverBoundaryConditions,
  timeSec: number
): number {
  if (
    boundaries.upstreamType === 'hydrograph' &&
    boundaries.upstreamHydrograph &&
    boundaries.upstreamHydrograph.length > 0
  ) {
    const pts = boundaries.upstreamHydrograph;
    if (pts.length === 1 || timeSec <= pts[0].timeSec) {
      return Math.max(0.0, pts[0].dischargeM3s || 0.0);
    }
    const last = pts[pts.length - 1];
    if (timeSec >= last.timeSec) {
      return Math.max(0.0, last.dischargeM3s || 0.0);
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      if (timeSec >= p0.timeSec && timeSec <= p1.timeSec) {
        const dt = Math.max(1e-9, p1.timeSec - p0.timeSec);
        const frac = (timeSec - p0.timeSec) / dt;
        return Math.max(0.0, p0.dischargeM3s + frac * (p1.dischargeM3s - p0.dischargeM3s));
      }
    }
  }
  return Math.max(0.0, boundaries.upstreamDischargeM3s || 0.0);
}

/**
 * Computes actual open inlet width across upstream boundary cells (i === 0)
 * and parabolic-profile normalization denominator so integrated Q_in matches Q exactly.
 */
export function computeUpstreamInletMetrics(
  mesh: RiverGridMesh,
  solidMask?: Uint8Array
): { inletWidthM: number; parabolicNormDenomM: number } {
  const ny = Math.max(1, mesh.ny);
  let inletWidthM = 0.0;
  let parabolicNormDenomM = 0.0;

  for (let j = 0; j < ny; j++) {
    const cell = mesh.cells[j];
    if (!cell || (solidMask && solidMask[j] === 1)) continue;
    const faceLen = cell.faceLengths[3] ?? Math.sqrt(cell.areaM2);
    const eta = (j + 0.5) / ny;
    const rawProf = Math.max(0.05, 1.5 * 4.0 * eta * (1.0 - eta));
    inletWidthM += faceLen;
    parabolicNormDenomM += rawProf * faceLen;
  }

  if (inletWidthM <= 0) {
    const fallbackW = Math.max(5.0, mesh.meanWidthM || 20.0);
    return { inletWidthM: fallbackW, parabolicNormDenomM: fallbackW };
  }
  return {
    inletWidthM,
    parabolicNormDenomM: parabolicNormDenomM > 0 ? parabolicNormDenomM : inletWidthM,
  };
}

export function createInitialHydroState(
  mesh: RiverGridMesh,
  boundaries: RiverBoundaryConditions,
  structures?: RiverHydraulicStructure[]
): HydrodynamicsState {
  const numCells = mesh.cells.length;
  const depth = new Float32Array(numCells);
  const wse = new Float32Array(numCells);
  const u = new Float32Array(numCells);
  const v = new Float32Array(numCells);
  const velocityMag = new Float32Array(numCells);
  const froude = new Float32Array(numCells);
  const shearStress = new Float32Array(numCells);
  const isWet = new Uint8Array(numCells);

  const solidMask = buildStructureSolidMask(numCells, structures);
  const initH = Math.max(0.01, boundaries.initialWaterDepthM || 1.0);
  const qIn = interpolateUpstreamDischarge(boundaries, 0);
  const { parabolicNormDenomM } = computeUpstreamInletMetrics(mesh, solidMask);
  const ny = Math.max(1, mesh.ny);

  for (let c = 0; c < numCells; c++) {
    const cell = mesh.cells[c];
    if (solidMask[c] === 1) {
      depth[c] = 0.0;
      wse[c] = cell.bedElevation;
      u[c] = 0.0;
      v[c] = 0.0;
      velocityMag[c] = 0.0;
      froude[c] = 0.0;
      shearStress[c] = 0.0;
      isWet[c] = 0;
      continue;
    }

    depth[c] = initH;
    wse[c] = cell.bedElevation + initH;

    if (qIn > 0) {
      // Normalized parabolic velocity profile across channel width
      const eta = (cell.j + 0.5) / ny;
      const prof = Math.max(0.05, 1.5 * 4.0 * eta * (1.0 - eta));

      // Streamwise unit tangent vector
      let dirX = 1.0;
      let dirY = 0.0;
      const nextStreamwise = (cell.i + 1) * ny + cell.j;
      if (cell.i + 1 < mesh.nx && mesh.cells[nextStreamwise]) {
        const dX = mesh.cells[nextStreamwise].centerX - cell.centerX;
        const dY = mesh.cells[nextStreamwise].centerY - cell.centerY;
        const len = Math.hypot(dX, dY);
        if (len > 1e-4) {
          dirX = dX / len;
          dirY = dY / len;
        }
      } else if (cell.i > 0) {
        const prevStreamwise = (cell.i - 1) * ny + cell.j;
        if (mesh.cells[prevStreamwise]) {
          const dX = cell.centerX - mesh.cells[prevStreamwise].centerX;
          const dY = cell.centerY - mesh.cells[prevStreamwise].centerY;
          const len = Math.hypot(dX, dY);
          if (len > 1e-4) {
            dirX = dX / len;
            dirY = dY / len;
          }
        }
      }

      const qUnit = qIn * (prof / parabolicNormDenomM);
      const cellVel = Math.min(8.0, qUnit / initH);
      u[c] = cellVel * dirX;
      v[c] = cellVel * dirY;
      velocityMag[c] = cellVel;
      froude[c] = cellVel / Math.sqrt(G * initH);
      shearStress[c] =
        (1000.0 * G * cell.manningN * cell.manningN * cellVel * cellVel) /
        Math.max(Math.cbrt(initH), 0.05);
    } else {
      u[c] = 0.0;
      v[c] = 0.0;
      velocityMag[c] = 0.0;
      froude[c] = 0.0;
      shearStress[c] = 0.0;
    }
    isWet[c] = 1;
  }

  return {
    timeSec: 0,
    stepCount: 0,
    depth,
    wse,
    u,
    v,
    velocityMag,
    froude,
    shearStress,
    isWet,
  };
}

/**
 * Compute Courant-Friedrichs-Lewy (CFL) stable time step
 */
export function computeStableTimeStep(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  cfl: number = 0.5,
  maxDt: number = 1.0
): number {
  let minDt = maxDt;

  for (let c = 0; c < mesh.cells.length; c++) {
    const h = hydro.depth[c];
    if (h <= H_DRY) continue;

    const cell = mesh.cells[c];
    const vel = hydro.velocityMag[c];
    const waveSpeed = Math.sqrt(G * h);
    const maxSpeed = vel + waveSpeed;

    const maxFaceLen =
      cell.faceLengths && cell.faceLengths.length > 0
        ? Math.max(...cell.faceLengths)
        : Math.sqrt(cell.areaM2);
    const charLength = Math.min(Math.sqrt(cell.areaM2), cell.areaM2 / Math.max(1.0, maxFaceLen));
    const dtCell = (cfl * charLength) / Math.max(maxSpeed, 0.1);
    if (dtCell < minDt) {
      minDt = dtCell;
    }
  }

  return Math.max(0.01, Math.min(minDt, maxDt));
}

/**
 * Minmod TVD slope limiter (Eq. 4.2)
 * minmod(a, b) = 0.5 * (sgn(a) + sgn(b)) * min(|a|, |b|)
 */
export function minmod(a: number, b: number): number {
  if (a * b <= 0.0) return 0.0;
  const s = a > 0 ? 1.0 : -1.0;
  return s * Math.min(Math.abs(a), Math.abs(b));
}

export function vanLeer(a: number, b: number): number {
  if (a * b <= 0.0) return 0.0;
  return (2.0 * a * b) / (a + b);
}

/**
 * 2nd-Order MUSCL-Hancock Piecewise Linear Space-Time Face State Reconstruction
 *
 * Implements:
 * 1. Piecewise linear gradients with TVD Minmod limiter across curvilinear quad cells
 * 2. Audusse well-balanced reconstruction on free-surface elevation eta = h + z_b
 * 3. Half-step Hancock predictor at cell centroids
 * 4. Preserves exact lake-at-rest C-property (< 10^-7 m/s spurious velocities)
 */
export function reconstructMusclFaceStates(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  dtSec: number,
  solidMask?: Uint8Array
): {
  faceHL: Float32Array;
  faceUL: Float32Array;
  faceVL: Float32Array;
  faceEtaL: Float32Array;
} {
  const numCells = mesh.cells.length;
  const faceHL = new Float32Array(numCells * 4);
  const faceUL = new Float32Array(numCells * 4);
  const faceVL = new Float32Array(numCells * 4);
  const faceEtaL = new Float32Array(numCells * 4);

  const halfDt = 0.5 * dtSec;

  for (let c = 0; c < numCells; c++) {
    const cell = mesh.cells[c];
    const hC = hydro.depth[c];
    const zC = cell.bedElevation;
    const etaC = hC + zC;
    const uC = hydro.u[c];
    const vC = hydro.v[c];

    if (hC <= H_DRY || (solidMask && solidMask[c] === 1)) {
      for (let f = 0; f < 4; f++) {
        const baseIdx = c * 4 + f;
        faceHL[baseIdx] = hC;
        faceUL[baseIdx] = uC;
        faceVL[baseIdx] = vC;
        faceEtaL[baseIdx] = etaC;
      }
      continue;
    }

    const nbr0 = cell.neighbors[0]; // -eta (right bank / transverse)
    const nbr1 = cell.neighbors[1]; // +xi  (downstream)
    const nbr2 = cell.neighbors[2]; // +eta (left bank / transverse)
    const nbr3 = cell.neighbors[3]; // -xi  (upstream)

    const isWetFluid = (idx: number) =>
      idx >= 0 && hydro.depth[idx] > H_DRY && !(solidMask && solidMask[idx] === 1);

    // 1. Directional metric derivatives [units/m] along local xi (3 -> 1)
    let dEtaBack = 0.0;
    let dEtaFwd = 0.0;
    let dHBack = 0.0;
    let dHFwd = 0.0;
    let dUBack = 0.0;
    let dUFwd = 0.0;
    let dVBack = 0.0;
    let dVFwd = 0.0;
    let xiVecX = 0.0;
    let xiVecY = 0.0;

    if (isWetFluid(nbr3)) {
      const nCell = mesh.cells[nbr3];
      const dx = cell.centerX - nCell.centerX;
      const dy = cell.centerY - nCell.centerY;
      const ds = Math.max(0.25, Math.hypot(dx, dy));
      const hN = hydro.depth[nbr3];
      const etaN = hN + nCell.bedElevation;
      dEtaBack = (etaC - etaN) / ds;
      dHBack = (hC - hN) / ds;
      dUBack = (uC - hydro.u[nbr3]) / ds;
      dVBack = (vC - hydro.v[nbr3]) / ds;
      xiVecX += dx / ds;
      xiVecY += dy / ds;
    }
    if (isWetFluid(nbr1)) {
      const nCell = mesh.cells[nbr1];
      const dx = nCell.centerX - cell.centerX;
      const dy = nCell.centerY - cell.centerY;
      const ds = Math.max(0.25, Math.hypot(dx, dy));
      const hN = hydro.depth[nbr1];
      const etaN = hN + nCell.bedElevation;
      dEtaFwd = (etaN - etaC) / ds;
      dHFwd = (hN - hC) / ds;
      dUFwd = (hydro.u[nbr1] - uC) / ds;
      dVFwd = (hydro.v[nbr1] - vC) / ds;
      xiVecX += dx / ds;
      xiVecY += dy / ds;
    }

    const dEta_dXi = minmod(dEtaBack, dEtaFwd);
    const dH_dXi = minmod(dHBack, dHFwd);
    const dU_dXi = minmod(dUBack, dUFwd);
    const dV_dXi = minmod(dVBack, dVFwd);

    // 2. Directional metric derivatives [units/m] along local eta (0 -> 2)
    let dEtaLeft = 0.0;
    let dEtaRight = 0.0;
    let dHLeft = 0.0;
    let dHRight = 0.0;
    let dULeft = 0.0;
    let dURight = 0.0;
    let dVLeft = 0.0;
    let dVRight = 0.0;
    let etaVecX = 0.0;
    let etaVecY = 0.0;

    if (isWetFluid(nbr0)) {
      const nCell = mesh.cells[nbr0];
      const dx = cell.centerX - nCell.centerX;
      const dy = cell.centerY - nCell.centerY;
      const ds = Math.max(0.25, Math.hypot(dx, dy));
      const hN = hydro.depth[nbr0];
      const etaN = hN + nCell.bedElevation;
      dEtaLeft = (etaC - etaN) / ds;
      dHLeft = (hC - hN) / ds;
      dULeft = (uC - hydro.u[nbr0]) / ds;
      dVLeft = (vC - hydro.v[nbr0]) / ds;
      etaVecX += dx / ds;
      etaVecY += dy / ds;
    }
    if (isWetFluid(nbr2)) {
      const nCell = mesh.cells[nbr2];
      const dx = nCell.centerX - cell.centerX;
      const dy = nCell.centerY - cell.centerY;
      const ds = Math.max(0.25, Math.hypot(dx, dy));
      const hN = hydro.depth[nbr2];
      const etaN = hN + nCell.bedElevation;
      dEtaRight = (etaN - etaC) / ds;
      dHRight = (hN - hC) / ds;
      dURight = (hydro.u[nbr2] - uC) / ds;
      dVRight = (hydro.v[nbr2] - vC) / ds;
      etaVecX += dx / ds;
      etaVecY += dy / ds;
    }

    const dEta_dEta = minmod(dEtaLeft, dEtaRight);
    const dH_dEta = minmod(dHLeft, dHRight);
    const dU_dEta = minmod(dULeft, dURight);
    const dV_dEta = minmod(dVLeft, dVRight);

    // 3. Transform local curvilinear (d/dXi, d/dEta) into global Cartesian (d/dx, d/dy)
    const xiLen = Math.hypot(xiVecX, xiVecY);
    const etaLen = Math.hypot(etaVecX, etaVecY);
    let eXiX = xiLen > 1e-6 ? xiVecX / xiLen : (cell.faceNormals[1]?.[0] ?? 1.0);
    let eXiY = xiLen > 1e-6 ? xiVecY / xiLen : (cell.faceNormals[1]?.[1] ?? 0.0);
    let eEtaX = etaLen > 1e-6 ? etaVecX / etaLen : (cell.faceNormals[2]?.[0] ?? 0.0);
    let eEtaY = etaLen > 1e-6 ? etaVecY / etaLen : (cell.faceNormals[2]?.[1] ?? 1.0);

    const det = eXiX * eEtaY - eXiY * eEtaX;
    let dEtaX = 0.0;
    let dEtaY = 0.0;
    let dHX = 0.0;
    let dHY = 0.0;
    let dUX = 0.0;
    let dUY = 0.0;
    let dVX = 0.0;
    let dVY = 0.0;

    if (Math.abs(det) > 1e-4) {
      const invDet = 1.0 / det;
      dEtaX = invDet * (eEtaY * dEta_dXi - eXiY * dEta_dEta);
      dEtaY = invDet * (-eEtaX * dEta_dXi + eXiX * dEta_dEta);
      dHX = invDet * (eEtaY * dH_dXi - eXiY * dH_dEta);
      dHY = invDet * (-eEtaX * dH_dXi + eXiX * dH_dEta);
      dUX = invDet * (eEtaY * dU_dXi - eXiY * dU_dEta);
      dUY = invDet * (-eEtaX * dU_dXi + eXiX * dU_dEta);
      dVX = invDet * (eEtaY * dV_dXi - eXiY * dV_dEta);
      dVY = invDet * (-eEtaX * dV_dXi + eXiX * dV_dEta);
    }

    // 4. Full 2D Hancock half-step centroid predictor (preserving lake-at-rest C-property)
    const etaPred = etaC - halfDt * (hC * (dUX + dVY) + uC * dHX + vC * dHY);
    const uPred = uC - halfDt * (uC * dUX + vC * dUY + G * dEtaX);
    const vPred = vC - halfDt * (uC * dVX + vC * dVY + G * dEtaY);

    // 5. Extrapolate to each face using true physical metric half-width [m]
    for (let f = 0; f < 4; f++) {
      const baseIdx = c * 4 + f;
      const nbr = cell.neighbors[f];
      if (!isWetFluid(nbr)) {
        // Fallback to well-balanced 1st-order state at domain boundaries & wet-dry fronts
        faceHL[baseIdx] = hC;
        faceUL[baseIdx] = uC;
        faceVL[baseIdx] = vC;
        faceEtaL[baseIdx] = etaC;
        continue;
      }

      const [nx, ny] = cell.faceNormals[f];
      const fLen = Math.max(0.25, cell.faceLengths[f] ?? Math.sqrt(cell.areaM2));
      const nbrCell = mesh.cells[nbr];
      const centroidDist = Math.max(0.25, Math.hypot(nbrCell.centerX - cell.centerX, nbrCell.centerY - cell.centerY));
      const halfDist = Math.min(0.5 * (cell.areaM2 / fLen), 0.5 * centroidDist);
      const dfx = halfDist * nx;
      const dfy = halfDist * ny;

      const etaFace = etaPred + dEtaX * dfx + dEtaY * dfy;
      const hFace = Math.max(0.0, etaFace - zC);
      if (hFace <= H_DRY) {
        faceHL[baseIdx] = 0.0;
        faceUL[baseIdx] = 0.0;
        faceVL[baseIdx] = 0.0;
        faceEtaL[baseIdx] = zC;
      } else {
        faceHL[baseIdx] = hFace;
        faceUL[baseIdx] = uPred + dUX * dfx + dUY * dfy;
        faceVL[baseIdx] = vPred + dVX * dfx + dVY * dfy;
        faceEtaL[baseIdx] = etaFace;
      }
    }
  }

  return { faceHL, faceUL, faceVL, faceEtaL };
}

/**
 * GPU Local Time-Stepping (LTS) Tier Evaluation (Eq. 4.3)
 */
export function computeCellLtsTiers(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  cfl: number = 0.5,
  minDtParam?: number,
  maxTier: number = 3
): { cellTiers: Uint8Array; tierCounts: number[]; minDtSec: number; maxDtSec: number } {
  const numCells = mesh.cells.length;
  const cellTiers = new Uint8Array(numCells);
  const tierCounts = new Array<number>(maxTier + 1).fill(0);

  let minDt = minDtParam || 1.0;
  let maxDt = 0.0;

  for (let c = 0; c < numCells; c++) {
    const h = hydro.depth[c];
    if (h <= H_DRY) continue;
    const cell = mesh.cells[c];
    const vel = hydro.velocityMag[c];
    const celerity = Math.sqrt(G * h);
    const charLen = Math.sqrt(cell.areaM2);
    const dtStable = (cfl * charLen) / Math.max(0.1, vel + celerity);

    if (dtStable < minDt) minDt = dtStable;
    if (dtStable > maxDt) maxDt = dtStable;
  }

  minDt = Math.max(0.005, minDt);
  maxDt = Math.max(minDt, maxDt);

  for (let c = 0; c < numCells; c++) {
    const h = hydro.depth[c];
    if (h <= H_DRY) {
      cellTiers[c] = maxTier;
      tierCounts[maxTier]++;
      continue;
    }

    const cell = mesh.cells[c];
    const vel = hydro.velocityMag[c];
    const celerity = Math.sqrt(G * h);
    const charLen = Math.sqrt(cell.areaM2);
    const dtStable = (cfl * charLen) / Math.max(0.1, vel + celerity);

    const ratio = dtStable / minDt;
    let k = 0;
    let curRatio = ratio;
    while (curRatio >= 2.0 && k < maxTier) {
      curRatio *= 0.5;
      k++;
    }

    cellTiers[c] = k;
    tierCounts[k]++;
  }

  return { cellTiers, tierCounts, minDtSec: minDt, maxDtSec: maxDt };
}

/**
 * Weakly Dispersive Non-Hydrostatic Dynamic Pressure Poisson Solve (Eq. 4.4)
 * Solves: div(h grad q) - (4 / h) q = (rho / dt) * div(h u*)
 * Velocity correction: u^{n+1} = u* - (dt / rho) * grad(q)
 */
export function applyNonHydrostaticPressureCorrection(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  dtSec: number,
  rhoWater: number = 1000.0,
  maxIter: number = 25,
  solidMask?: Uint8Array
): { maxDynamicPressurePa: number; meanCorrectionMs: number } {
  const numCells = mesh.cells.length;
  const qDynamic = new Float32Array(numCells);
  const rhsSource = new Float32Array(numCells);
  const safeDt = Math.max(1e-4, dtSec);

  for (let c = 0; c < numCells; c++) {
    const cell = mesh.cells[c];
    const hC = hydro.depth[c];
    if (hC <= 0.005 || (solidMask && solidMask[c] === 1)) continue;

    let divHu = 0.0;
    const numFaces = cell.neighbors.length;

    for (let f = 0; f < numFaces; f++) {
      const nbr = cell.neighbors[f];
      const length = cell.faceLengths[f];
      const [nx, ny] = cell.faceNormals[f];

      let uFace = hydro.u[c];
      let vFace = hydro.v[c];
      let hFace = hC;

      if (nbr >= 0 && hydro.depth[nbr] > 0.005 && !(solidMask && solidMask[nbr] === 1)) {
        uFace = 0.5 * (hydro.u[c] + hydro.u[nbr]);
        vFace = 0.5 * (hydro.v[c] + hydro.v[nbr]);
        hFace = 0.5 * (hC + hydro.depth[nbr]);
      } else if (
        nbr === -1 ||
        nbr === -2 ||
        (f === 3 && cell.isBoundary === 'upstream') ||
        (f === 1 && cell.isBoundary === 'downstream')
      ) {
        // Open inlet/outlet: free outflow velocity continuity
        uFace = hydro.u[c];
        vFace = hydro.v[c];
        hFace = hC;
      } else {
        // Impermeable bank wall or solid obstacle: zero normal velocity
        const vn = uFace * nx + vFace * ny;
        uFace -= vn * nx;
        vFace -= vn * ny;
      }

      divHu += hFace * (uFace * nx + vFace * ny) * length;
    }

    rhsSource[c] = (rhoWater / safeDt) * (divHu / cell.areaM2);
  }

  const omega = 0.9;
  for (let iter = 0; iter < maxIter; iter++) {
    let maxDelta = 0.0;
    for (let c = 0; c < numCells; c++) {
      const cell = mesh.cells[c];
      const hC = hydro.depth[c];
      if (hC <= 0.005 || (solidMask && solidMask[c] === 1)) continue;

      let diagCoeff = -4.0 / Math.max(0.05, hC);
      let offDiagSum = 0.0;

      const numFaces = cell.neighbors.length;
      for (let f = 0; f < numFaces; f++) {
        const nbr = cell.neighbors[f];
        const length = cell.faceLengths[f];
        if (nbr >= 0 && hydro.depth[nbr] > 0.005 && !(solidMask && solidMask[nbr] === 1)) {
          const nbrCell = mesh.cells[nbr];
          const dist = Math.max(0.25, Math.hypot(nbrCell.centerX - cell.centerX, nbrCell.centerY - cell.centerY));
          const hFace = 0.5 * (hC + hydro.depth[nbr]);
          const lapCoeff = (hFace * length) / (dist * cell.areaM2);
          diagCoeff -= lapCoeff;
          offDiagSum += lapCoeff * qDynamic[nbr];
        } else if (
          nbr === -1 ||
          nbr === -2 ||
          (f === 3 && cell.isBoundary === 'upstream') ||
          (f === 1 && cell.isBoundary === 'downstream')
        ) {
          // Open boundary Dirichlet q = 0 (hydrostatic dynamic pressure relief)
          const dOpen = Math.max(0.25, 0.5 * (cell.areaM2 / Math.max(length, 0.1)));
          const lapOpen = (hC * length) / (dOpen * cell.areaM2);
          diagCoeff -= lapOpen;
        }
      }

      const qOld = qDynamic[c];
      const qTarget = (rhsSource[c] - offDiagSum) / diagCoeff;
      const qNew = (1.0 - omega) * qOld + omega * qTarget;
      qDynamic[c] = qNew;
      const d = Math.abs(qNew - qOld);
      if (d > maxDelta) maxDelta = d;
    }
    if (maxDelta < 1e-4) break;
  }

  let maxQ = 0.0;
  let totalCorr = 0.0;
  let wetCount = 0;

  for (let c = 0; c < numCells; c++) {
    const cell = mesh.cells[c];
    const hC = hydro.depth[c];
    if (hC <= 0.005 || (solidMask && solidMask[c] === 1)) continue;

    const qC = qDynamic[c];
    if (Math.abs(qC) > maxQ) maxQ = Math.abs(qC);

    let gradQx = 0.0;
    let gradQy = 0.0;
    const numFaces = cell.neighbors.length;

    for (let f = 0; f < numFaces; f++) {
      const nbr = cell.neighbors[f];
      const length = cell.faceLengths[f];
      const [nx, ny] = cell.faceNormals[f];

      let qFace = qC;
      if (nbr >= 0 && hydro.depth[nbr] > 0.005 && !(solidMask && solidMask[nbr] === 1)) {
        qFace = 0.5 * (qC + qDynamic[nbr]);
      } else if (
        nbr === -1 ||
        nbr === -2 ||
        (f === 3 && cell.isBoundary === 'upstream') ||
        (f === 1 && cell.isBoundary === 'downstream')
      ) {
        qFace = 0.0;
      }

      gradQx += qFace * nx * length;
      gradQy += qFace * ny * length;
    }

    gradQx /= cell.areaM2;
    gradQy /= cell.areaM2;

    const corrCoeff = safeDt / rhoWater;
    const du = -corrCoeff * gradQx;
    const dv = -corrCoeff * gradQy;

    hydro.u[c] += du;
    hydro.v[c] += dv;
    const velMag = Math.hypot(hydro.u[c], hydro.v[c]);
    hydro.velocityMag[c] = velMag;
    hydro.froude[c] = velMag / Math.sqrt(G * hC);
    hydro.shearStress[c] =
      (1000.0 * G * cell.manningN * cell.manningN * velMag * velMag) /
      Math.max(Math.cbrt(hC), 0.05);

    totalCorr += Math.hypot(du, dv);
    wetCount++;
  }

  hydro.dynamicPressure = qDynamic;

  return {
    maxDynamicPressurePa: maxQ,
    meanCorrectionMs: wetCount > 0 ? totalCorr / wetCount : 0.0,
  };
}

/**
 * Exact HLLC Riemann Solver with Audusse Hydrostatic Bed Reconstruction
 *
 * Implements:
 * 1. Audusse et al. (2004) well-balanced hydrostatic bed reconstruction at interface
 * 2. Exact 4-state HLLC Riemann wave structure (sL, sStar, sR) preserving contact
 *    discontinuities and tangential shear momentum without excessive numerical diffusion
 * 3. Exact Roe-averaged and gravitational wave speeds (cL = sqrt(g*hL), cR = sqrt(g*hR))
 * 4. Preserves the exact lake-at-rest C-property (zero spurious velocities over irregular bathymetry)
 */
export function computeHllcFlux(
  hL: number,
  uL: number,
  vL: number,
  zL: number,
  hR: number,
  uR: number,
  vR: number,
  zR: number,
  nx: number,
  ny: number
): { fluxH: number; fluxHu: number; fluxHv: number } {
  // 1. Audusse Hydrostatic Reconstruction at interface
  const zMax = Math.max(zL, zR);
  const etaL = hL + zL;
  const etaR = hR + zR;

  const hStarL = Math.max(0.0, etaL - zMax);
  const hStarR = Math.max(0.0, etaR - zMax);

  // If both sides are dry after reconstruction
  if (hStarL <= H_DRY && hStarR <= H_DRY) {
    return { fluxH: 0, fluxHu: 0, fluxHv: 0 };
  }

  // Project velocities onto face normal (vn) and tangential (vt)
  const vnL = uL * nx + vL * ny;
  const vtL = -uL * ny + vL * nx;

  const vnR = uR * nx + vR * ny;
  const vtR = -uR * ny + vR * nx;

  // Wave speeds sL and sR with exact dry-bed rarefaction celerity (Ritter) & Roe averaging
  const cL = Math.sqrt(G * hStarL);
  const cR = Math.sqrt(G * hStarR);

  let sL: number;
  let sR: number;
  if (hStarL <= H_DRY) {
    sL = vnR - 2.0 * cR;
    sR = vnR + cR;
  } else if (hStarR <= H_DRY) {
    sL = vnL - cL;
    sR = vnL + 2.0 * cL;
  } else {
    const sqrtHL = Math.sqrt(Math.max(0, hStarL));
    const sqrtHR = Math.sqrt(Math.max(0, hStarR));
    const denomRoe = sqrtHL + sqrtHR + 1e-12;
    const uRoe = (sqrtHL * vnL + sqrtHR * vnR) / denomRoe;
    const cRoe = Math.sqrt(0.5 * G * (hStarL + hStarR));
    sL = Math.min(vnL - cL, uRoe - cRoe);
    sR = Math.max(vnR + cR, uRoe + cRoe);
  }

  // Toro (2001) exact shallow water contact middle wave speed S*
  let sStar = 0.5 * (sL + sR);
  const denomStar = hStarR * (sR - vnR) - hStarL * (sL - vnL);
  if (Math.abs(denomStar) > 1e-6) {
    const numStar =
      hStarR * vnR * (sR - vnR) - hStarL * vnL * (sL - vnL) + 0.5 * G * (hStarL * hStarL - hStarR * hStarR);
    sStar = numStar / denomStar;
  }

  // Normal flux vectors [h*vn, h*vn^2 + 0.5*g*h^2, h*vn*vt]
  const fluxNormL_h = hStarL * vnL;
  const fluxNormL_u = hStarL * vnL * vnL + 0.5 * G * hStarL * hStarL;
  const fluxNormL_v = hStarL * vnL * vtL;

  const fluxNormR_h = hStarR * vnR;
  const fluxNormR_u = hStarR * vnR * vnR + 0.5 * G * hStarR * hStarR;
  const fluxNormR_v = hStarR * vnR * vtR;

  let fNormH: number;
  let fNormU: number;
  let fNormV: number;

  if (sL >= 0.0) {
    // Supersonic flow to the right
    fNormH = fluxNormL_h;
    fNormU = fluxNormL_u;
    fNormV = fluxNormL_v;
  } else if (sR <= 0.0) {
    // Supersonic flow to the left
    fNormH = fluxNormR_h;
    fNormU = fluxNormR_u;
    fNormV = fluxNormR_v;
  } else if (sStar >= 0.0) {
    // Star-Left region (sL < 0 <= sStar)
    const factorL = (sL - vnL) / (sL - sStar + (sL === sStar ? 1e-12 : 0));
    const hStarLRegion = Math.max(0.0, hStarL * factorL);
    fNormH = fluxNormL_h + sL * (hStarLRegion - hStarL);
    fNormU = fluxNormL_u + sL * (hStarLRegion * sStar - hStarL * vnL);
    fNormV = fluxNormL_v + sL * (hStarLRegion * vtL - hStarL * vtL);
  } else {
    // Star-Right region (sStar < 0 <= sR)
    const factorR = (sR - vnR) / (sR - sStar + (sR === sStar ? 1e-12 : 0));
    const hStarRRegion = Math.max(0.0, hStarR * factorR);
    fNormH = fluxNormR_h + sR * (hStarRRegion - hStarR);
    fNormU = fluxNormR_u + sR * (hStarRRegion * sStar - hStarR * vnR);
    fNormV = fluxNormR_v + sR * (hStarRRegion * vtR - hStarR * vtR);
  }

  // Rotate back to Cartesian coordinates (x, y)
  const fluxHu = fNormU * nx - fNormV * ny;
  const fluxHv = fNormU * ny + fNormV * nx;

  return {
    fluxH: fNormH,
    fluxHu,
    fluxHv,
  };
}

const computeHllFlux = computeHllcFlux;

function reflectWallVelocity(uL: number, vL: number, nx: number, ny: number): [number, number] {
  const vnL = uL * nx + vL * ny;
  const vtL = -uL * ny + vL * nx;
  return [(-vnL) * nx - vtL * ny, (-vnL) * ny + vtL * nx];
}

/**
 * Advance the CPU 2D Shallow Water Solver by dtSec
 */
export function stepCpuSolver(ctx: CpuSolverContext, dtSec: number): void {
  const { mesh, hydro, boundaries, structures, turbParams, sedParams } = ctx;
  const numCells = mesh.cells.length;

  const nextH = new Float32Array(numCells);
  const nextHu = new Float32Array(numCells);
  const nextHv = new Float32Array(numCells);

  // Initialize accumulators with current values
  for (let c = 0; c < numCells; c++) {
    const h = hydro.depth[c];
    nextH[c] = h;
    nextHu[c] = h * hydro.u[c];
    nextHv[c] = h * hydro.v[c];
  }

  // Pre-index structures by cell and build solid cell mask
  const structMap = new Map<number, RiverHydraulicStructure>();
  const solidMask = buildStructureSolidMask(numCells, structures);
  for (const s of structures) {
    if (s.enabled && s.cellIndices) {
      for (const cellIdx of s.cellIndices) {
        if (cellIdx >= 0 && cellIdx < numCells) {
          structMap.set(cellIdx, s);
        }
      }
    }
  }

  // Rainfall source term (m/s)
  const rainfallRateMs = (boundaries.rainfallMmPerHour || 0) / (3600.0 * 1000.0);

  // Time-interpolated upstream discharge (supports constant-discharge & hydrograph)
  const qIn = interpolateUpstreamDischarge(boundaries, hydro.timeSec);
  const { parabolicNormDenomM } = computeUpstreamInletMetrics(mesh, solidMask);
  const hUpInit = Math.max(0.01, boundaries.initialWaterDepthM || 1.0);
  const nyCount = Math.max(1, mesh.ny);

  // Map tributary confluences to cells
  const tribInflowMap = new Map<number, number>();
  if (boundaries.tributaryInflows && boundaries.tributaryInflows.length > 0) {
    for (const trib of boundaries.tributaryInflows) {
      if (trib.cellIndices && trib.cellIndices.length > 0) {
        const qPerCell = trib.dischargeM3s / trib.cellIndices.length;
        for (const idx of trib.cellIndices) {
          tribInflowMap.set(idx, (tribInflowMap.get(idx) || 0) + qPerCell);
        }
      }
    }
  }

  // Compute 2nd-order MUSCL-Hancock reconstructed space-time face states
  const muscl = reconstructMusclFaceStates(mesh, hydro, dtSec, solidMask);

  // Pass 1: Evaluate fluxes & positivity-preserving donor limiters across all faces
  const faceFluxH = new Float32Array(numCells * 4);
  const faceFluxHu = new Float32Array(numCells * 4);
  const faceFluxHv = new Float32Array(numCells * 4);
  const faceNbrRef = new Int32Array(numCells * 4);
  const faceIsOpenBoundary = new Int8Array(numCells * 4); // 1 = upstream, 2 = downstream, 0 = interior/wall
  const cellSBx = new Float32Array(numCells);
  const cellSBy = new Float32Array(numCells);
  const cellDiffHu = new Float32Array(numCells);
  const cellDiffHv = new Float32Array(numCells);
  const donorAlpha = new Float32Array(numCells);
  donorAlpha.fill(1.0);

  for (let c = 0; c < numCells; c++) {
    if (solidMask[c] === 1) {
      for (let f = 0; f < 4; f++) faceNbrRef[c * 4 + f] = -9;
      continue;
    }

    const cell = mesh.cells[c];
    const hL = hydro.depth[c];
    const uL = hydro.u[c];
    const vL = hydro.v[c];
    const zL = cell.bedElevation;

    let diffSumHu = 0;
    let diffSumHv = 0;
    let sBx = 0;
    let sBy = 0;
    let outMassRate = 0;

    const numFaces = cell.neighbors.length;

    for (let f = 0; f < numFaces; f++) {
      const idx = c * 4 + f;
      const nbr = cell.neighbors[f];
      faceNbrRef[idx] = nbr;
      const length = cell.faceLengths[f];
      const [nx, ny] = cell.faceNormals[f];

      let hR = hL;
      let uR = uL;
      let vR = vL;
      let zR = zL;

      if (nbr >= 0 && solidMask[nbr] === 1) {
        // Internal solid obstacle: pure normal reflection + viscous shear drag
        [uR, vR] = reflectWallVelocity(uL, vL, nx, ny);
        hR = hL;
        zR = zL;

        const dWall = 0.5 * Math.max(1.0, Math.sqrt(cell.areaM2));
        const nuEff = 1e-4 + (ctx.turb?.nuT ? ctx.turb.nuT[c] : 0.0);
        diffSumHu += nuEff * hL * ((0.0 - uL) / dWall) * length;
        diffSumHv += nuEff * hL * ((0.0 - vL) / dWall) * length;
      } else if (nbr >= 0) {
        // Internal face with fluid neighbor
        hR = hydro.depth[nbr];
        uR = hydro.u[nbr];
        vR = hydro.v[nbr];
        zR = mesh.cells[nbr].bedElevation;

        const nbrCell = mesh.cells[nbr];
        const dist = Math.max(0.5, Math.hypot(nbrCell.centerX - cell.centerX, nbrCell.centerY - cell.centerY));
        const hFace = 0.5 * (hL + hR);
        const nuEffFace = 1e-4 + 0.5 * ((ctx.turb?.nuT ? ctx.turb.nuT[c] : 0.0) + (ctx.turb?.nuT ? ctx.turb.nuT[nbr] : 0.0));
        diffSumHu += nuEffFace * hFace * ((uR - uL) / dist) * length;
        diffSumHv += nuEffFace * hFace * ((vR - vL) / dist) * length;
      } else {
        // Domain boundary face
        if (nbr === -1 || (f === 3 && cell.isBoundary === 'upstream')) {
          faceIsOpenBoundary[idx] = 1;
          if (qIn > 0) {
            const etaFrac = (cell.j + 0.5) / nyCount;
            const rawProf = Math.max(0.05, 1.5 * 4.0 * etaFrac * (1.0 - etaFrac));
            const qUnit = qIn * (rawProf / parabolicNormDenomM);
            const hCrit = Math.cbrt((qUnit * qUnit) / G);

            // Subcritical backwater-safe depth coupling vs supercritical / dry front inlet
            if (hL > Math.max(0.05, hCrit)) {
              hR = hL;
            } else {
              hR = Math.max(0.05, Math.max(hUpInit, hCrit * 1.05));
            }
            const inflowVel = Math.min(15.0, qUnit / Math.max(H_DRY, hR));
            uR = -inflowVel * nx;
            vR = -inflowVel * ny;
            zR = zL;
          } else {
            [uR, vR] = reflectWallVelocity(uL, vL, nx, ny);
            hR = hL;
            zR = zL;
          }
        } else if (nbr === -2 || (f === 1 && cell.isBoundary === 'downstream')) {
          faceIsOpenBoundary[idx] = 2;
          if (boundaries.downstreamType === 'fixed-stage') {
            const stage = boundaries.downstreamStageM ?? zL;
            hR = Math.max(0.0, stage - zL);
            uR = uL;
            vR = vL;
            zR = zL;
          } else if (boundaries.downstreamType === 'critical-depth') {
            hR = hL;
            if (hL > H_DRY) {
              const vCrit = Math.sqrt(G * hL);
              uR = vCrit * nx;
              vR = vCrit * ny;
            } else {
              uR = 0.0;
              vR = 0.0;
            }
            zR = zL;
          } else {
            const s0 = Math.max(0.0, boundaries.downstreamSlope ?? 0.0);
            hR = hL;
            if (s0 > 0.0 && hL > H_DRY) {
              const vNormal = (1.0 / Math.max(0.01, cell.manningN)) * Math.pow(hL, 2.0 / 3.0) * Math.sqrt(s0);
              const vnCur = Math.max(0.0, uL * nx + vL * ny);
              const outVel = Math.max(vnCur, vNormal);
              uR = outVel * nx;
              vR = outVel * ny;
            } else {
              uR = uL;
              vR = vL;
            }
            zR = zL;
          }
        } else {
          // Impermeable solid bank wall
          [uR, vR] = reflectWallVelocity(uL, vL, nx, ny);
          hR = hL;
          zR = zL;

          const dWall = 0.5 * Math.max(1.0, Math.sqrt(cell.areaM2));
          const nuEff = 1e-4 + (ctx.turb?.nuT ? ctx.turb.nuT[c] : 0.0);
          diffSumHu += nuEff * hL * ((0.0 - uL) / dWall) * length;
          diffSumHv += nuEff * hL * ((0.0 - vL) / dWall) * length;
        }
      }

      // 2nd-order MUSCL reconstructed face states for internal wet fluid faces
      let hLFace = hL;
      let uLFace = uL;
      let vLFace = vL;
      let hRFace = hR;
      let uRFace = uR;
      let vRFace = vR;

      if (hL > H_DRY && nbr >= 0 && solidMask[nbr] !== 1) {
        hLFace = muscl.faceHL[idx];
        uLFace = muscl.faceUL[idx];
        vLFace = muscl.faceVL[idx];

        const opp = mesh.cells[nbr].neighbors.indexOf(c);
        if (opp >= 0 && hydro.depth[nbr] > H_DRY) {
          hRFace = muscl.faceHL[nbr * 4 + opp];
          uRFace = muscl.faceUL[nbr * 4 + opp];
          vRFace = muscl.faceVL[nbr * 4 + opp];
        }
      }

      let { fluxH, fluxHu, fluxHv } = computeHllFlux(
        hLFace,
        uLFace,
        vLFace,
        zL,
        hRFace,
        uRFace,
        vRFace,
        zR,
        nx,
        ny
      );

      // Symmetrically couple CAD hydraulic structures with well-balanced wall hydrostatic reaction
      const structC = structMap.get(c);
      const structN = nbr >= 0 ? structMap.get(nbr) : undefined;
      let redFactor = 1.0;

      if ((structC || structN) && nbr >= 0 && solidMask[nbr] !== 1) {
        const modC = structC ? computeStructureFluxModifier(structC, hL, zL, hR, zR, length).fluxReductionFactor : 1.0;
        const modN = structN ? computeStructureFluxModifier(structN, hL, zL, hR, zR, length).fluxReductionFactor : 1.0;
        redFactor = Math.min(modC, modN);

        const activeStruct = structC && modC <= modN ? structC : (structN || structC)!;
        const evalRes = evaluateStructureInteraction(activeStruct, cell, mesh.cells[nbr], hL, hR, length);

        if (evalRes.blocked) {
          redFactor = 0.0;
        } else {
          if (evalRes.addedHeadlossM && evalRes.addedHeadlossM > 0) {
            const avgH = Math.max(0.25, 0.5 * (hL + hR));
            redFactor *= 1.0 / (1.0 + evalRes.addedHeadlossM / avgH);
          }
          if (evalRes.overrideDischargeM3s !== undefined && structC !== structN) {
            let maxQPerFace = Math.abs(evalRes.overrideDischargeM3s);
            if (activeStruct.type === 'weir') {
              const crestL = Math.max(length, activeStruct.crestLengthM || length);
              maxQPerFace *= length / crestL;
            } else if (activeStruct.type === 'gate') {
              const gateW = Math.max(length, activeStruct.gateWidthM || length);
              maxQPerFace *= length / gateW;
            } else if (activeStruct.type === 'culvert') {
              const nStructCells = Math.max(1, Math.round(activeStruct.cellIndices.length / 2));
              maxQPerFace /= nStructCells;
            }
            const rawQ = Math.abs(fluxH * length);
            const expectedSign = (hL + zL) >= (hR + zR) ? 1 : -1;
            if (rawQ > maxQPerFace && fluxH * expectedSign > 0) {
              redFactor = Math.min(redFactor, maxQPerFace / Math.max(1e-9, rawQ));
            }
          }
        }

        if (redFactor < 1.0) {
          const [uWallR, vWallR] = reflectWallVelocity(uL, vL, nx, ny);
          const wallFlux = computeHllFlux(hL, uL, vL, zL, hL, uWallR, vWallR, zL, nx, ny);
          fluxH = redFactor * fluxH;
          fluxHu = redFactor * fluxHu + (1.0 - redFactor) * wallFlux.fluxHu;
          fluxHv = redFactor * fluxHv + (1.0 - redFactor) * wallFlux.fluxHv;
        }
      }

      const fH = fluxH * length;
      faceFluxH[idx] = fH;
      faceFluxHu[idx] = fluxHu * length;
      faceFluxHv[idx] = fluxHv * length;
      if (fH > 0.0) {
        outMassRate += fH;
      }

      // Audusse bed slope source term weighted by open conveyance fraction (exact C-property with blocked/partial structures)
      const zNbr = nbr >= 0 && solidMask[nbr] !== 1 ? mesh.cells[nbr].bedElevation : zL;
      const zStar = Math.max(zL, zNbr);
      const hStarFace = Math.max(0.0, hL + zL - zStar);
      const sourceP = redFactor * 0.5 * G * (hStarFace * hStarFace - hL * hL);
      sBx += sourceP * nx * length;
      sBy += sourceP * ny * length;
    }

    cellSBx[c] = sBx;
    cellSBy[c] = sBy;
    cellDiffHu[c] = diffSumHu;
    cellDiffHv[c] = diffSumHv;

    const area = cell.areaM2;
    const tribQ = tribInflowMap.get(c) || 0;
    const availVol = hL * area + Math.max(0.0, rainfallRateMs * area + tribQ) * dtSec;
    if (outMassRate * dtSec > availVol && outMassRate > 1e-12) {
      donorAlpha[c] = Math.max(0.0, (0.999 * availVol) / (outMassRate * dtSec));
    }
  }

  // Pass 2: Accumulate positivity-preserving conservative fluxes & exact boundary mass accounting
  let stepInflowVolM3 = 0.0;
  let stepOutflowVolM3 = 0.0;
  let stepSourceVolM3 = 0.0;

  for (let c = 0; c < numCells; c++) {
    if (solidMask[c] === 1) {
      nextH[c] = 0.0;
      nextHu[c] = 0.0;
      nextHv[c] = 0.0;
      continue;
    }

    const cell = mesh.cells[c];
    const hL = hydro.depth[c];
    const area = cell.areaM2;
    const numFaces = cell.neighbors.length;

    let fluxSumH = 0.0;
    let fluxSumHu = 0.0;
    let fluxSumHv = 0.0;

    for (let f = 0; f < numFaces; f++) {
      const idx = c * 4 + f;
      const nbr = faceNbrRef[idx];
      let fH = faceFluxH[idx];

      if (fH > 0.0) {
        fH *= donorAlpha[c];
      } else if (fH < 0.0 && nbr >= 0 && solidMask[nbr] !== 1) {
        fH *= donorAlpha[nbr];
      }

      if (faceIsOpenBoundary[idx] === 1) {
        if (fH <= 0.0) stepInflowVolM3 += -fH * dtSec;
        else stepOutflowVolM3 += fH * dtSec;
      } else if (faceIsOpenBoundary[idx] === 2) {
        if (fH >= 0.0) stepOutflowVolM3 += fH * dtSec;
        else stepInflowVolM3 += -fH * dtSec;
      }

      fluxSumH += fH;
      fluxSumHu += faceFluxHu[idx];
      fluxSumHv += faceFluxHv[idx];
    }

    const tribQ = tribInflowMap.get(c) || 0;
    const localSrcRate = rainfallRateMs * area + tribQ;
    stepSourceVolM3 += localSrcRate * dtSec;

    const dH = (-fluxSumH + localSrcRate) * (dtSec / area);
    const newH = Math.max(0.0, hL + dH);

    let newHu = nextHu[c] + (-fluxSumHu / area + cellSBx[c] / area + cellDiffHu[c] / area) * dtSec;
    let newHv = nextHv[c] + (-fluxSumHv / area + cellSBy[c] / area + cellDiffHv[c] / area) * dtSec;

    // Semi-implicit bed friction integration:
    // (hu)^(n+1) = (hu)^* / (1 + dt * g * n^2 * |V| / h^(4/3))
    if (newH > H_DRY) {
      const velMag = Math.hypot(newHu, newHv) / newH;
      const hFourThirds = Math.pow(Math.max(newH, H_DRY), 1.333333);
      const frictionDenom =
        1.0 +
        (dtSec * G * cell.manningN * cell.manningN * velMag) / hFourThirds;

      newHu /= frictionDenom;
      newHv /= frictionDenom;
    } else {
      newHu = 0.0;
      newHv = 0.0;
    }

    nextH[c] = newH;
    nextHu[c] = newHu;
    nextHv[c] = newHv;
  }

  ctx.lastStepInflowVolM3 = stepInflowVolM3;
  ctx.lastStepOutflowVolM3 = stepOutflowVolM3;
  ctx.lastStepSourceVolM3 = stepSourceVolM3;

  // Update primary hydrodynamics state buffers
  for (let c = 0; c < numCells; c++) {
    const cell = mesh.cells[c];
    if (solidMask[c] === 1) {
      hydro.depth[c] = 0.0;
      hydro.wse[c] = cell.bedElevation;
      hydro.u[c] = 0.0;
      hydro.v[c] = 0.0;
      hydro.velocityMag[c] = 0.0;
      hydro.froude[c] = 0.0;
      hydro.shearStress[c] = 0.0;
      hydro.isWet[c] = 0;
      continue;
    }

    const h = nextH[c];
    hydro.depth[c] = h;
    hydro.wse[c] = cell.bedElevation + h;

    if (h > H_DRY) {
      const u = nextHu[c] / h;
      const v = nextHv[c] / h;
      hydro.u[c] = u;
      hydro.v[c] = v;
      const velMag = Math.hypot(u, v);
      hydro.velocityMag[c] = velMag;
      hydro.froude[c] = velMag / Math.sqrt(G * h);
      hydro.shearStress[c] =
        (1000.0 * G * cell.manningN * cell.manningN * velMag * velMag) /
        Math.max(Math.cbrt(h), 0.05);
      hydro.isWet[c] = 1;
    } else {
      hydro.depth[c] = 0.0;
      hydro.u[c] = 0.0;
      hydro.v[c] = 0.0;
      hydro.velocityMag[c] = 0.0;
      hydro.froude[c] = 0.0;
      hydro.shearStress[c] = 0.0;
      hydro.isWet[c] = 0;
    }
  }

  // Weakly Dispersive Non-Hydrostatic Dynamic Pressure Projection Corrector (Eq. 4.4)
  applyNonHydrostaticPressureCorrection(mesh, hydro, dtSec, 1000.0, 25, solidMask);

  // Compute power-of-two GPU Local Time-Stepping tiers (Eq. 4.2)
  hydro.ltsTier = computeCellLtsTiers(mesh, hydro).cellTiers;

  hydro.timeSec += dtSec;
  hydro.stepCount += 1;
  ctx.stepCount += 1;

  // Step 2: Coupled RANS Turbulence Transport
  if (ctx.turb && turbParams) {
    stepTurbulenceModel(mesh, hydro, ctx.turb, turbParams, dtSec);
  }

  // Step 3: Coupled Sediment Transport & Exner Morphodynamics
  if (ctx.sed && sedParams) {
    const isMorpho =
      sedParams.enabled &&
      (ctx.stepCount || 1) % (sedParams.decoupledIntervalSteps || 1) === 0;

    stepSedimentTransport(
      dtSec,
      mesh,
      hydro,
      ctx.turb || {
        nuT: new Float32Array(numCells),
        k: new Float32Array(numCells),
        epsOrOmega: new Float32Array(numCells),
        pK: new Float32Array(numCells),
      },
      ctx.sed,
      sedParams,
      turbParams || DEFAULT_TURBULENCE_PARAMETERS,
      isMorpho
    );
  }
}
