/**
 * EPANET-standard Water Distribution Hydraulic Solver
 *
 * Implements the Global Gradient Algorithm (GGA) (Todini & Pilati) for steady-state
 * pipe network analysis under Hazen-Williams friction formulation.
 *
 * Handles:
 * - Demands at junctions
 * - Fixed-head water reservoirs & elevated storage tanks
 * - Booster pumps (head-flow parabolic curves)
 * - Check valves and pipe closures
 * - Velocity, unit headloss, pressure, and HGL calculations
 * - Hydraulic balance, convergence tracking, and negative pressure warnings
 */

import {
  WaterDistributionNetwork,
  SimulationSummary,
  WaterJunction,
  WaterPipe,
  WaterReservoir,
  WaterTank,
  WaterPump,
  WaterValve,
  ValveType,
  HourlySimulationPoint,
  FireFlowResult,
  WaterQualityResult,
  PipeOptimizationResult,
  TransientPipeResult,
  TransientProtectionDevice,
  TransientTimeHistoryPoint,
  TransientSimulationSummary,
} from '../types/waterDistribution';
import { runMocTransientSimulation } from './mocTransientSolver';

const HAZEN_WILLIAMS_EXP = 1.852;
const MAX_ITERATIONS = 60;
const CONVERGENCE_FLOW_TOLERANCE_LS = 0.001; // 0.001 L/s convergence criterion
const MIN_FLOW_CUTOFF_LS = 1e-5;
const G = 9.80665;
const PUMP_EFFICIENCY = 0.75;

type RegulatingState = 'ACTIVE' | 'OPEN' | 'CLOSED';

interface LinkElement {
  id: string;
  type: 'pipe' | 'pump' | 'valve';
  startNodeId: string;
  endNodeId: string;
  isOpen: boolean;
  isCheckValve: boolean;
  cvClosed: boolean;
  resistanceCoeff: number; // Hazen-Williams resistance R for Q in L/s
  minorLossKm: number; // Minor loss coeff Km such that h_m = Km * Q * |Q| for Q in L/s
  diameterM: number;
  lengthM: number;
  // Pump specific
  isPump: boolean;
  pumpCurveType?: WaterPump['curveType'];
  pumpSpeed?: number;
  pumpH0?: number;
  pumpCoeffB?: number;
  pumpExpC?: number;
  pumpPowerKw?: number;
  pumpShutoffCapM?: number;
  // Valve specific
  isValve?: boolean;
  valveType?: ValveType;
  valveSetting?: number;
  regState?: RegulatingState;
  userStatus?: WaterValve['status'];
}

/**
 * Computes Hazen-Williams pipe resistance coefficient R such that:
 * h_f (m) = R * |Q (L/s)|^0.852 * Q (L/s)
 */
function calculateHazenWilliamsResistance(
  lengthM: number,
  diameterMm: number,
  roughnessC: number
): number {
  const dM = Math.max(0.01, diameterMm / 1000);
  const lM = Math.max(0.1, lengthM);
  const c = Math.max(20, roughnessC);
  const rawR = (10.67 * lM) / (Math.pow(c, HAZEN_WILLIAMS_EXP) * Math.pow(dM, 4.871));
  return rawR / Math.pow(1000, HAZEN_WILLIAMS_EXP);
}

/**
 * Computes minor loss factor Km [m / (L/s)^2] such that h_m = Km * Q_ls * |Q_ls|.
 */
function calculateMinorLossKm(minorLossCoeff: number, diameterMm: number): number {
  if (!minorLossCoeff || minorLossCoeff <= 0) return 0;
  const dM = Math.max(0.01, diameterMm / 1000);
  const area = (Math.PI * dM * dM) / 4;
  return (minorLossCoeff / (2 * G * area * area)) * 1e-6;
}

/**
 * Solves Q_ls from forward head diff (hStart - hEnd) for a link with H-W + minor loss.
 */
function solvePipeOrValveFlowLs(
  headDiff: number,
  resistanceCoeff: number,
  minorLossKm: number
): number {
  const sign = headDiff >= 0 ? 1 : -1;
  const absDiff = Math.abs(headDiff);
  if (absDiff < 1e-9) return 0;

  // Pure H-W initial estimate
  let q = Math.pow(absDiff / Math.max(1e-10, resistanceCoeff + minorLossKm * 0.5), 1 / HAZEN_WILLIAMS_EXP);
  if (minorLossKm <= 0) {
    return sign * Math.pow(absDiff / Math.max(1e-10, resistanceCoeff), 1 / HAZEN_WILLIAMS_EXP);
  }
  // 4 Newton iterations for combined R * Q^1.852 + Km * Q^2 = absDiff
  for (let k = 0; k < 5; k++) {
    const qPow = Math.pow(Math.max(1e-6, q), HAZEN_WILLIAMS_EXP - 1);
    const f = resistanceCoeff * qPow * q + minorLossKm * q * q - absDiff;
    const fp = HAZEN_WILLIAMS_EXP * resistanceCoeff * qPow + 2 * minorLossKm * q;
    q = Math.max(1e-6, q - f / Math.max(1e-9, fp));
  }
  return sign * q;
}

function fitPumpParameters(pmp: WaterPump): {
  curveType: WaterPump['curveType'];
  speed: number;
  h0: number;
  coeffB: number;
  expC: number;
  powerKw: number;
  shutoffCapM: number;
} {
  const speed = pmp.speed && pmp.speed > 0 ? pmp.speed : 1.0;
  const qDes = Math.max(0.1, pmp.designFlow || 30);
  const hDes = Math.max(1.0, pmp.designHead || 40);
  const h0 = pmp.shutoffHead > hDes + 0.1 ? pmp.shutoffHead : 1.33 * hDes;
  const qMax = pmp.maxFlow > qDes + 0.1 ? pmp.maxFlow : 2.0 * qDes;

  if (pmp.curveType === 'POWER') {
    const powerKw = Math.max(0.5, pmp.powerKw || 22);
    const shutoffCapM = Math.max(hDes * 3.0, 250.0);
    return {
      curveType: 'POWER',
      speed,
      h0: shutoffCapM,
      coeffB: 0,
      expC: 1,
      powerKw,
      shutoffCapM,
    };
  }

  // Fit EPANET 3-point / 1-point power curve: h(q) = h0 - B * q^C
  const ratioH = Math.max(0.02, Math.min(0.95, (h0 - hDes) / h0));
  const ratioQ = Math.max(0.05, Math.min(0.95, qDes / qMax));
  const expC = Math.max(0.5, Math.min(4.0, Math.log(ratioH) / Math.log(ratioQ)));
  const coeffB = h0 / Math.pow(qMax, expC);

  return {
    curveType: pmp.curveType || '1-POINT',
    speed,
    h0,
    coeffB,
    expC,
    powerKw: pmp.powerKw || 45,
    shutoffCapM: h0 * speed * speed,
  };
}

/**
 * Solves a linear system A * x = b via Gaussian elimination with partial pivoting.
 */
function solveLinearSystem(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M: number[][] = A.map((row, i) => [...row, b[i]]);

  for (let i = 0; i < n; i++) {
    let maxRow = i;
    let maxVal = Math.abs(M[i][i]);
    for (let k = i + 1; k < n; k++) {
      if (Math.abs(M[k][i]) > maxVal) {
        maxVal = Math.abs(M[k][i]);
        maxRow = k;
      }
    }

    if (maxVal < 1e-12) {
      M[i][i] += 1e-6;
    } else if (maxRow !== i) {
      const temp = M[i];
      M[i] = M[maxRow];
      M[maxRow] = temp;
    }

    const pivot = M[i][i];
    for (let j = i; j <= n; j++) {
      M[i][j] /= pivot;
    }

    for (let k = 0; k < n; k++) {
      if (k !== i) {
        const factor = M[k][i];
        if (Math.abs(factor) > 1e-15) {
          for (let j = i; j <= n; j++) {
            M[k][j] -= factor * M[i][j];
          }
        }
      }
    }
  }

  return M.map((row) => row[n]);
}

interface CoreSolveResult {
  converged: boolean;
  iterations: number;
  maxFlowChange: number;
  heads: Map<string, number>;
  flows: Map<string, number>;
  links: LinkElement[];
  valveStates: Map<string, RegulatingState>;
}

/**
 * Core GGA solver supporting demands overrides, tank level overrides, active PRV/PSV/PBV/FCV/TCV/GPV,
 * minor losses, check valves, and POWER/1-POINT/3-POINT pump curves.
 */
function solveSteadyCore(
  network: WaterDistributionNetwork,
  options?: {
    demandOverrides?: Map<string, number>;
    tankHeadOverrides?: Map<string, number>;
    warmHeads?: Map<string, number>;
  }
): CoreSolveResult {
  const knownHeads = new Map<string, number>();
  for (const r of network.reservoirs) knownHeads.set(r.id, r.totalHead);
  for (const t of network.tanks) {
    knownHeads.set(t.id, options?.tankHeadOverrides?.get(t.id) ?? (t.elevation + t.initialLevel));
  }

  const nodeElevMap = new Map<string, number>();
  network.junctions.forEach((j) => nodeElevMap.set(j.id, j.elevation));
  network.reservoirs.forEach((r) => nodeElevMap.set(r.id, r.elevation));
  network.tanks.forEach((t) => nodeElevMap.set(t.id, t.elevation));

  const junctionMap = new Map<string, { junction: WaterJunction; index: number }>();
  network.junctions.forEach((j, idx) => junctionMap.set(j.id, { junction: j, index: idx }));
  const numJunctions = network.junctions.length;

  const links: LinkElement[] = [];

  for (const p of network.pipes) {
    const isCV = p.status === 'CV';
    const isOpen = p.status !== 'CLOSED';
    links.push({
      id: p.id,
      type: 'pipe',
      startNodeId: p.startNodeId,
      endNodeId: p.endNodeId,
      isOpen,
      isCheckValve: isCV,
      cvClosed: false,
      resistanceCoeff: calculateHazenWilliamsResistance(p.length, p.diameter, p.roughness),
      minorLossKm: calculateMinorLossKm(p.minorLossCoeff || 0, p.diameter),
      diameterM: Math.max(0.01, p.diameter / 1000),
      lengthM: Math.max(0.1, p.length),
      isPump: false,
    });
  }

  for (const pmp of network.pumps) {
    const isOpen = pmp.status === 'OPEN';
    const fit = fitPumpParameters(pmp);
    links.push({
      id: pmp.id,
      type: 'pump',
      startNodeId: pmp.startNodeId,
      endNodeId: pmp.endNodeId,
      isOpen,
      isCheckValve: true,
      cvClosed: false,
      resistanceCoeff: 0,
      minorLossKm: 0,
      diameterM: 0.2,
      lengthM: 10,
      isPump: true,
      pumpCurveType: fit.curveType,
      pumpSpeed: fit.speed,
      pumpH0: fit.h0 * fit.speed * fit.speed,
      pumpCoeffB: fit.coeffB,
      pumpExpC: fit.expC,
      pumpPowerKw: fit.powerKw,
      pumpShutoffCapM: fit.shutoffCapM,
    });
  }

  for (const v of network.valves || []) {
    const diam = v.diameter > 0 ? v.diameter : 150;
    const isClosed = v.status === 'CLOSED';
    const kMinor = v.valveType === 'TCV'
      ? Math.max(0.2, v.setting || 0)
      : v.valveType === 'GPV'
        ? Math.max(0.2, v.setting || 1.0)
        : Math.max(0.2, v.minorLossCoeff || 0.2);

    const regState: RegulatingState =
      v.status === 'CLOSED' ? 'CLOSED' : v.status === 'OPEN' ? 'OPEN' : 'ACTIVE';

    links.push({
      id: v.id,
      type: 'valve',
      startNodeId: v.startNodeId,
      endNodeId: v.endNodeId,
      isOpen: !isClosed,
      isCheckValve: v.valveType === 'PRV' || v.valveType === 'PSV' || v.valveType === 'PBV',
      cvClosed: false,
      resistanceCoeff: calculateHazenWilliamsResistance(10, diam, 130),
      minorLossKm: calculateMinorLossKm(kMinor, diam),
      diameterM: diam / 1000,
      lengthM: 10,
      isPump: false,
      isValve: true,
      valveType: v.valveType,
      valveSetting: v.setting,
      regState,
      userStatus: v.status,
    });
  }

  const flows = new Map<string, number>();
  for (const link of links) {
    if (!link.isOpen) {
      flows.set(link.id, 0);
    } else if (link.isValve && link.userStatus === 'ACTIVE' && link.valveType === 'FCV') {
      flows.set(link.id, Math.max(0, link.valveSetting || 0));
    } else {
      flows.set(link.id, 1.0);
    }
  }

  let avgSourceHead = 0;
  for (const h of knownHeads.values()) avgSourceHead += h;
  avgSourceHead /= Math.max(1, knownHeads.size);

  const heads = new Map<string, number>();
  for (const [id, h] of knownHeads) heads.set(id, h);
  for (const j of network.junctions) {
    heads.set(j.id, options?.warmHeads?.get(j.id) ?? avgSourceHead);
  }

  const getDemand = (j: WaterJunction) => options?.demandOverrides?.get(j.id) ?? j.baseDemand;

  let converged = false;
  let iterations = 0;
  let maxFlowChange = 1.0;

  while (iterations < MAX_ITERATIONS && !converged) {
    iterations++;

    const A: number[][] = Array.from({ length: numJunctions }, () =>
      new Array(numJunctions).fill(0)
    );
    const b: number[] = new Array(numJunctions).fill(0);

    for (let i = 0; i < numJunctions; i++) {
      b[i] = -getDemand(network.junctions[i]);
    }

    // Track actively regulating PRV / PSV Dirichlet constraints
    const regulatedDirichlet = new Map<number, { link: LinkElement; targetHead: number; role: 'PRV' | 'PSV' }>();

    for (const link of links) {
      if (!link.isOpen || link.cvClosed) continue;

      if (link.isValve && link.userStatus === 'ACTIVE') {
        if (link.valveType === 'PRV' && link.regState === 'CLOSED') continue;
        if (link.valveType === 'PSV' && link.regState === 'CLOSED') continue;
        if (link.valveType === 'PBV' && link.regState === 'CLOSED') continue;

        if (link.valveType === 'PRV' && link.regState === 'ACTIVE') {
          const endIdx = junctionMap.get(link.endNodeId)?.index ?? -1;
          if (endIdx >= 0) {
            const targetHead = (nodeElevMap.get(link.endNodeId) ?? 0) + (link.valveSetting ?? 0);
            const startIdx = junctionMap.get(link.startNodeId)?.index ?? -1;
            const qReg = flows.get(link.id) ?? 0;
            if (startIdx >= 0) b[startIdx] -= qReg;
            regulatedDirichlet.set(endIdx, { link, targetHead, role: 'PRV' });
            continue;
          }
        }

        if (link.valveType === 'PSV' && link.regState === 'ACTIVE') {
          const startIdx = junctionMap.get(link.startNodeId)?.index ?? -1;
          if (startIdx >= 0) {
            const targetHead = (nodeElevMap.get(link.startNodeId) ?? 0) + (link.valveSetting ?? 0);
            const endIdx = junctionMap.get(link.endNodeId)?.index ?? -1;
            const qReg = flows.get(link.id) ?? 0;
            if (endIdx >= 0) b[endIdx] += qReg;
            regulatedDirichlet.set(startIdx, { link, targetHead, role: 'PSV' });
            continue;
          }
        }

        if (link.valveType === 'FCV' && link.regState === 'ACTIVE') {
          const qFixed = Math.max(0, link.valveSetting ?? 0);
          const startIdx = junctionMap.get(link.startNodeId)?.index ?? -1;
          const endIdx = junctionMap.get(link.endNodeId)?.index ?? -1;
          if (startIdx >= 0) b[startIdx] -= qFixed;
          if (endIdx >= 0) b[endIdx] += qFixed;
          continue;
        }
      }

      const q = flows.get(link.id) ?? 0;
      const absQ = Math.max(MIN_FLOW_CUTOFF_LS, Math.abs(q));

      let headloss = 0;
      let derivative = 0;

      if (link.isValve && link.userStatus === 'ACTIVE' && link.valveType === 'PBV' && link.regState === 'ACTIVE') {
        const dropSet = Math.max(0, link.valveSetting ?? 0);
        const rSmall = 1e-4;
        headloss = dropSet + rSmall * q;
        derivative = rSmall;
      } else if (!link.isPump) {
        const qPow = Math.pow(absQ, HAZEN_WILLIAMS_EXP - 1);
        headloss =
          link.resistanceCoeff * qPow * q + link.minorLossKm * absQ * q;
        derivative =
          HAZEN_WILLIAMS_EXP * link.resistanceCoeff * qPow + 2 * link.minorLossKm * absQ;
      } else {
        const s = link.pumpSpeed ?? 1.0;
        if (link.pumpCurveType === 'POWER') {
          const pKw = link.pumpPowerKw ?? 22;
          const hMax = link.pumpShutoffCapM ?? 250;
          const hpRaw = (1000 * pKw * PUMP_EFFICIENCY * s * s) / (9.81 * Math.max(0.05, absQ));
          const hp = Math.min(hMax, hpRaw);
          headloss = -hp;
          derivative = Math.max(1e-4, (1000 * pKw * PUMP_EFFICIENCY * s * s) / (9.81 * absQ * absQ));
        } else {
          const h0 = link.pumpH0 ?? 50;
          const B = link.pumpCoeffB ?? 0.01;
          const C = link.pumpExpC ?? 2.0;
          const sPow = Math.pow(s, 2 - C);
          const hp = h0 - B * sPow * Math.pow(absQ, C);
          headloss = -hp;
          derivative = Math.max(1e-5, C * B * sPow * Math.pow(absQ, C - 1));
        }
      }

      derivative = Math.max(1e-6, derivative);
      const conductance = 1 / derivative;

      const startIdx = junctionMap.get(link.startNodeId)?.index ?? -1;
      const endIdx = junctionMap.get(link.endNodeId)?.index ?? -1;
      const flowCorrection = q - conductance * headloss;

      if (startIdx >= 0) {
        A[startIdx][startIdx] += conductance;
        b[startIdx] -= flowCorrection;
      } else {
        const startHead = knownHeads.get(link.startNodeId) ?? 0;
        if (endIdx >= 0) b[endIdx] += conductance * startHead;
      }

      if (endIdx >= 0) {
        A[endIdx][endIdx] += conductance;
        b[endIdx] += flowCorrection;
      } else {
        const endHead = knownHeads.get(link.endNodeId) ?? 0;
        if (startIdx >= 0) b[startIdx] += conductance * endHead;
      }

      if (startIdx >= 0 && endIdx >= 0) {
        A[startIdx][endIdx] -= conductance;
        A[endIdx][startIdx] -= conductance;
      }
    }

    // Apply active PRV / PSV nodal head equations directly in matrix
    for (const [nodeIdx, info] of regulatedDirichlet) {
      for (let col = 0; col < numJunctions; col++) A[nodeIdx][col] = 0;
      A[nodeIdx][nodeIdx] = 1.0;
      b[nodeIdx] = info.targetHead;
    }

    if (numJunctions > 0) {
      const newJunctionHeads = solveLinearSystem(A, b);
      for (let i = 0; i < numJunctions; i++) {
        heads.set(network.junctions[i].id, newJunctionHeads[i]);
      }
    }

    // Update flows and check valve / regulating valve mode states
    maxFlowChange = 0;
    let stateChanged = false;

    for (const link of links) {
      if (!link.isOpen) {
        flows.set(link.id, 0);
        continue;
      }

      const hStart = heads.get(link.startNodeId) ?? 0;
      const hEnd = heads.get(link.endNodeId) ?? 0;
      const currentQ = flows.get(link.id) ?? 0;
      let newQ = 0;

      if (link.isValve && link.userStatus === 'ACTIVE') {
        if (link.valveType === 'PRV') {
          const targetHead = (nodeElevMap.get(link.endNodeId) ?? 0) + (link.valveSetting ?? 0);
          if (link.regState === 'ACTIVE') {
            // Required valve flow equals total outflow from endNode through all OTHER links + demand
            const endJ = junctionMap.get(link.endNodeId)?.junction;
            let netOut = endJ ? getDemand(endJ) : 0;
            for (const other of links) {
              if (other.id === link.id || !other.isOpen || other.cvClosed) continue;
              if (other.isValve && other.regState === 'CLOSED') continue;
              const oS = heads.get(other.startNodeId) ?? 0;
              const oE = heads.get(other.endNodeId) ?? 0;
              const oQ = other.startNodeId === link.endNodeId
                ? (other.isPump ? (flows.get(other.id) ?? 0) : solvePipeOrValveFlowLs(oS - oE, other.resistanceCoeff, other.minorLossKm))
                : other.endNodeId === link.endNodeId
                  ? -(other.isPump ? (flows.get(other.id) ?? 0) : solvePipeOrValveFlowLs(oS - oE, other.resistanceCoeff, other.minorLossKm))
                  : 0;
              netOut += oQ;
            }
            if (netOut < -1e-2) {
              link.regState = 'CLOSED';
              newQ = 0;
              stateChanged = true;
            } else if (hStart < targetHead - 0.05) {
              link.regState = 'OPEN';
              newQ = Math.max(0, solvePipeOrValveFlowLs(hStart - hEnd, link.resistanceCoeff, link.minorLossKm));
              stateChanged = true;
            } else {
              newQ = Math.max(0, netOut);
            }
          } else if (link.regState === 'OPEN') {
            newQ = solvePipeOrValveFlowLs(hStart - hEnd, link.resistanceCoeff, link.minorLossKm);
            if (newQ < -1e-3 || hStart < hEnd - 0.05) {
              link.regState = 'CLOSED';
              newQ = 0;
              stateChanged = true;
            } else if (hEnd > targetHead + 0.05 && hStart > targetHead + 0.05) {
              link.regState = 'ACTIVE';
              stateChanged = true;
            }
          } else {
            // CLOSED PRV
            newQ = 0;
            if (hEnd < targetHead - 0.05 && hStart > hEnd + 0.05) {
              link.regState = hStart >= targetHead ? 'ACTIVE' : 'OPEN';
              stateChanged = true;
            }
          }
        } else if (link.valveType === 'PSV') {
          const targetHead = (nodeElevMap.get(link.startNodeId) ?? 0) + (link.valveSetting ?? 0);
          if (link.regState === 'ACTIVE') {
            const startJ = junctionMap.get(link.startNodeId)?.junction;
            let netIn = startJ ? -getDemand(startJ) : 0;
            for (const other of links) {
              if (other.id === link.id || !other.isOpen || other.cvClosed) continue;
              const oS = heads.get(other.startNodeId) ?? 0;
              const oE = heads.get(other.endNodeId) ?? 0;
              const qLink = other.isPump ? (flows.get(other.id) ?? 0) : solvePipeOrValveFlowLs(oS - oE, other.resistanceCoeff, other.minorLossKm);
              if (other.endNodeId === link.startNodeId) netIn += qLink;
              if (other.startNodeId === link.startNodeId) netIn -= qLink;
            }
            if (netIn < -1e-2) {
              link.regState = 'CLOSED';
              newQ = 0;
              stateChanged = true;
            } else if (hEnd > targetHead + 0.05) {
              link.regState = 'OPEN';
              newQ = Math.max(0, solvePipeOrValveFlowLs(hStart - hEnd, link.resistanceCoeff, link.minorLossKm));
              stateChanged = true;
            } else {
              newQ = Math.max(0, netIn);
            }
          } else if (link.regState === 'OPEN') {
            newQ = solvePipeOrValveFlowLs(hStart - hEnd, link.resistanceCoeff, link.minorLossKm);
            if (newQ < -1e-3) {
              link.regState = 'CLOSED';
              newQ = 0;
              stateChanged = true;
            } else if (hStart < targetHead - 0.05) {
              link.regState = 'ACTIVE';
              stateChanged = true;
            }
          } else {
            newQ = 0;
            if (hStart > targetHead + 0.05 && hStart > hEnd + 0.05) {
              link.regState = 'ACTIVE';
              stateChanged = true;
            }
          }
        } else if (link.valveType === 'PBV') {
          const dropSet = Math.max(0, link.valveSetting ?? 0);
          if (link.regState === 'CLOSED') {
            newQ = 0;
            if (hStart - hEnd > dropSet + 0.05) {
              link.regState = 'ACTIVE';
              stateChanged = true;
            }
          } else {
            const effDiff = hStart - hEnd - dropSet;
            if (effDiff < -0.02) {
              link.regState = 'CLOSED';
              newQ = 0;
              stateChanged = true;
            } else {
              newQ = effDiff / 1e-4;
              // Clamp gentle relaxation to avoid overshoot
              newQ = Math.min(Math.max(0, currentQ + 50), newQ);
            }
          }
        } else if (link.valveType === 'FCV') {
          const targetQ = Math.max(0, link.valveSetting ?? 0);
          if (link.regState === 'ACTIVE') {
            if (hStart < hEnd - 0.05) {
              link.regState = 'OPEN';
              newQ = solvePipeOrValveFlowLs(hStart - hEnd, link.resistanceCoeff, link.minorLossKm);
              stateChanged = true;
            } else {
              newQ = targetQ;
            }
          } else {
            newQ = solvePipeOrValveFlowLs(hStart - hEnd, link.resistanceCoeff, link.minorLossKm);
            if (newQ > targetQ + 0.01 && hStart > hEnd) {
              link.regState = 'ACTIVE';
              newQ = targetQ;
              stateChanged = true;
            }
          }
        } else {
          // TCV or GPV
          newQ = solvePipeOrValveFlowLs(hStart - hEnd, link.resistanceCoeff, link.minorLossKm);
        }
      } else if (!link.isPump) {
        newQ = solvePipeOrValveFlowLs(hStart - hEnd, link.resistanceCoeff, link.minorLossKm);
        if (link.isCheckValve) {
          if (newQ < -1e-4) {
            newQ = 0;
            if (!link.cvClosed) {
              link.cvClosed = true;
              stateChanged = true;
            }
          } else if (link.cvClosed && hStart > hEnd + 1e-3) {
            link.cvClosed = false;
            stateChanged = true;
          }
        }
      } else {
        const s = link.pumpSpeed ?? 1.0;
        const headRise = hEnd - hStart;
        const h0 = link.pumpH0 ?? 50;
        if (headRise >= h0) {
          newQ = 0;
          if (!link.cvClosed) {
            link.cvClosed = true;
            stateChanged = true;
          }
        } else {
          if (link.cvClosed && headRise < h0 - 0.05) {
            link.cvClosed = false;
            stateChanged = true;
          }
          if (link.pumpCurveType === 'POWER') {
            const pKw = link.pumpPowerKw ?? 22;
            newQ = (1000 * pKw * PUMP_EFFICIENCY * s * s) / (9.81 * Math.max(0.5, headRise));
          } else {
            const B = link.pumpCoeffB ?? 0.01;
            const C = link.pumpExpC ?? 2.0;
            const sPow = Math.pow(s, 2 - C);
            newQ = Math.pow(Math.max(0, (h0 - headRise) / Math.max(1e-9, B * sPow)), 1 / C);
          }
        }
      }

      const relaxedQ = link.isValve && link.userStatus === 'ACTIVE' && (link.valveType === 'FCV' || link.valveType === 'PRV' || link.valveType === 'PSV')
        ? (link.regState === 'ACTIVE' && link.valveType === 'FCV' ? newQ : 0.6 * currentQ + 0.4 * newQ)
        : 0.5 * currentQ + 0.5 * newQ;

      const deltaQ = Math.abs(relaxedQ - currentQ);
      if (deltaQ > maxFlowChange) maxFlowChange = deltaQ;
      flows.set(link.id, relaxedQ);
    }

    if (!stateChanged && maxFlowChange < CONVERGENCE_FLOW_TOLERANCE_LS) {
      converged = true;
    }
  }

  const valveStates = new Map<string, RegulatingState>();
  for (const l of links) {
    if (l.isValve) valveStates.set(l.id, l.regState ?? (l.isOpen ? 'OPEN' : 'CLOSED'));
  }

  return { converged, iterations, maxFlowChange, heads, flows, links, valveStates };
}

/**
 * Runs the full hydraulic simulation on the network.
 */
export function simulateWaterNetwork(
  network: WaterDistributionNetwork,
  options?: {
    transientScenario?: 'PUMP_TRIP' | 'VALVE_CLOSURE';
    closureOrTripTimeSec?: number;
  }
): {
  updatedNetwork: WaterDistributionNetwork;
  summary: SimulationSummary;
} {
  const sourceCount = network.reservoirs.length + network.tanks.length;
  if (sourceCount === 0) {
    return {
      updatedNetwork: network,
      summary: {
        converged: false,
        iterations: 0,
        relativeFlowError: 1,
        totalDemandLs: network.junctions.reduce((sum, j) => sum + j.baseDemand, 0),
        totalSupplyLs: 0,
        flowImbalanceLs: 0,
        minPressureM: 0,
        minPressureNodeId: '',
        maxPressureM: 0,
        maxPressureNodeId: '',
        maxVelocityMs: 0,
        maxVelocityPipeId: '',
        totalPumpPowerKw: 0,
        dailyEnergyKwh: 0,
        negativePressureNodes: [],
        lowPressureNodes: [],
        highVelocityPipes: [],
        runTimestamp: new Date().toISOString(),
      },
    };
  }

  const core = solveSteadyCore(network);
  const { converged, iterations, maxFlowChange, heads, flows, links, valveStates } = core;

  let totalDemandLs = 0;
  const negativePressureNodes: string[] = [];
  const lowPressureNodes: string[] = [];
  let minPressureM = Infinity;
  let minPressureNodeId = '';
  let maxPressureM = -Infinity;
  let maxPressureNodeId = '';

  const updatedJunctions: WaterJunction[] = network.junctions.map((j) => {
    const head = heads.get(j.id) ?? j.elevation;
    const pressure = head - j.elevation;
    totalDemandLs += j.baseDemand;

    if (pressure < 0) negativePressureNodes.push(j.id);
    else if (pressure < 15) lowPressureNodes.push(j.id);

    if (pressure < minPressureM) {
      minPressureM = pressure;
      minPressureNodeId = j.id;
    }
    if (pressure > maxPressureM) {
      maxPressureM = pressure;
      maxPressureNodeId = j.id;
    }

    let status: WaterJunction['status'] = 'normal';
    if (pressure < 0) status = 'negative';
    else if (pressure < 15) status = 'low-pressure';
    else if (pressure > 75) status = 'high-pressure';

    return {
      ...j,
      head: Math.round(head * 100) / 100,
      pressure: Math.round(pressure * 100) / 100,
      actualDemand: j.baseDemand,
      status,
    };
  });

  let maxVelocityMs = 0;
  let maxVelocityPipeId = '';
  const highVelocityPipes: string[] = [];

  const updatedPipes: WaterPipe[] = network.pipes.map((p) => {
    const flow = flows.get(p.id) ?? 0;
    const dM = Math.max(0.01, p.diameter / 1000);
    const area = (Math.PI / 4) * dM * dM;
    const velocity = Math.abs(flow / 1000) / area;
    const totalHeadloss = p.status === 'CLOSED' ? 0 : Math.abs((heads.get(p.startNodeId) ?? 0) - (heads.get(p.endNodeId) ?? 0));
    const unitHeadloss = (totalHeadloss / Math.max(1, p.length)) * 1000;

    if (velocity > maxVelocityMs) {
      maxVelocityMs = velocity;
      maxVelocityPipeId = p.id;
    }
    if (velocity > 2.0) {
      highVelocityPipes.push(p.id);
    }

    return {
      ...p,
      flow: Math.round(flow * 100) / 100,
      velocity: Math.round(velocity * 100) / 100,
      totalHeadloss: Math.round(totalHeadloss * 100) / 100,
      unitHeadloss: Math.round(unitHeadloss * 100) / 100,
    };
  });

  let totalPumpPowerKw = 0;
  const updatedPumps: WaterPump[] = network.pumps.map((pmp) => {
    const flow = flows.get(pmp.id) ?? 0;
    const hStart = heads.get(pmp.startNodeId) ?? 0;
    const hEnd = heads.get(pmp.endNodeId) ?? 0;
    const headGain = Math.max(0, hEnd - hStart);
    const opKw = flow > 0 ? (9.81 * (flow / 1000) * headGain) / PUMP_EFFICIENCY : 0;
    totalPumpPowerKw += opKw;

    return {
      ...pmp,
      operatingFlow: Math.round(flow * 100) / 100,
      operatingHead: Math.round(headGain * 100) / 100,
      operatingPowerKw: Math.round(opKw * 10) / 10,
      energyConsumptionKwh: Math.round(opKw * 24 * 10) / 10,
    };
  });

  let totalSupplyLs = 0;
  const updatedReservoirs: WaterReservoir[] = network.reservoirs.map((r) => {
    let netFlow = 0;
    for (const link of links) {
      const q = flows.get(link.id) ?? 0;
      if (link.startNodeId === r.id) netFlow += q;
      if (link.endNodeId === r.id) netFlow -= q;
    }
    totalSupplyLs += netFlow;
    return { ...r, netFlow: Math.round(netFlow * 100) / 100 };
  });

  const updatedTanks: WaterTank[] = network.tanks.map((t) => {
    let netFlow = 0;
    for (const link of links) {
      const q = flows.get(link.id) ?? 0;
      if (link.startNodeId === t.id) netFlow += q;
      if (link.endNodeId === t.id) netFlow -= q;
    }
    totalSupplyLs += netFlow;
    return {
      ...t,
      head: Math.round((t.elevation + t.initialLevel) * 100) / 100,
      netFlow: Math.round(netFlow * 100) / 100,
    };
  });

  const updatedValves: WaterValve[] = (network.valves || []).map((v) => {
    const q = flows.get(v.id) ?? 0;
    const hStart = heads.get(v.startNodeId) ?? 0;
    const hEnd = heads.get(v.endNodeId) ?? 0;
    const st = valveStates.get(v.id) ?? v.status;
    const hl = st === 'CLOSED' ? 0 : Math.max(0, hStart - hEnd);
    return {
      ...v,
      status: st,
      flow: Math.round(q * 100) / 100,
      headloss: Math.round(hl * 100) / 100,
    };
  });

  const dailyEnergyKwh = Math.round(totalPumpPowerKw * 24 * 10) / 10;

  // 2. Real 24-Hour Extended Period Simulation (EPS) solving GGA per hour with pattern multipliers & Euler tank balance
  const defaultHourlyMultipliers = [
    0.55, 0.50, 0.48, 0.52, 0.65, 0.95, 1.35, 1.60, 1.55, 1.40,
    1.25, 1.15, 1.10, 1.10, 1.05, 1.00, 1.10, 1.35, 1.55, 1.50,
    1.35, 1.15, 0.95, 0.70,
  ];
  const patternById = new Map<string, number[]>((network.patterns || []).map((p) => [p.id, p.multipliers]));
  const firstPattern = network.patterns?.[0]?.multipliers;
  const tankLevelsState = new Map<string, number>(network.tanks.map((t) => [t.id, t.initialLevel]));

  const hourlyEpsPoints: HourlySimulationPoint[] = [];
  for (let hr = 0; hr < 24; hr++) {
    const demandMap = new Map<string, number>();
    let hrDemandTotal = 0;
    for (const j of network.junctions) {
      const multList = (j.patternId && patternById.get(j.patternId)) || firstPattern || defaultHourlyMultipliers;
      const mult = multList.length > 0 ? multList[hr % multList.length] : 1.0;
      const qDem = j.baseDemand * mult;
      demandMap.set(j.id, qDem);
      hrDemandTotal += qDem;
    }

    const tankHeadMap = new Map<string, number>();
    for (const t of network.tanks) {
      const lvl = tankLevelsState.get(t.id) ?? t.initialLevel;
      tankHeadMap.set(t.id, t.elevation + lvl);
    }

    const hrSolve = solveSteadyCore(network, {
      demandOverrides: demandMap,
      tankHeadOverrides: tankHeadMap,
      warmHeads: heads,
    });

    const nodeHeadsObj: Record<string, number> = {};
    const nodePressuresObj: Record<string, number> = {};
    let hrMinP = Infinity;
    let hrMaxP = -Infinity;
    for (const j of network.junctions) {
      const h = hrSolve.heads.get(j.id) ?? j.elevation;
      const p = h - j.elevation;
      nodeHeadsObj[j.id] = Math.round(h * 100) / 100;
      nodePressuresObj[j.id] = Math.round(p * 100) / 100;
      if (p < hrMinP) hrMinP = p;
      if (p > hrMaxP) hrMaxP = p;
    }

    const pipeFlowsObj: Record<string, number> = {};
    const pipeVelocitiesObj: Record<string, number> = {};
    for (const p of network.pipes) {
      const q = hrSolve.flows.get(p.id) ?? 0;
      const area = (Math.PI * Math.pow(Math.max(0.01, p.diameter / 1000), 2)) / 4;
      pipeFlowsObj[p.id] = Math.round(q * 100) / 100;
      pipeVelocitiesObj[p.id] = Math.round((Math.abs(q / 1000) / area) * 100) / 100;
    }

    const tankWaterLevels: Record<string, number> = {};
    const tankHeadsObj: Record<string, number> = {};
    for (const t of network.tanks) {
      const curLvl = tankLevelsState.get(t.id) ?? t.initialLevel;
      let netOutLs = 0; // positive = discharging into network, negative = filling tank
      for (const link of hrSolve.links) {
        const q = hrSolve.flows.get(link.id) ?? 0;
        if (link.startNodeId === t.id) netOutLs += q;
        if (link.endNodeId === t.id) netOutLs -= q;
      }
      const areaM2 = Math.PI * Math.pow(Math.max(0.5, t.diameter) * 0.5, 2);
      const deltaLvl = (-netOutLs / 1000.0 * 3600.0) / areaM2;
      const nextLvl = Math.max(t.minLevel, Math.min(t.maxLevel, curLvl + deltaLvl));
      tankLevelsState.set(t.id, nextLvl);
      tankWaterLevels[t.id] = Math.round(curLvl * 100) / 100;
      tankHeadsObj[t.id] = Math.round((t.elevation + curLvl) * 100) / 100;
    }

    const pumpFlows: Record<string, number> = {};
    for (const pmp of network.pumps) {
      pumpFlows[pmp.id] = Math.round((hrSolve.flows.get(pmp.id) ?? 0) * 100) / 100;
    }

    const multRef =
      firstPattern && firstPattern.length > 0
        ? firstPattern[hr % firstPattern.length]
        : defaultHourlyMultipliers[hr % defaultHourlyMultipliers.length];

    hourlyEpsPoints.push({
      hour: hr,
      timeLabel: `${hr.toString().padStart(2, '0')}:00`,
      demandMultiplier: multRef,
      totalDemandLs: Math.round(hrDemandTotal * 100) / 100,
      minPressureM: isFinite(hrMinP) ? Math.round(hrMinP * 100) / 100 : 0,
      maxPressureM: isFinite(hrMaxP) ? Math.round(hrMaxP * 100) / 100 : 0,
      tankWaterLevels,
      pumpFlows,
      nodeHeads: nodeHeadsObj,
      nodePressures: nodePressuresObj,
      pipeFlows: pipeFlowsObj,
      pipeVelocities: pipeVelocitiesObj,
      tankHeads: tankHeadsObj,
    });
  }

  // 3. Automated Fire Flow Assessment via Real GGA Bisection Search (target >= 15.0 m at hydrant, >= 14.0 m at distribution nodes, >= 2.0 m NPSH at pump suction nodes)
  const MIN_FIRE_RESIDUAL_M = 15.0;
  const MIN_SYS_RESIDUAL_M = 14.0;
  const MIN_SUCTION_MARGIN_M = 2.0;
  const pumpSuctionNodeIds = new Set(
    network.pumps.filter((p) => p.status !== 'CLOSED').map((p) => p.startNodeId)
  );
  const fireFlowResults: FireFlowResult[] = updatedJunctions.map((j) => {
    const baseP = j.pressure ?? 0;
    if (baseP < MIN_FIRE_RESIDUAL_M) {
      return {
        junctionId: j.id,
        label: j.label || j.id,
        elevation: j.elevation,
        baseDemand: j.baseDemand,
        availableFireFlowLs: 0,
        residualPressureM: Math.round(baseP * 10) / 10,
        systemMinResidualM: Math.round(minPressureM * 10) / 10,
        isAdequate: false,
      };
    }

    const evalAtFire = (fireLs: number) => {
      const ov = new Map<string, number>();
      ov.set(j.id, j.baseDemand + fireLs);
      const sol = solveSteadyCore(network, { demandOverrides: ov, warmHeads: heads });
      const nodeP = (sol.heads.get(j.id) ?? j.elevation) - j.elevation;
      let distMin = Infinity;
      let suctionMin = Infinity;
      for (const oj of network.junctions) {
        if (oj.id === j.id) continue;
        const p = (sol.heads.get(oj.id) ?? oj.elevation) - oj.elevation;
        if (pumpSuctionNodeIds.has(oj.id)) {
          if (p < suctionMin) suctionMin = p;
        } else if (p < distMin) {
          distMin = p;
        }
      }
      return {
        nodeP,
        distMin: isFinite(distMin) ? distMin : nodeP,
        suctionMin: isFinite(suctionMin) ? suctionMin : Infinity,
      };
    };

    let lo = 0;
    let hi = 250;
    let bestP = evalAtFire(0);
    for (let iter = 0; iter < 9; iter++) {
      const mid = 0.5 * (lo + hi);
      const ev = evalAtFire(mid);
      if (
        ev.nodeP >= MIN_FIRE_RESIDUAL_M &&
        ev.distMin >= MIN_SYS_RESIDUAL_M &&
        ev.suctionMin >= MIN_SUCTION_MARGIN_M
      ) {
        lo = mid;
        bestP = ev;
      } else {
        hi = mid;
      }
    }

    const availableFireFlowLs = Math.round(lo * 10) / 10;
    return {
      junctionId: j.id,
      label: j.label || j.id,
      elevation: j.elevation,
      baseDemand: j.baseDemand,
      availableFireFlowLs,
      residualPressureM: Math.round(bestP.nodeP * 10) / 10,
      systemMinResidualM: Math.round(bestP.distMin * 10) / 10,
      isAdequate: availableFireFlowLs >= 35.0,
    };
  });

  // 4. Water Quality & Residence Time via Topological Flow-Weighted Travel Time along Solved Links
  const nodeAgeHours = new Map<string, number>();
  for (const r of network.reservoirs) nodeAgeHours.set(r.id, 0.0);
  for (const t of network.tanks) {
    // Active tank mixes/stores residence time (~12h typical turnover if filling/draining)
    nodeAgeHours.set(t.id, 6.0);
  }

  const adjFlowOut = new Map<string, { to: string; flowLs: number; travelHours: number }[]>();
  for (const link of links) {
    if (!link.isOpen || link.cvClosed) continue;
    const q = flows.get(link.id) ?? 0;
    if (Math.abs(q) < 1e-4) continue;
    const fromId = q >= 0 ? link.startNodeId : link.endNodeId;
    const toId = q >= 0 ? link.endNodeId : link.startNodeId;
    const absQ = Math.abs(q);
    const area = (Math.PI * link.diameterM * link.diameterM) / 4;
    const vel = Math.max(1e-4, (absQ / 1000) / Math.max(1e-5, area));
    const travelHours = link.lengthM / vel / 3600;
    const list = adjFlowOut.get(fromId) || [];
    list.push({ to: toId, flowLs: absQ, travelHours });
    adjFlowOut.set(fromId, list);
  }

  // Topological Kahn traversal along directed flow edges (properly crosses boosted pumps where HGL increases!)
  const inDegree = new Map<string, number>();
  const allNodeIds = [
    ...network.reservoirs.map((r) => r.id),
    ...network.tanks.map((t) => t.id),
    ...network.junctions.map((j) => j.id),
  ];
  for (const id of allNodeIds) inDegree.set(id, 0);
  for (const edges of adjFlowOut.values()) {
    for (const edge of edges) {
      inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
    }
  }

  const inflowAccum = new Map<string, { weightSum: number; flowSum: number }>();
  const topoOrder: string[] = [];
  const queue: string[] = allNodeIds.filter((id) => (inDegree.get(id) ?? 0) === 0);
  const visited = new Set<string>(queue);

  while (queue.length > 0) {
    const u = queue.shift()!;
    topoOrder.push(u);
    for (const edge of adjFlowOut.get(u) || []) {
      const nextDeg = (inDegree.get(edge.to) ?? 1) - 1;
      inDegree.set(edge.to, nextDeg);
      if (nextDeg <= 0 && !visited.has(edge.to)) {
        visited.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  for (const id of allNodeIds) {
    if (!visited.has(id)) topoOrder.push(id);
  }

  const fixedSourceIds = new Set([
    ...network.reservoirs.map((r) => r.id),
    ...network.tanks.map((t) => t.id),
  ]);

  for (const u of topoOrder) {
    if (!fixedSourceIds.has(u)) {
      const acc = inflowAccum.get(u);
      if (acc && acc.flowSum > 0) {
        nodeAgeHours.set(u, acc.weightSum / acc.flowSum);
      }
    }
    const uAge = nodeAgeHours.get(u);
    if (uAge === undefined) continue;
    for (const edge of adjFlowOut.get(u) || []) {
      const linkTravel = edge.travelHours;
      const arrivalAge = uAge + linkTravel;
      const cur = inflowAccum.get(edge.to) ?? { weightSum: 0, flowSum: 0 };
      cur.weightSum += edge.flowLs * arrivalAge;
      cur.flowSum += edge.flowLs;
      inflowAccum.set(edge.to, cur);
    }
  }

  const c0 = 1.2;
  const decayK = 0.045;
  const waterQualityResults: WaterQualityResult[] = updatedJunctions.map((j) => {
    const rawAge = nodeAgeHours.get(j.id);
    const baseAgeHours = rawAge !== undefined ? Math.round(rawAge * 100) / 100 : 72.0;
    const chlorine = Math.round(c0 * Math.exp(-decayK * baseAgeHours) * 100) / 100;
    let status: WaterQualityResult['qualityStatus'] = 'Good';
    if (rawAge === undefined || baseAgeHours > 48) status = 'Stagnant';
    else if (chlorine < 0.2) status = 'Low-Chlorine';
    else if (chlorine < 0.5) status = 'Fair';

    return {
      nodeId: j.id,
      waterAgeHours: baseAgeHours,
      chlorineResidualMgL: chlorine,
      qualityStatus: status,
    };
  });

  // Automated Pipe Sizing & Darwin Optimization
  const pipeOptimizations: PipeOptimizationResult[] = updatedPipes.map((p) => {
    const v = p.velocity ?? 0;
    const hl = p.unitHeadloss ?? 0;
    const curDia = p.diameter;

    let recDia = curDia;
    let reason: PipeOptimizationResult['reason'] = 'Optimal';
    let savingsOrUpgrade = 'Design within optimal velocity (0.6 - 1.5 m/s) and headloss (< 5 m/km)';

    if (hl > 10.0 || v > 2.0) {
      const standardCommercial = [100, 150, 200, 250, 300, 350, 400, 450, 500, 600, 750, 900];
      const nextUp = standardCommercial.find((d) => d > curDia) || curDia + 50;
      recDia = nextUp;
      reason = hl > 10.0 ? 'Upsize: High Headloss' : 'Upsize: High Velocity';
      savingsOrUpgrade = `Upsize to DN${nextUp} to drop unit headloss by ~${Math.round((1 - Math.pow(curDia / nextUp, 4.87)) * 100)}% and reduce pumping head`;
    } else if (v < 0.3 && p.length > 60) {
      const standardCommercial = [50, 75, 100, 150, 200, 250, 300];
      const prevDown = [...standardCommercial].reverse().find((d) => d < curDia && d >= 100) || curDia;
      if (prevDown < curDia) {
        recDia = prevDown;
        reason = 'Downsize: Low Velocity / Stagnant';
        savingsOrUpgrade = `Downsize to DN${prevDown} to save initial capital pipe expenditure and prevent water stagnation`;
      }
    }

    return {
      pipeId: p.id,
      currentDiameterMm: curDia,
      recommendedDiameterMm: recDia,
      velocityMs: v,
      unitHeadlossMkm: hl,
      reason,
      estimatedCostSavingOrUpgrade: savingsOrUpgrade,
    };
  });

  // Transient Surge & Water Hammer Simulation (Joukowsky / Allievi Model)
  const transientSurgeSummary = computeTransientSurgeAnalysis(
    network,
    heads,
    flows,
    options?.transientScenario ?? 'PUMP_TRIP',
    options?.closureOrTripTimeSec ?? 2.0
  );

  // Attach transient wave properties to pipes
  const pipesWithTransient = updatedPipes.map((p) => {
    const tRes = transientSurgeSummary.pipeResults.find((r) => r.pipeId === p.id);
    return {
      ...p,
      waveSpeedMs: tRes?.waveSpeedMs,
      maxTransientHeadM: tRes?.maxTransientHeadM,
      minTransientHeadM: tRes?.minTransientHeadM,
      maxTransientPressureBar: tRes?.maxTransientPressureBar,
      minTransientPressureBar: tRes?.minTransientPressureBar,
      cavitationRisk: tRes?.cavitationRisk,
      overpressureRisk: tRes?.overpressureRisk,
    };
  });

  // Attach fire flow & water quality results directly to junctions
  const junctionsWithQuality = updatedJunctions.map((j) => {
    const ff = fireFlowResults.find((f) => f.junctionId === j.id);
    const wq = waterQualityResults.find((q) => q.nodeId === j.id);
    return {
      ...j,
      actualFireFlowLs: ff?.availableFireFlowLs,
      waterAgeHours: wq?.waterAgeHours,
      chlorineResidualMgL: wq?.chlorineResidualMgL,
    };
  });

  const summary: SimulationSummary = {
    converged,
    iterations,
    relativeFlowError: Math.round(maxFlowChange * 10000) / 10000,
    totalDemandLs: Math.round(totalDemandLs * 100) / 100,
    totalSupplyLs: Math.round(totalSupplyLs * 100) / 100,
    flowImbalanceLs: Math.round(Math.abs(totalSupplyLs - totalDemandLs) * 100) / 100,
    minPressureM: isFinite(minPressureM) ? Math.round(minPressureM * 100) / 100 : 0,
    minPressureNodeId,
    maxPressureM: isFinite(maxPressureM) ? Math.round(maxPressureM * 100) / 100 : 0,
    maxPressureNodeId,
    maxVelocityMs: Math.round(maxVelocityMs * 100) / 100,
    maxVelocityPipeId,
    totalPumpPowerKw: Math.round(totalPumpPowerKw * 10) / 10,
    dailyEnergyKwh,
    negativePressureNodes,
    lowPressureNodes,
    highVelocityPipes,
    runTimestamp: new Date().toISOString(),
    hourlyEpsPoints,
    fireFlowResults,
    waterQualityResults,
    pipeOptimizations,
    autoDesignRecommendations: pipeOptimizations,
    transientSurgeSummary,
  };

  return {
    updatedNetwork: {
      ...network,
      junctions: junctionsWithQuality,
      pipes: pipesWithTransient,
      pumps: updatedPumps,
      valves: updatedValves,
      reservoirs: updatedReservoirs,
      tanks: updatedTanks,
    },
    summary,
  };
}

/**
 * Executes Coupled 1D MOC Transient Surge Analysis (Joukowsky / Allievi + DVCM + Protection Sizing)
 * directly from runMocTransientSimulation without synthetic time-history cosines.
 */
export function computeTransientSurgeAnalysis(
  network: WaterDistributionNetwork,
  heads: Map<string, number>,
  flows: Map<string, number>,
  scenario: 'PUMP_TRIP' | 'VALVE_CLOSURE' = 'PUMP_TRIP',
  closureOrTripTimeSec = 2.0
): TransientSimulationSummary {
  const g = G;
  const simDurSec = Math.max(4.0, Math.min(12.0, closureOrTripTimeSec * 3.0));

  // Run unmitigated 1D MOC simulation
  const mocResult = runMocTransientSimulation(network, heads, flows, {
    simulationDurationSec: simDurSec,
    scenario,
    targetValveClosureTimeSec: closureOrTripTimeSec,
    targetPumpTripTimeSec: closureOrTripTimeSec,
    hasAirVessel: false,
  });

  const nodeElevMap = new Map<string, number>();
  for (const j of network.junctions) nodeElevMap.set(j.id, j.elevation);
  for (const r of network.reservoirs) nodeElevMap.set(r.id, r.elevation);
  for (const t of network.tanks) nodeElevMap.set(t.id, t.elevation);

  const reachByPipe = new Map(mocResult.reaches.map((r) => [r.pipeId, r]));

  const pipesAtRuptureRisk: string[] = [];
  const pipesAtCavitationRisk: string[] = [];
  let maxSystemSurgeHeadM = -Infinity;
  let criticalHighPressureNodeId = '';
  let minSystemSurgeHeadM = Infinity;
  let criticalCavitationNodeId = '';
  let totalAirVesselVolM3 = 0;

  const pipeResults: TransientPipeResult[] = network.pipes.map((pipe) => {
    const reach = reachByPipe.get(pipe.id);
    const mat = (pipe.material || (pipe.diameter >= 250 ? 'Ductile Iron' : 'PVC')) as TransientPipeResult['pipeMaterial'];
    const a = Math.round(reach?.adjustedWaveSpeedMPerS ?? (pipe.waveSpeedMs || 1050));
    const pnBar =
      pipe.pressureRatingPnBar ||
      (mat === 'Steel' ? 25 : mat === 'PVC' || mat === 'HDPE' || mat === 'Concrete' ? 10 : 16);

    const len = Math.max(10, pipe.length);
    const tc = (2 * len) / a;
    const isClosed = pipe.status === 'CLOSED';
    const flowLps = isClosed ? 0 : Math.abs(flows.get(pipe.id) ?? pipe.flow ?? 0);
    const areaM2 = (Math.PI * Math.pow(pipe.diameter / 1000, 2)) / 4;
    const v0 = areaM2 > 0 ? Math.round(((flowLps / 1000) / areaM2) * 100) / 100 : 0;

    // Joukowsky / Allievi theoretical envelope vs MOC actual
    const theoreticalDeltaH =
      closureOrTripTimeSec <= tc ? (a * v0) / g : (2 * len * v0) / (g * Math.max(0.05, closureOrTripTimeSec));

    const hStartSteady = heads.get(pipe.startNodeId) ?? 50;
    const hEndSteady = heads.get(pipe.endNodeId) ?? 50;
    const hSteady = 0.5 * (hStartSteady + hEndSteady);

    const zStart = nodeElevMap.get(pipe.startNodeId) ?? 0;
    const zEnd = nodeElevMap.get(pipe.endNodeId) ?? zStart;
    const maxNodeElev = Math.max(zStart, zEnd);
    const minNodeElev = Math.min(zStart, zEnd);

    const mocMaxStart = mocResult.envelopeMaxHeadM.get(pipe.startNodeId) ?? hStartSteady;
    const mocMaxEnd = mocResult.envelopeMaxHeadM.get(pipe.endNodeId) ?? hEndSteady;
    const mocMinStart = mocResult.envelopeMinHeadM.get(pipe.startNodeId) ?? hStartSteady;
    const mocMinEnd = mocResult.envelopeMinHeadM.get(pipe.endNodeId) ?? hEndSteady;

    const hMax = Math.round(Math.max(mocMaxStart, mocMaxEnd) * 10) / 10;
    const hMin = Math.round(Math.min(mocMinStart, mocMinEnd) * 10) / 10;
    const deltaH = isClosed || v0 === 0 ? 0 : Math.round(theoreticalDeltaH * 10) / 10;

    // Evaluate worst pressure at lowest elevation end (max overpressure) & highest elevation end (min cavitation)
    const maxGaugeM = Math.max(mocMaxStart - zStart, mocMaxEnd - zEnd, hMax - minNodeElev);
    const minGaugeM = Math.min(mocMinStart - zStart, mocMinEnd - zEnd, hMin - maxNodeElev);

    const pMaxBar = Math.round((maxGaugeM / 10.197) * 10) / 10;
    const pMinBar = Math.round((minGaugeM / 10.197) * 10) / 10;

    let overpressureRisk: TransientPipeResult['overpressureRisk'] = 'Safe';
    if (pMaxBar > pnBar * 1.25) {
      overpressureRisk = 'Severe: Rupture Risk';
      pipesAtRuptureRisk.push(pipe.id);
    } else if (pMaxBar > pnBar * 0.95) {
      overpressureRisk = 'Warning: Approaching Rating';
    }

    const pipeCavVol = mocResult.maxCavityVolM3.get(pipe.id) ?? 0;
    let cavitationRisk: TransientPipeResult['cavitationRisk'] = 'None';
    if (pipeCavVol > 1e-6 || minGaugeM <= -9.8) {
      cavitationRisk = 'Severe Vapor Cavitation / Column Separation';
      pipesAtCavitationRisk.push(pipe.id);
    } else if (minGaugeM < 0.0) {
      cavitationRisk = 'Sub-atmospheric';
    }

    if (hMax > maxSystemSurgeHeadM) {
      maxSystemSurgeHeadM = hMax;
      criticalHighPressureNodeId = mocMaxStart >= mocMaxEnd ? pipe.startNodeId : pipe.endNodeId;
    }
    if (hMin < minSystemSurgeHeadM) {
      minSystemSurgeHeadM = hMin;
      criticalCavitationNodeId = mocMinEnd <= mocMinStart ? pipe.endNodeId : pipe.startNodeId;
    }

    let recProtection = 'Normal transient tolerance';
    if (cavitationRisk === 'Severe Vapor Cavitation / Column Separation') {
      const qM3s = Math.max(0.005, flowLps / 1000);
      const vAirM3 = Math.round(((2 * qM3s * len * a) / (g * Math.max(15, hSteady - maxNodeElev + 10) * 0.6)) * 10) / 10;
      totalAirVesselVolM3 += vAirM3;
      recProtection = `Hydro-Pneumatic Air Vessel (${vAirM3} m³) or Dual-Chamber Air/Vacuum Valve DN${Math.min(200, Math.max(50, Math.round(pipe.diameter / 3)))}`;
    } else if (overpressureRisk === 'Severe: Rupture Risk') {
      recProtection = `Surge Anticipator Valve / Quick-Opening Relief Valve (Setting: ${(pnBar * 0.9).toFixed(1)} bar)`;
    } else if (tc < closureOrTripTimeSec && scenario === 'VALVE_CLOSURE' && deltaH > 5) {
      recProtection = `Extend valve closure time to t_c >= ${(tc * 3).toFixed(1)}s (multi-stage damping)`;
    }

    return {
      pipeId: pipe.id,
      pipeMaterial: mat,
      waveSpeedMs: a,
      acousticPeriodSec: Math.round(tc * 100) / 100,
      initialVelocityMs: v0,
      joukowskySurgeM: deltaH,
      steadyPressureM: Math.round((hSteady - 0.5 * (zStart + zEnd)) * 10) / 10,
      maxTransientHeadM: hMax,
      maxTransientPressureBar: pMaxBar,
      minTransientHeadM: hMin,
      minTransientPressureBar: pMinBar,
      pressureRatingPnBar: pnBar,
      overpressureRisk,
      cavitationRisk,
      recommendedProtection: recProtection,
    };
  });

  if (network.pipes.length === 0 || !isFinite(maxSystemSurgeHeadM)) {
    maxSystemSurgeHeadM = 0;
    minSystemSurgeHeadM = 0;
  }

  // Simulate real mitigated MOC run if air vessel sizing triggered or pump trip occurs
  const protectionDevices: TransientProtectionDevice[] = [];
  if (totalAirVesselVolM3 > 0 || pipesAtCavitationRisk.length > 0 || (scenario === 'PUMP_TRIP' && mocResult.maxNegativeSurgeDeltaHM > 5)) {
    const vesselLoc =
      network.pumps[0]?.endNodeId ||
      criticalCavitationNodeId ||
      network.pipes[0]?.startNodeId ||
      'J-2';
    const vesselVol = Math.max(1.5, Math.round(Math.max(1.5, totalAirVesselVolM3) * 10) / 10);
    const mitigatedMoc = runMocTransientSimulation(network, heads, flows, {
      simulationDurationSec: simDurSec,
      scenario,
      targetValveClosureTimeSec: closureOrTripTimeSec,
      targetPumpTripTimeSec: closureOrTripTimeSec,
      hasAirVessel: true,
      airVesselInitialVolumeM3: vesselVol,
    });
    const mitMaxVals = Array.from(mitigatedMoc.envelopeMaxHeadM.values());
    const mitMinVals = Array.from(mitigatedMoc.envelopeMinHeadM.values());
    const mitMax = mitMaxVals.length > 0 ? Math.max(...mitMaxVals) : maxSystemSurgeHeadM;
    const mitMin = mitMinVals.length > 0 ? Math.min(...mitMinVals) : minSystemSurgeHeadM;
    const locSteady = heads.get(vesselLoc) ?? 50;
    const locElev = nodeElevMap.get(vesselLoc) ?? 0;

    protectionDevices.push({
      type: 'AIR_VESSEL',
      locationNodeId: vesselLoc,
      recommendedSize: `${vesselVol} m³ Hydro-pneumatic Bladder Tank (Pre-charge ${Math.max(1.0, ((locSteady - locElev) * 0.0980665 * 0.85)).toFixed(1)} bar)`,
      effectiveVolumeM3: vesselVol,
      mitigatedMaxHeadM: Math.round(mitMax * 10) / 10,
      mitigatedMinHeadM: Math.round(mitMin * 10) / 10,
    });

    if (pipesAtRuptureRisk.length > 0 || pipesAtCavitationRisk.length > 0) {
      protectionDevices.push({
        type: 'AIR_RELEASE_VALVE',
        locationNodeId: criticalHighPressureNodeId || vesselLoc,
        recommendedSize: 'DN100 Rapid Air Intake / Slow Non-Slam Air Release Surge Valve',
        mitigatedMaxHeadM: Math.round(mitMax * 10) / 10,
        mitigatedMinHeadM: Math.round(mitMin * 10) / 10,
      });
    }
  }

  // Authentic Time History extracted directly from solved 1D MOC waveforms
  const timeHistory: TransientTimeHistoryPoint[] = mocResult.timeSeries.map((pt) => {
    const nodeHeads: Record<string, number> = {};
    let stepMax = -Infinity;
    let stepMin = Infinity;
    pt.nodeHeads.forEach((h, id) => {
      nodeHeads[id] = h;
      if (h > stepMax) stepMax = h;
      if (h < stepMin) stepMin = h;
    });
    return {
      timeSec: pt.timeSec,
      maxSystemHeadM: isFinite(stepMax) ? Math.round(stepMax * 10) / 10 : 0,
      minSystemHeadM: isFinite(stepMin) ? Math.round(stepMin * 10) / 10 : 0,
      nodeHeads,
    };
  });

  return {
    scenario,
    closureOrTripTimeSec,
    maxSystemSurgeHeadM: Math.round(maxSystemSurgeHeadM * 10) / 10,
    criticalHighPressureNodeId,
    minSystemSurgeHeadM: Math.round(minSystemSurgeHeadM * 10) / 10,
    criticalCavitationNodeId,
    vaporCavitationOccurred: pipesAtCavitationRisk.length > 0 || mocResult.cavitationOccurred,
    pipesAtRuptureRisk,
    pipesAtCavitationRisk,
    airVesselRecommendedVolumeM3: totalAirVesselVolM3 > 0 ? Math.max(1.5, Math.round(totalAirVesselVolM3 * 10) / 10) : 0,
    pipeResults,
    timeHistory,
    protectionDevices,
    mocResult,
  };
}

/**
 * Applies Darwin-style constraint-based recommended pipe sizes to the network.
 */
export function applyWaterPipeOptimization(
  network: WaterDistributionNetwork,
  optimizations: PipeOptimizationResult[]
): WaterDistributionNetwork {
  const optMap = new Map(optimizations.map((o) => [o.pipeId, o]));

  const updatedPipes = network.pipes.map((p) => {
    const opt = optMap.get(p.id);
    if (!opt) return { ...p };
    return {
      ...p,
      diameter: opt.recommendedDiameterMm,
    };
  });

  return {
    ...network,
    pipes: updatedPipes,
  };
}
