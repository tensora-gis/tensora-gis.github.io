/**
 * Depth-Averaged RANS Turbulence Closure Solvers
 *
 * Implements:
 * 1. Mixing Length Model (Algebraic Nezu & Rodi depth-averaged form)
 * 2. k-ε Model (Conservative h-weighted two-equation transport)
 * 3. k-ω SST Model (Conservative Shear Stress Transport with Menter F1/F2 blending & cross-diffusion)
 */

import {
  TurbulenceParameters,
  TurbulenceState,
  TurbulenceDiagnostics,
} from '../types/turbulence';
import { RiverGridMesh, HydrodynamicsState } from '../types/riverReach';
import { computeFrictionVelocity } from './wallFunctions';

const H_DRY_TURB = 0.005; // Turbulence suppressed in shallow sheets < 5mm
const NU_MOLECULAR = 1e-6; // Molecular kinematic viscosity of water at ~20°C (m^2/s)

function arrayMax(arr: Float32Array): number {
  let m = 0;
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] > m) m = arr[i];
  }
  return m;
}

/**
 * Initializes turbulence state buffers
 */
export function initializeTurbulenceState(cellCount: number): TurbulenceState {
  const k = new Float32Array(cellCount);
  const epsOrOmega = new Float32Array(cellCount);
  const nuT = new Float32Array(cellCount);
  const pK = new Float32Array(cellCount);

  for (let i = 0; i < cellCount; i++) {
    k[i] = 1e-5;
    epsOrOmega[i] = 1e-4;
    nuT[i] = 1e-6;
    pK[i] = 0;
  }

  return { k, epsOrOmega, nuT, pK };
}

export function createInitialTurbulenceState(meshOrCount: RiverGridMesh | number): TurbulenceState {
  const count = typeof meshOrCount === 'number' ? meshOrCount : meshOrCount.cells.length;
  return initializeTurbulenceState(count);
}

export const stepTurbulenceModel = stepTurbulence;

/**
 * Steps the selected RANS turbulence model forward by dt
 */
export function stepTurbulence(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  turb: TurbulenceState,
  params: TurbulenceParameters,
  dt: number
): TurbulenceDiagnostics {
  if (params.model === 'none') {
    turb.nuT.fill(0);
    turb.k.fill(0);
    turb.epsOrOmega.fill(0);
    turb.pK.fill(0);
    return {
      maxNuT: 0,
      meanNuT: 0,
      maxK: 0,
      maxPk: 0,
      residualK: 0,
      residualEpsOrOmega: 0,
    };
  }

  if (params.model === 'mixing-length') {
    return stepMixingLength(mesh, hydro, turb, params);
  }

  if (params.model === 'k-epsilon') {
    return stepKEpsilon(mesh, hydro, turb, params, dt);
  }

  if (params.model === 'k-omega-sst') {
    return stepKOmegaSst(mesh, hydro, turb, params, dt);
  }

  return {
    maxNuT: 0,
    meanNuT: 0,
    maxK: 0,
    maxPk: 0,
    residualK: 0,
    residualEpsOrOmega: 0,
  };
}

/**
 * Exact Green-Gauss scalar gradient on a quad cell: grad(phi) = (1/A) * sum_f phi_f * n_f * L_f
 */
function computeCellScalarGradient(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  field: Float32Array,
  cellIdx: number
): [number, number] {
  const cell = mesh.cells[cellIdx];
  const phi0 = field[cellIdx];
  let gx = 0;
  let gy = 0;

  for (let f = 0; f < cell.neighbors.length; f++) {
    const nId = cell.neighbors[f];
    const [nx, ny] = cell.faceNormals[f];
    const lenF = cell.faceLengths[f];

    let phiF = phi0;
    if (nId >= 0 && nId < mesh.cells.length && hydro.depth[nId] >= H_DRY_TURB) {
      phiF = 0.5 * (phi0 + field[nId]);
    }
    gx += phiF * nx * lenF;
    gy += phiF * ny * lenF;
  }

  const invArea = 1.0 / Math.max(cell.areaM2, 1e-4);
  return [gx * invArea, gy * invArea];
}

/**
 * 1. Mixing Length Model (Algebraic)
 * nu_t = l_m^2 * |S|, with Nezu & Rodi depth-averaged mixing length l_m = (1/6)*kappa*h
 */
function stepMixingLength(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  turb: TurbulenceState,
  params: TurbulenceParameters
): TurbulenceDiagnostics {
  const n = mesh.cells.length;
  let maxNuT = 0;
  let sumNuT = 0;
  let wetCount = 0;

  for (let i = 0; i < n; i++) {
    const h = hydro.depth[i];
    if (h < H_DRY_TURB) {
      turb.nuT[i] = 0;
      turb.k[i] = 0;
      turb.epsOrOmega[i] = 0;
      turb.pK[i] = 0;
      continue;
    }

    const S = computeStrainRateMagnitude(mesh, hydro, i);
    const lm = Math.max(1e-3, (1 / 6) * params.kappa * h);
    const rawNuT = lm * lm * S;

    const nuT = Math.min(params.eddyViscosityCapM2s, Math.max(1e-6, rawNuT));
    turb.nuT[i] = nuT;
    turb.k[i] = (nuT * S) / Math.sqrt(params.cMu);
    turb.epsOrOmega[i] = Math.pow(Math.max(1e-6, turb.k[i]), 1.5) / lm;
    turb.pK[i] = nuT * S * S;

    if (nuT > maxNuT) maxNuT = nuT;
    sumNuT += nuT;
    wetCount++;
  }

  return {
    maxNuT,
    meanNuT: wetCount > 0 ? sumNuT / wetCount : 0,
    maxK: arrayMax(turb.k),
    maxPk: arrayMax(turb.pK),
    residualK: 0,
    residualEpsOrOmega: 0,
  };
}

/**
 * 2. Conservative Depth-Averaged k-ε Two-Equation Solver
 * d(hk)/dt + div(hkU) = div[(nu + nu_t/sigma_k)*h*grad(k)] + h*(Pk + Pkv - eps)
 * d(heps)/dt + div(hepsU) = div[(nu + nu_t/sigma_eps)*h*grad(eps)] + h*(C1eps*(eps/k)*Pk + Pepsv - C2eps*(eps^2/k))
 */
function stepKEpsilon(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  turb: TurbulenceState,
  params: TurbulenceParameters,
  dt: number
): TurbulenceDiagnostics {
  const n = mesh.cells.length;
  const nextK = new Float32Array(n);
  const nextEps = new Float32Array(n);

  let maxNuT = 0;
  let sumNuT = 0;
  let wetCount = 0;
  let resK = 0;
  let resEps = 0;

  for (let i = 0; i < n; i++) {
    const h = hydro.depth[i];
    const cell = mesh.cells[i];

    if (h < H_DRY_TURB) {
      turb.nuT[i] = 0;
      turb.k[i] = 1e-6;
      turb.epsOrOmega[i] = 1e-5;
      turb.pK[i] = 0;
      nextK[i] = 1e-6;
      nextEps[i] = 1e-5;
      continue;
    }

    const u = hydro.u[i];
    const v = hydro.v[i];
    const kOld = Math.max(1e-6, turb.k[i]);
    const epsOld = Math.max(1e-6, turb.epsOrOmega[i]);
    const nuTOld = Math.max(1e-6, turb.nuT[i]);

    const S = computeStrainRateMagnitude(mesh, hydro, i);
    const Pk = nuTOld * S * S;
    turb.pK[i] = Pk;

    let bedSourceK = 0;
    let bedSourceEps = 0;
    if (params.wallFunctionsEnabled) {
      const uStar = computeFrictionVelocity(hydro.velocityMag[i], h, cell.manningN);
      const hEff = Math.max(0.05, h);
      bedSourceK = Math.pow(uStar, 3) / hEff;
      bedSourceEps = (3.6 * Math.pow(uStar, 4)) / (hEff * hEff);
    }

    let divHK = 0;
    let divHEps = 0;
    const diffKCoeff = NU_MOLECULAR + nuTOld / params.sigmaK;
    const diffEpsCoeff = NU_MOLECULAR + nuTOld / params.sigmaEps;

    for (let f = 0; f < cell.neighbors.length; f++) {
      const nId = cell.neighbors[f];
      const [nx, ny] = cell.faceNormals[f];
      const lenF = cell.faceLengths[f];

      if (nId >= 0 && nId < n && hydro.depth[nId] >= H_DRY_TURB) {
        const nbr = mesh.cells[nId];
        const hNbr = hydro.depth[nId];
        const hFace = 0.5 * (h + hNbr);
        const unF = 0.5 * (u + hydro.u[nId]) * nx + 0.5 * (v + hydro.v[nId]) * ny;

        const kNbr = Math.max(1e-6, turb.k[nId]);
        const epsNbr = Math.max(1e-6, turb.epsOrOmega[nId]);
        const kUp = unF >= 0 ? kOld : kNbr;
        const epsUp = unF >= 0 ? epsOld : epsNbr;

        divHK += unF * hFace * kUp * lenF;
        divHEps += unF * hFace * epsUp * lenF;

        const distC = Math.max(0.5, Math.hypot(nbr.centerX - cell.centerX, nbr.centerY - cell.centerY));
        divHK -= diffKCoeff * hFace * ((kNbr - kOld) / distC) * lenF;
        divHEps -= diffEpsCoeff * hFace * ((epsNbr - epsOld) / distC) * lenF;
      } else if (nId === -1) {
        // Inlet boundary: prescribe ambient/turbulent inflow intensity (~5%)
        const unF = u * nx + v * ny;
        const speedSq = u * u + v * v;
        const kIn = Math.max(1e-5, 0.005 * speedSq);
        const epsIn = Math.max(1e-5, (Math.pow(params.cMu, 0.75) * Math.pow(kIn, 1.5)) / Math.max(0.05, params.kappa * 0.1 * h));
        const kB = unF <= 0 ? kIn : kOld;
        const epsB = unF <= 0 ? epsIn : epsOld;
        divHK += unF * h * kB * lenF;
        divHEps += unF * h * epsB * lenF;
      } else if (nId === -2) {
        // Outlet boundary: zero-gradient advection out
        const unF = u * nx + v * ny;
        if (unF > 0) {
          divHK += unF * h * kOld * lenF;
          divHEps += unF * h * epsOld * lenF;
        }
      }
      // Solid walls (nId === -3/-4 or dry neighbor): zero advective & diffusive flux
    }

    const netDivK = divHK / Math.max(cell.areaM2, 1e-3) / Math.max(h, H_DRY_TURB);
    const netDivEps = divHEps / Math.max(cell.areaM2, 1e-3) / Math.max(h, H_DRY_TURB);

    const kNew = (kOld + dt * (Pk + bedSourceK - netDivK)) / (1.0 + (dt * epsOld) / kOld);
    const epsNew =
      (epsOld + dt * (params.c1Eps * (epsOld / kOld) * Pk + bedSourceEps - netDivEps)) /
      (1.0 + dt * params.c2Eps * (epsOld / kOld));

    const kClamped = Math.max(1e-6, Math.min(50.0, kNew));
    const epsClamped = Math.max(1e-6, Math.min(500.0, epsNew));

    nextK[i] = kClamped;
    nextEps[i] = epsClamped;

    const rawNuT = params.cMu * ((kClamped * kClamped) / epsClamped);
    const nuT = Math.min(params.eddyViscosityCapM2s, Math.max(1e-6, rawNuT));
    turb.nuT[i] = nuT;

    if (nuT > maxNuT) maxNuT = nuT;
    sumNuT += nuT;
    wetCount++;

    resK += Math.abs(kClamped - kOld);
    resEps += Math.abs(epsClamped - epsOld);
  }

  turb.k.set(nextK);
  turb.epsOrOmega.set(nextEps);

  return {
    maxNuT,
    meanNuT: wetCount > 0 ? sumNuT / wetCount : 0,
    maxK: arrayMax(turb.k),
    maxPk: arrayMax(turb.pK),
    residualK: wetCount > 0 ? resK / wetCount : 0,
    residualEpsOrOmega: wetCount > 0 ? resEps / wetCount : 0,
  };
}

/**
 * 3. Conservative Depth-Averaged k-ω SST (Shear Stress Transport) Solver
 * Includes h-weighted advection-diffusion, Menter F1/F2 blending (with molecular nu = 1e-6),
 * cross-diffusion term 2*(1-F1)*sigma_omega2/omega*(grad k · grad omega), and bed production.
 */
function stepKOmegaSst(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  turb: TurbulenceState,
  params: TurbulenceParameters,
  dt: number
): TurbulenceDiagnostics {
  const n = mesh.cells.length;
  const nextK = new Float32Array(n);
  const nextOmega = new Float32Array(n);

  let maxNuT = 0;
  let sumNuT = 0;
  let wetCount = 0;
  let resK = 0;
  let resOmega = 0;

  for (let i = 0; i < n; i++) {
    const h = hydro.depth[i];
    const cell = mesh.cells[i];

    if (h < H_DRY_TURB) {
      turb.nuT[i] = 0;
      turb.k[i] = 1e-6;
      turb.epsOrOmega[i] = 1.0;
      turb.pK[i] = 0;
      nextK[i] = 1e-6;
      nextOmega[i] = 1.0;
      continue;
    }

    const u = hydro.u[i];
    const v = hydro.v[i];
    const kOld = Math.max(1e-6, turb.k[i]);
    const omegaOld = Math.max(1e-3, turb.epsOrOmega[i]);
    const nuTOld = Math.max(1e-6, turb.nuT[i]);

    const S = computeStrainRateMagnitude(mesh, hydro, i);
    const Pk = Math.min(10.0 * params.betaStar * kOld * omegaOld, nuTOld * S * S);
    turb.pK[i] = Pk;

    // Cross-diffusion CD_kw from Green-Gauss gradients
    const [dkdx, dkdy] = computeCellScalarGradient(mesh, hydro, turb.k, i);
    const [dwdx, dwdy] = computeCellScalarGradient(mesh, hydro, turb.epsOrOmega, i);
    const gradDot = dkdx * dwdx + dkdy * dwdy;
    const cdKw = Math.max(1e-10, (2.0 * params.sigmaOmega2 * gradDot) / omegaOld);

    // Menter F1 blending function with true molecular viscosity NU_MOLECULAR = 1e-6 m^2/s
    const yDist = Math.max(0.01, h * 0.5);
    const term1 = Math.sqrt(kOld) / (params.betaStar * omegaOld * yDist);
    const term2 = (500.0 * NU_MOLECULAR) / (yDist * yDist * omegaOld);
    const term3 = (4.0 * params.sigmaOmega2 * kOld) / (cdKw * yDist * yDist);
    const arg1 = Math.min(Math.max(term1, term2, term3), 10.0);
    const F1 = Math.tanh(Math.pow(arg1, 4));

    const alpha = F1 * params.alpha1 + (1.0 - F1) * params.alpha2;
    const beta = F1 * params.beta1 + (1.0 - F1) * params.beta2;
    const sigmaK = F1 * params.sigmaK1 + (1.0 - F1) * params.sigmaK2;
    const sigmaW = F1 * params.sigmaOmega1 + (1.0 - F1) * params.sigmaOmega2;

    let bedSourceK = 0;
    let bedSourceOmega = 0;
    if (params.wallFunctionsEnabled) {
      const uStar = computeFrictionVelocity(hydro.velocityMag[i], h, cell.manningN);
      const hEff = Math.max(0.05, h);
      bedSourceK = Math.pow(uStar, 3) / hEff;
      bedSourceOmega = Math.max(0, uStar / (Math.sqrt(params.cMu) * params.kappa * hEff * 0.5));
    }

    // Conservative h-weighted advection and diffusion
    let divHK = 0;
    let divHOmega = 0;
    const diffKCoeff = NU_MOLECULAR + sigmaK * nuTOld;
    const diffWCoeff = NU_MOLECULAR + sigmaW * nuTOld;

    for (let f = 0; f < cell.neighbors.length; f++) {
      const nId = cell.neighbors[f];
      const [nx, ny] = cell.faceNormals[f];
      const lenF = cell.faceLengths[f];

      if (nId >= 0 && nId < n && hydro.depth[nId] >= H_DRY_TURB) {
        const nbr = mesh.cells[nId];
        const hFace = 0.5 * (h + hydro.depth[nId]);
        const unF = 0.5 * (u + hydro.u[nId]) * nx + 0.5 * (v + hydro.v[nId]) * ny;

        const kNbr = Math.max(1e-6, turb.k[nId]);
        const wNbr = Math.max(1e-3, turb.epsOrOmega[nId]);
        const kUp = unF >= 0 ? kOld : kNbr;
        const wUp = unF >= 0 ? omegaOld : wNbr;

        divHK += unF * hFace * kUp * lenF;
        divHOmega += unF * hFace * wUp * lenF;

        const distC = Math.max(0.5, Math.hypot(nbr.centerX - cell.centerX, nbr.centerY - cell.centerY));
        divHK -= diffKCoeff * hFace * ((kNbr - kOld) / distC) * lenF;
        divHOmega -= diffWCoeff * hFace * ((wNbr - omegaOld) / distC) * lenF;
      } else if (nId === -1) {
        const unF = u * nx + v * ny;
        const kIn = Math.max(1e-5, 0.005 * (u * u + v * v));
        const wIn = Math.max(0.1, Math.sqrt(kIn) / (Math.pow(params.cMu, 0.25) * Math.max(0.05, params.kappa * 0.1 * h)));
        divHK += unF * h * (unF <= 0 ? kIn : kOld) * lenF;
        divHOmega += unF * h * (unF <= 0 ? wIn : omegaOld) * lenF;
      } else if (nId === -2) {
        const unF = u * nx + v * ny;
        if (unF > 0) {
          divHK += unF * h * kOld * lenF;
          divHOmega += unF * h * omegaOld * lenF;
        }
      }
    }

    const netDivK = divHK / Math.max(cell.areaM2, 1e-3) / Math.max(h, H_DRY_TURB);
    const netDivOmega = divHOmega / Math.max(cell.areaM2, 1e-3) / Math.max(h, H_DRY_TURB);

    const kNew = (kOld + dt * (Pk + bedSourceK - netDivK)) / (1.0 + dt * params.betaStar * omegaOld);
    const crossDiffTerm = (1.0 - F1) * ((2.0 * params.sigmaOmega2 * gradDot) / omegaOld);
    const omegaNew =
      (omegaOld + dt * (alpha * (omegaOld / kOld) * Pk + crossDiffTerm + bedSourceOmega - netDivOmega)) /
      (1.0 + dt * beta * omegaOld);

    const kClamped = Math.max(1e-6, Math.min(50.0, kNew));
    const omegaClamped = Math.max(1e-3, Math.min(1000.0, omegaNew));

    nextK[i] = kClamped;
    nextOmega[i] = omegaClamped;

    // SST Eddy Viscosity Limiter with NU_MOLECULAR = 1e-6
    const arg2 = Math.max(
      (2.0 * Math.sqrt(kClamped)) / (params.betaStar * omegaClamped * yDist),
      (500.0 * NU_MOLECULAR) / (yDist * yDist * omegaClamped)
    );
    const F2 = Math.tanh(arg2 * arg2);
    const denom = Math.max(params.a1 * omegaClamped, S * F2);
    const rawNuT = (params.a1 * kClamped) / Math.max(1e-6, denom);

    const nuT = Math.min(params.eddyViscosityCapM2s, Math.max(1e-6, rawNuT));
    turb.nuT[i] = nuT;

    if (nuT > maxNuT) maxNuT = nuT;
    sumNuT += nuT;
    wetCount++;

    resK += Math.abs(kClamped - kOld);
    resOmega += Math.abs(omegaClamped - omegaOld);
  }

  turb.k.set(nextK);
  turb.epsOrOmega.set(nextOmega);

  return {
    maxNuT,
    meanNuT: wetCount > 0 ? sumNuT / wetCount : 0,
    maxK: arrayMax(turb.k),
    maxPk: arrayMax(turb.pK),
    residualK: wetCount > 0 ? resK / wetCount : 0,
    residualEpsOrOmega: wetCount > 0 ? resOmega / wetCount : 0,
  };
}

/**
 * Calculates strain-rate tensor magnitude |S| = sqrt(2*S_ij*S_ij)
 * using exact Green-Gauss velocity gradients over finite-volume cell faces.
 */
function computeStrainRateMagnitude(
  mesh: RiverGridMesh,
  hydro: HydrodynamicsState,
  cellIdx: number
): number {
  const cell = mesh.cells[cellIdx];
  const u0 = hydro.u[cellIdx];
  const v0 = hydro.v[cellIdx];

  let dudx = 0;
  let dudy = 0;
  let dvdx = 0;
  let dvdy = 0;

  for (let f = 0; f < cell.neighbors.length; f++) {
    const nId = cell.neighbors[f];
    const [nx, ny] = cell.faceNormals[f];
    const lenF = cell.faceLengths[f];

    let uFace = u0;
    let vFace = v0;

    if (nId >= 0 && nId < mesh.cells.length && hydro.depth[nId] >= H_DRY_TURB) {
      uFace = 0.5 * (u0 + hydro.u[nId]);
      vFace = 0.5 * (v0 + hydro.v[nId]);
    } else if (nId === -3 || nId === -4 || (nId >= 0 && hydro.depth[nId] < H_DRY_TURB)) {
      // Solid bank or dry obstacle boundary: zero normal component (slip or wall shear)
      const un = u0 * nx + v0 * ny;
      uFace = u0 - un * nx;
      vFace = v0 - un * ny;
    }

    dudx += uFace * nx * lenF;
    dudy += uFace * ny * lenF;
    dvdx += vFace * nx * lenF;
    dvdy += vFace * ny * lenF;
  }

  const invArea = 1.0 / Math.max(cell.areaM2, 1e-4);
  dudx *= invArea;
  dudy *= invArea;
  dvdx *= invArea;
  dvdy *= invArea;

  const sxx = dudx;
  const syy = dvdy;
  const sxy = 0.5 * (dudy + dvdx);

  return Math.sqrt(Math.max(1e-6, 2.0 * (sxx * sxx + syy * syy) + 4.0 * (sxy * sxy)));
}
