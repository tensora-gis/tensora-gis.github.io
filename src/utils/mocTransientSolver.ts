/**
 * 1D Method of Characteristics (MOC) Transient Solver & Discrete Vapor Cavity Model (DVCM)
 *
 * Implements:
 * 1. 1D hyperbolic unsteady momentum and continuity characteristic compatibility equations [Eq. 2.2, 2.3]
 * 2. Characteristic impedance B = a / (g * A) and 2nd-order resistance R = f * dx / (2 * g * D * A^2) [Eq. 2.4]
 * 3. Multi-reach pipe discretization with wave speed adjustment (within +/- 5% tolerance)
 * 4. Discrete Vapor Cavity Model (DVCM) tracking column separation and collapse spikes [Eq. 2.5]
 * 5. Dynamic rotating machinery: Inertial pump-trip rundown with non-return check valve [Eq. 2.6]
 * 6. Hydro-pneumatic surge vessel with polytropic gas law P_abs * V^n = const and orifice loss [Eq. 2.7]
 * 7. Instantaneous and slow valve closure (exact Joukowsky Delta H = a * Delta V / g match)
 */

import {
  WaterDistributionNetwork,
  WaterPipe,
  WaterJunction,
  WaterPump,
  WaterReservoir,
  WaterTank,
} from '../types/waterDistribution';

const G = 9.80665; // m/s^2
const H_VAP_GAUGE = -10.0; // Vapor pressure head relative to atmospheric [m H2O]

export interface MocPipeReach {
  pipeId: string;
  material: string;
  lengthM: number;
  diameterM: number;
  areaM2: number;
  darcyWeisbachF: number;
  originalWaveSpeedMPerS: number;
  adjustedWaveSpeedMPerS: number;
  numSections: number;
  dxM: number;
  impedanceB: number;
  resistanceR: number;
}

export interface MocGridNodeState {
  headM: number;           // Piezometric head H [m]
  dischargeM3s: number;    // Volumetric flow Q [m^3/s]
  vaporCavityVolM3: number;// Local cavity volume for DVCM [m^3]
  isCavitated: boolean;
}

export interface MocSimulationOptions {
  simulationDurationSec: number;
  scenario: 'PUMP_TRIP' | 'VALVE_CLOSURE';
  targetValveClosureTimeSec?: number;
  targetPumpTripTimeSec?: number;
  closingValvePipeId?: string;
  trippingPumpId?: string;
  hasAirVessel?: boolean;
  airVesselInitialVolumeM3?: number;
  airVesselOrificeLossCoeff?: number;
}

export interface MocTimePoint {
  timeSec: number;
  nodeHeads: Map<string, number>;
  nodeDischarges: Map<string, number>;
  maxCavityVolumeM3: number;
}

export interface MocTransientResult {
  commonDtSec: number;
  reaches: MocPipeReach[];
  envelopeMaxHeadM: Map<string, number>;
  envelopeMinHeadM: Map<string, number>;
  maxCavityVolM3: Map<string, number>;
  maxPositiveSurgeDeltaHM: number;
  maxNegativeSurgeDeltaHM: number;
  cavitationOccurred: boolean;
  pipeJoukowskyHeads: Map<string, number>;
  timeSeries: MocTimePoint[];
}

/**
 * Standard acoustic wave speeds by material according to Section 2 Table
 */
export function getMaterialWaveSpeed(material?: string, diameterMm: number = 200): number {
  const m = (material || '').trim().toUpperCase();
  if (m === 'STEEL' || m === 'MILD STEEL') return 1150.0;
  if (m === 'DI' || m === 'DUCTILE IRON' || m === 'CAST IRON' || m === 'CI') return 1050.0;
  if (m === 'CONCRETE' || m === 'RCC' || m === 'PSC') return 950.0;
  if (m === 'PVC' || m === 'UPVC') return 400.0;
  if (m === 'HDPE' || m === 'PE') return 320.0;
  return diameterMm >= 250 ? 1050.0 : 400.0;
}

/**
 * Standard Darcy-Weisbach friction factor f
 */
export function getMaterialFrictionFactor(material?: string): number {
  const m = (material || '').trim().toUpperCase();
  if (m === 'STEEL' || m === 'MILD STEEL') return 0.015;
  if (m === 'DI' || m === 'DUCTILE IRON' || m === 'CAST IRON' || m === 'CI') return 0.018;
  if (m === 'CONCRETE' || m === 'RCC' || m === 'PSC') return 0.020;
  if (m === 'PVC' || m === 'UPVC') return 0.012;
  if (m === 'HDPE' || m === 'PE') return 0.011;
  return 0.016;
}

/**
 * Discretizes all pipes in the network into synchronized MOC reaches
 * using an optimal common timestep dtSec while keeping wave-speed adjustment <= 5%.
 */
export function discretizeNetworkForMoc(
  network: WaterDistributionNetwork,
  targetDtSec: number = 0.02
): { dtSec: number; reaches: MocPipeReach[] } {
  const resolveWaveSpeed = (p: WaterPipe) =>
    typeof p.waveSpeedMs === 'number' && isFinite(p.waveSpeedMs) && p.waveSpeedMs >= 100 && p.waveSpeedMs <= 2000
      ? p.waveSpeedMs
      : getMaterialWaveSpeed(p.material, p.diameter);

  let minPipeTravelTime = Infinity;
  for (const p of network.pipes) {
    const a = resolveWaveSpeed(p);
    const L = Math.max(5.0, p.length);
    const travelTime = L / a;
    if (travelTime < minPipeTravelTime) {
      minPipeTravelTime = travelTime;
    }
  }
  if (!isFinite(minPipeTravelTime) || network.pipes.length === 0) {
    return { dtSec: targetDtSec, reaches: [] };
  }

  // Strictly bound dtSec <= 0.99 * minPipeTravelTime so every pipe has N >= 1 within +/- 5%
  const maxCandidate = Math.max(0.0005, Math.min(0.03, minPipeTravelTime * 0.99));
  const minCandidate = Math.max(0.0005, Math.min(0.004, maxCandidate * 0.25));
  let bestDt = Math.min(targetDtSec, maxCandidate);
  let bestMaxDev = Infinity;

  const numSteps = 80;
  const stepDt = Math.max(1e-4, (maxCandidate - minCandidate) / numSteps);
  for (let i = 0; i <= numSteps; i++) {
    const candidate = minCandidate + i * stepDt;
    let maxDev = 0;
    for (const p of network.pipes) {
      const a0 = resolveWaveSpeed(p);
      const L = Math.max(5.0, p.length);
      const N = Math.max(1, Math.round(L / (a0 * candidate)));
      const aAdj = L / (N * candidate);
      const dev = Math.abs(aAdj - a0) / a0;
      if (dev > maxDev) maxDev = dev;
    }
    if (maxDev < bestMaxDev) {
      bestMaxDev = maxDev;
      bestDt = candidate;
      if (maxDev <= 0.02) break;
    }
  }

  const dtSec = bestDt;

  const reaches: MocPipeReach[] = network.pipes.map((p) => {
    const a0 = resolveWaveSpeed(p);
    const D = Math.max(0.05, p.diameter / 1000.0);
    const A = (Math.PI * D * D) / 4.0;
    const L = Math.max(5.0, p.length);
    const f = getMaterialFrictionFactor(p.material);

    let N = Math.max(1, Math.round(L / (a0 * dtSec)));
    let aAdj = L / (N * dtSec);
    if (Math.abs(aAdj - a0) / a0 > 0.05) {
      const nUp = N + 1;
      const nDn = Math.max(1, N - 1);
      const devUp = Math.abs(L / (nUp * dtSec) - a0) / a0;
      const devDn = Math.abs(L / (nDn * dtSec) - a0) / a0;
      N = devUp < devDn ? nUp : nDn;
      aAdj = L / (N * dtSec);
    }

    const dx = aAdj * dtSec;
    const B = aAdj / (G * A);
    const R = (f * dx) / (2.0 * G * D * A * A);

    return {
      pipeId: p.id,
      material: p.material || (p.diameter >= 250 ? 'Ductile Iron' : 'PVC'),
      lengthM: L,
      diameterM: D,
      areaM2: A,
      darcyWeisbachF: f,
      originalWaveSpeedMPerS: a0,
      adjustedWaveSpeedMPerS: aAdj,
      numSections: N,
      dxM: dx,
      impedanceB: B,
      resistanceR: R,
    };
  });

  return { dtSec, reaches };
}

/**
 * Executes a full 1D Method of Characteristics transient surge simulation
 * initialized from EPANET GGA steady-state heads and flows.
 */
export function runMocTransientSimulation(
  network: WaterDistributionNetwork,
  steadyHeads: Map<string, number>,
  steadyFlowsLps: Map<string, number>,
  options: MocSimulationOptions
): MocTransientResult {
  const { dtSec, reaches } = discretizeNetworkForMoc(network);
  const pipeById = new Map<string, WaterPipe>(network.pipes.map((p) => [p.id, p]));
  const nodeElevMap = new Map<string, number>();
  for (const j of network.junctions) nodeElevMap.set(j.id, j.elevation);
  for (const r of network.reservoirs) nodeElevMap.set(r.id, r.elevation);
  for (const t of network.tanks) nodeElevMap.set(t.id, t.elevation);

  const junctionMap = new Map<string, WaterJunction>(network.junctions.map((j) => [j.id, j]));
  const reservoirMap = new Map<string, WaterReservoir>(network.reservoirs.map((r) => [r.id, r]));
  const tankMap = new Map<string, WaterTank>(network.tanks.map((t) => [t.id, t]));

  // Calibrate steady-state reach resistance R_eq to preserve t=0 steady equilibrium
  const steadyResistances = new Map<string, number>();

  type ReachState = {
    H: Float64Array;
    Q: Float64Array;
    cavityVol: Float64Array;
  };

  const currentStates = new Map<string, ReachState>();
  const nextStates = new Map<string, ReachState>();

  const envMaxH = new Map<string, number>();
  const envMinH = new Map<string, number>();
  const maxCavityMap = new Map<string, number>();
  const joukowskyMap = new Map<string, number>();

  for (const r of reaches) {
    const pipe = pipeById.get(r.pipeId)!;
    const hStart = steadyHeads.get(pipe.startNodeId) ?? 50.0;
    const hEnd = steadyHeads.get(pipe.endNodeId) ?? 48.0;
    const flowLps = pipe.status === 'CLOSED' ? 0.0 : (steadyFlowsLps.get(pipe.id) ?? 0.0);
    const qM3s = flowLps / 1000.0;

    if (Math.abs(qM3s) > 1e-4 && (hStart - hEnd) * qM3s > 1e-4) {
      steadyResistances.set(r.pipeId, Math.abs(hStart - hEnd) / (r.numSections * qM3s * qM3s));
    } else {
      steadyResistances.set(r.pipeId, r.resistanceR);
    }

    const N = r.numSections;
    const curH = new Float64Array(N + 1);
    const curQ = new Float64Array(N + 1);
    const curCav = new Float64Array(N + 1);
    const nxtH = new Float64Array(N + 1);
    const nxtQ = new Float64Array(N + 1);
    const nxtCav = new Float64Array(N + 1);

    for (let s = 0; s <= N; s++) {
      const frac = s / N;
      curH[s] = hStart + (hEnd - hStart) * frac;
      curQ[s] = qM3s;
      nxtH[s] = curH[s];
      nxtQ[s] = curQ[s];
    }

    currentStates.set(r.pipeId, { H: curH, Q: curQ, cavityVol: curCav });
    nextStates.set(r.pipeId, { H: nxtH, Q: nxtQ, cavityVol: nxtCav });

    const v0 = Math.abs(qM3s) / r.areaM2;
    joukowskyMap.set(r.pipeId, (r.adjustedWaveSpeedMPerS * v0) / G);

    envMaxH.set(pipe.startNodeId, Math.max(envMaxH.get(pipe.startNodeId) ?? -Infinity, hStart));
    envMaxH.set(pipe.endNodeId, Math.max(envMaxH.get(pipe.endNodeId) ?? -Infinity, hEnd));
    envMinH.set(pipe.startNodeId, Math.min(envMinH.get(pipe.startNodeId) ?? Infinity, hStart));
    envMinH.set(pipe.endNodeId, Math.min(envMinH.get(pipe.endNodeId) ?? Infinity, hEnd));
  }

  const durationSec = Math.max(2.0, options.simulationDurationSec);
  const totalSteps = Math.ceil(durationSec / dtSec);

  const timeSeries: MocTimePoint[] = [];
  let globalMaxPositiveSurge = 0.0;
  let globalMaxNegativeSurge = 0.0;
  let cavitationOccurred = false;

  const activeTrippingPump: WaterPump | undefined =
    network.pumps.find((pmp) => pmp.id === options.trippingPumpId) ?? network.pumps[0];
  const suctionNodeId = activeTrippingPump?.startNodeId;
  const dischargeNodeId = activeTrippingPump?.endNodeId;
  const hSuctionSteady = suctionNodeId ? (steadyHeads.get(suctionNodeId) ?? 40.0) : 40.0;
  const hDischargeSteady = dischargeNodeId ? (steadyHeads.get(dischargeNodeId) ?? 60.0) : 60.0;
  const zDischarge = dischargeNodeId ? (nodeElevMap.get(dischargeNodeId) ?? 30.0) : 30.0;
  const pumpSteadyBoost = Math.max(5.0, hDischargeSteady - hSuctionSteady);
  const pumpSteadyFlowM3s = Math.max(
    0.001,
    Math.abs((activeTrippingPump?.operatingFlow ?? (activeTrippingPump?.designFlow ?? 50))) / 1000.0
  );

  // Target SINGLE pipe for VALVE_CLOSURE (explicit ID, active pump discharge main, or primary trunk pipe)
  let targetClosurePipeId = options.closingValvePipeId;
  if (!targetClosurePipeId && options.scenario === 'VALVE_CLOSURE') {
    const pumpMain = dischargeNodeId
      ? network.pipes.find((p) => p.status !== 'CLOSED' && p.startNodeId === dischargeNodeId)
      : undefined;
    const trunk = [...network.pipes]
      .filter((p) => p.status !== 'CLOSED')
      .sort((a, b) => Math.abs(steadyFlowsLps.get(b.id) ?? 0) - Math.abs(steadyFlowsLps.get(a.id) ?? 0))[0];
    targetClosurePipeId = pumpMain?.id ?? trunk?.id;
  }

  // Dynamic tank water surface heads [m MSL]
  const tankHeads = new Map<string, number>();
  for (const t of network.tanks) {
    tankHeads.set(t.id, t.elevation + t.initialLevel);
  }

  // Hydro-pneumatic surge vessel state initialized at real absolute pressure P_abs = (H - z + 10.13) m
  let airVesselAirVolM3 = Math.max(0.25, options.airVesselInitialVolumeM3 ?? 2.5);
  const initialAirVolM3 = airVesselAirVolM3;
  const maxGasVolM3 = initialAirVolM3 * 2.5;
  const minGasVolM3 = Math.max(0.1, initialAirVolM3 * 0.25);
  const hAtmM = 10.13;
  const p0AbsM = Math.max(12.0, hDischargeSteady - zDischarge + hAtmM);
  const polytropicExp = 1.2;
  const cVesselConst = p0AbsM * Math.pow(initialAirVolM3, polytropicExp);
  const orificeLossCoeff = options.airVesselOrificeLossCoeff ?? 5.0;

  let pumpAlpha = 1.0;

  for (let step = 0; step < totalSteps; step++) {
    const t = step * dtSec;

    // 1. Interior Nodes via MOC C+/C- Compatibility & DVCM with exact MSL vapor datum
    for (const r of reaches) {
      const pipe = pipeById.get(r.pipeId)!;
      const cur = currentStates.get(r.pipeId)!;
      const nxt = nextStates.get(r.pipeId)!;
      const N = r.numSections;
      const B = r.impedanceB;
      const R = steadyResistances.get(r.pipeId) ?? r.resistanceR;

      if (pipe.status === 'CLOSED') {
        nxt.Q.fill(0.0);
        nxt.H.set(cur.H);
        nxt.cavityVol.fill(0.0);
        continue;
      }

      const zStart = nodeElevMap.get(pipe.startNodeId) ?? 0.0;
      const zEnd = nodeElevMap.get(pipe.endNodeId) ?? zStart;

      for (let s = 1; s < N; s++) {
        const CP = cur.H[s - 1] + B * cur.Q[s - 1] - R * cur.Q[s - 1] * Math.abs(cur.Q[s - 1]);
        const CM = cur.H[s + 1] - B * cur.Q[s + 1] + R * cur.Q[s + 1] * Math.abs(cur.Q[s + 1]);

        let hp = 0.5 * (CP + CM);
        let qp = (CP - CM) / (2.0 * B);
        let cavVol = cur.cavityVol[s];

        const zNode = zStart + (zEnd - zStart) * (s / N);
        const hVapMsl = zNode + H_VAP_GAUGE;

        if (hp <= hVapMsl || cavVol > 0.0) {
          cavitationOccurred = true;
          const qIn = (CP - hVapMsl) / B;
          const qOut = (hVapMsl - CM) / B;
          cavVol = cur.cavityVol[s] + (qOut - qIn) * dtSec;
          if (cavVol > 0.0) {
            hp = hVapMsl;
            qp = 0.5 * (qIn + qOut);
          } else {
            // Cavity closed: liquid impact obeys full water compatibility
            cavVol = 0.0;
            hp = Math.max(hVapMsl, 0.5 * (CP + CM));
            qp = (CP - CM) / (2.0 * B);
          }
        }

        nxt.H[s] = hp;
        nxt.Q[s] = qp;
        nxt.cavityVol[s] = cavVol;
      }
    }

    // Pump rundown dynamics for PUMP_TRIP
    if (options.scenario === 'PUMP_TRIP' && activeTrippingPump) {
      const tripTime = Math.max(0.2, options.targetPumpTripTimeSec ?? 2.0);
      const qFrac = Math.min(1.5, Math.max(0.0, pumpAlpha));
      const decel = (dtSec / tripTime) * (0.45 + 0.55 * qFrac * qFrac);
      pumpAlpha = Math.max(0.0, pumpAlpha - decel);
    }

    // 2. Precompute C+ at s=N and C- at s=0 for all active reaches
    const reachCP = new Map<string, number>();
    const reachCM = new Map<string, number>();
    for (const r of reaches) {
      const pipe = pipeById.get(r.pipeId)!;
      if (pipe.status === 'CLOSED') continue;
      const cur = currentStates.get(r.pipeId)!;
      const N = r.numSections;
      const B = r.impedanceB;
      const R = steadyResistances.get(r.pipeId) ?? r.resistanceR;
      reachCP.set(r.pipeId, cur.H[N - 1] + B * cur.Q[N - 1] - R * cur.Q[N - 1] * Math.abs(cur.Q[N - 1]));
      reachCM.set(r.pipeId, cur.H[1] - B * cur.Q[1] + R * cur.Q[1] * Math.abs(cur.Q[1]));
    }

    // Track reaches whose boundary values are explicitly set by valve closure or pump trip
    const prescribedOutAtNode = new Map<string, number>(); // net prescribed inflow (+m3/s) into junction
    const handledStartReaches = new Set<string>();
    const handledEndReaches = new Set<string>();

    // Valve closure boundary at downstream end (s=N) of single targeted pipe
    if (options.scenario === 'VALVE_CLOSURE' && targetClosurePipeId) {
      const r = reaches.find((rx) => rx.pipeId === targetClosurePipeId);
      const pipe = r ? pipeById.get(r.pipeId) : undefined;
      if (r && pipe && pipe.status !== 'CLOSED') {
        const nxt = nextStates.get(r.pipeId)!;
        const N = r.numSections;
        const B = r.impedanceB;
        const CP = reachCP.get(r.pipeId)!;
        const tc = Math.max(0.01, options.targetValveClosureTimeSec ?? 1.5);
        const tau = Math.max(0.0, 1.0 - t / tc);
        const hDownRef = steadyHeads.get(pipe.endNodeId) ?? 40.0;
        const q0 = Math.max(0.001, Math.abs((steadyFlowsLps.get(pipe.id) ?? 10) / 1000.0));
        const dHvOpen = 0.25 * Math.pow(q0 / r.areaM2, 2) / (2.0 * G);

        if (tau <= 1e-4) {
          nxt.Q[N] = 0.0;
          nxt.H[N] = CP;
        } else {
          const Rv = Math.max(1e-4, dHvOpen / (tau * tau * q0 * q0));
          const deltaCP = CP - hDownRef;
          let qValv = 0.0;
          if (deltaCP > 0.0) {
            qValv = (-B + Math.sqrt(B * B + 4.0 * Rv * deltaCP)) / (2.0 * Rv);
          }
          nxt.Q[N] = qValv;
          nxt.H[N] = CP - B * qValv;
        }
        handledEndReaches.add(r.pipeId);
        prescribedOutAtNode.set(pipe.endNodeId, (prescribedOutAtNode.get(pipe.endNodeId) ?? 0.0) + nxt.Q[N]);
      }
    }

    // Pump trip boundary at suction & discharge junctions
    let pumpTripDischargeQ = 0.0;
    if (options.scenario === 'PUMP_TRIP' && activeTrippingPump && dischargeNodeId) {
      const hDelivered = hSuctionSteady + pumpSteadyBoost * pumpAlpha * pumpAlpha;
      const outReaches = reaches.filter((rx) => pipeById.get(rx.pipeId)?.startNodeId === dischargeNodeId && pipeById.get(rx.pipeId)?.status !== 'CLOSED');
      const inReaches = reaches.filter((rx) => pipeById.get(rx.pipeId)?.endNodeId === dischargeNodeId && !handledEndReaches.has(rx.pipeId) && pipeById.get(rx.pipeId)?.status !== 'CLOSED');

      let sumInvB = 0.0;
      let sumCompat = 0.0;
      for (const rr of outReaches) {
        sumInvB += 1.0 / rr.impedanceB;
        sumCompat += reachCM.get(rr.pipeId)! / rr.impedanceB;
      }
      for (const rr of inReaches) {
        sumInvB += 1.0 / rr.impedanceB;
        sumCompat += reachCP.get(rr.pipeId)! / rr.impedanceB;
      }

      const demDis = (junctionMap.get(dischargeNodeId)?.baseDemand ?? 0.0) / 1000.0;
      // Estimate pump flow against coupled header head H_d: if H_unforced < hDelivered pump supplies positive Q
      const hPassive = sumInvB > 0 ? (sumCompat - demDis) / sumInvB : hDischargeSteady;
      if (hDelivered > hPassive && pumpAlpha > 0.02) {
        const pumpSlope = pumpSteadyBoost / Math.pow(pumpSteadyFlowM3s, 2);
        // Solve H_d = (sumCompat + Q_p - demDis)/sumInvB with H_d = hDelivered - slope * Q_p^2 roughly, bounded non-negative
        const qEst = Math.min(pumpSteadyFlowM3s * Math.max(0.1, pumpAlpha * 1.15), Math.sqrt(Math.max(0.0, (hDelivered - hPassive) / Math.max(1.0, pumpSlope))));
        pumpTripDischargeQ = Math.max(0.0, qEst);
      } else {
        // Non-return check valve slams shut preventing reverse flow through tripped pump
        pumpTripDischargeQ = 0.0;
      }

      let qVesselOut = 0.0;
      if (options.hasAirVessel && sumInvB > 0) {
        const pVesselAbs = cVesselConst / Math.pow(Math.max(minGasVolM3, Math.min(maxGasVolM3, airVesselAirVolM3)), polytropicExp);
        const hVesselInternal = zDischarge + pVesselAbs - hAtmM;
        // Coupling with orifice resistance: positive qVesselOut discharges water out of vessel into node (increasing air volume)
        const hTrial = (sumCompat + pumpTripDischargeQ - demDis) / sumInvB;
        const dhV = hVesselInternal - hTrial;
        const rOrif = orificeLossCoeff / Math.pow(rAreaRef(outReaches[0]), 2) / (2.0 * G);
        if (Math.abs(dhV) > 1e-5) {
          const sign = dhV >= 0 ? 1 : -1;
          const linB = 1.0 / Math.max(1e-6, sumInvB);
          qVesselOut = sign * ((-linB + Math.sqrt(linB * linB + 4.0 * Math.max(1e-3, rOrif) * Math.abs(dhV))) / (2.0 * Math.max(1e-3, rOrif)));
        }
        airVesselAirVolM3 = Math.max(minGasVolM3, Math.min(maxGasVolM3, airVesselAirVolM3 + qVesselOut * dtSec));
      }

      const netHDis =
        sumInvB > 0 ? (sumCompat + pumpTripDischargeQ + qVesselOut - demDis) / sumInvB : hDelivered;
      const zDis = nodeElevMap.get(dischargeNodeId) ?? zDischarge;
      const hDisClamped = Math.max(zDis + H_VAP_GAUGE, netHDis);

      for (const rr of outReaches) {
        const nxt = nextStates.get(rr.pipeId)!;
        const CM = reachCM.get(rr.pipeId)!;
        nxt.H[0] = hDisClamped;
        nxt.Q[0] = (hDisClamped - CM) / rr.impedanceB;
        handledStartReaches.add(rr.pipeId);
      }
      for (const rr of inReaches) {
        const nxt = nextStates.get(rr.pipeId)!;
        const N = rr.numSections;
        const CP = reachCP.get(rr.pipeId)!;
        nxt.H[N] = hDisClamped;
        nxt.Q[N] = (CP - hDisClamped) / rr.impedanceB;
        handledEndReaches.add(rr.pipeId);
      }
      if (suctionNodeId) {
        prescribedOutAtNode.set(suctionNodeId, (prescribedOutAtNode.get(suctionNodeId) ?? 0.0) - pumpTripDischargeQ);
      }
    }

    // 3. Coupled Boundary Solution for Reservoirs, Tanks, and ALL Internal Junctions
    const touchedNodes = new Set<string>();
    for (const r of reaches) {
      const pipe = pipeById.get(r.pipeId)!;
      if (pipe.status === 'CLOSED') continue;
      touchedNodes.add(pipe.startNodeId);
      touchedNodes.add(pipe.endNodeId);
    }

    for (const nodeId of touchedNodes) {
      const incoming = reaches.filter((rx) => {
        const p = pipeById.get(rx.pipeId)!;
        return p.status !== 'CLOSED' && p.endNodeId === nodeId && !handledEndReaches.has(rx.pipeId);
      });
      const outgoing = reaches.filter((rx) => {
        const p = pipeById.get(rx.pipeId)!;
        return p.status !== 'CLOSED' && p.startNodeId === nodeId && !handledStartReaches.has(rx.pipeId);
      });
      if (incoming.length === 0 && outgoing.length === 0) continue;

      const res = reservoirMap.get(nodeId);
      const tnk = tankMap.get(nodeId);
      let HNode: number;

      if (res) {
        HNode = res.totalHead;
      } else if (tnk) {
        HNode = tankHeads.get(tnk.id) ?? (tnk.elevation + tnk.initialLevel);
      } else {
        let sumInvB = 0.0;
        let sumCompat = 0.0;
        for (const rr of incoming) {
          sumInvB += 1.0 / rr.impedanceB;
          sumCompat += reachCP.get(rr.pipeId)! / rr.impedanceB;
        }
        for (const rr of outgoing) {
          sumInvB += 1.0 / rr.impedanceB;
          sumCompat += reachCM.get(rr.pipeId)! / rr.impedanceB;
        }
        const demM3s = (junctionMap.get(nodeId)?.baseDemand ?? 0.0) / 1000.0;
        const prescNet = prescribedOutAtNode.get(nodeId) ?? 0.0;
        HNode = sumInvB > 0 ? (sumCompat - demM3s + prescNet) / sumInvB : (steadyHeads.get(nodeId) ?? 50.0);

        const zNode = nodeElevMap.get(nodeId) ?? 0.0;
        const hVapNode = zNode + H_VAP_GAUGE;
        if (HNode < hVapNode) {
          cavitationOccurred = true;
          HNode = hVapNode;
        }
      }

      let tankNetInflow = 0.0;
      for (const rr of incoming) {
        const nxt = nextStates.get(rr.pipeId)!;
        const pipe = pipeById.get(rr.pipeId)!;
        const N = rr.numSections;
        const CP = reachCP.get(rr.pipeId)!;
        let q = (CP - HNode) / rr.impedanceB;
        if (pipe.status === 'CV' && q < 0) {
          q = 0;
          nxt.H[N] = CP;
        } else {
          nxt.H[N] = HNode;
        }
        nxt.Q[N] = q;
        tankNetInflow += q;
      }
      for (const rr of outgoing) {
        const nxt = nextStates.get(rr.pipeId)!;
        const pipe = pipeById.get(rr.pipeId)!;
        const CM = reachCM.get(rr.pipeId)!;
        let q = (HNode - CM) / rr.impedanceB;
        if (pipe.status === 'CV' && q < 0) {
          q = 0;
          nxt.H[0] = CM;
        } else {
          nxt.H[0] = HNode;
        }
        nxt.Q[0] = q;
        tankNetInflow -= q;
      }

      if (tnk) {
        const tArea = Math.PI * Math.pow(Math.max(1.0, tnk.diameter) * 0.5, 2);
        const minH = tnk.elevation + tnk.minLevel;
        const maxH = tnk.elevation + tnk.maxLevel;
        tankHeads.set(tnk.id, Math.max(minH, Math.min(maxH, HNode + (tankNetInflow * dtSec) / tArea)));
      }
    }

    // Track surge envelopes across all sections of all reaches
    for (const r of reaches) {
      const pipe = pipeById.get(r.pipeId)!;
      const nxt = nextStates.get(r.pipeId)!;
      const N = r.numSections;
      const hStart0 = steadyHeads.get(pipe.startNodeId) ?? 50.0;
      const hEnd0 = steadyHeads.get(pipe.endNodeId) ?? 48.0;

      for (let s = 0; s <= N; s++) {
        const hSteady = hStart0 + (hEnd0 - hStart0) * (s / N);
        const hDeltaPos = nxt.H[s] - hSteady;
        const hDeltaNeg = hSteady - nxt.H[s];
        if (hDeltaPos > globalMaxPositiveSurge) globalMaxPositiveSurge = hDeltaPos;
        if (hDeltaNeg > globalMaxNegativeSurge) globalMaxNegativeSurge = hDeltaNeg;
      }

      envMaxH.set(pipe.startNodeId, Math.max(envMaxH.get(pipe.startNodeId) ?? -Infinity, nxt.H[0]));
      envMaxH.set(pipe.endNodeId, Math.max(envMaxH.get(pipe.endNodeId) ?? -Infinity, nxt.H[N]));
      envMinH.set(pipe.startNodeId, Math.min(envMinH.get(pipe.startNodeId) ?? Infinity, nxt.H[0]));
      envMinH.set(pipe.endNodeId, Math.min(envMinH.get(pipe.endNodeId) ?? Infinity, nxt.H[N]));

      let maxCavPipe = 0.0;
      for (let s = 0; s <= N; s++) {
        if (nxt.cavityVol[s] > maxCavPipe) maxCavPipe = nxt.cavityVol[s];
      }
      maxCavityMap.set(pipe.id, Math.max(maxCavityMap.get(pipe.id) ?? 0.0, maxCavPipe));
    }

    // Swap states
    for (const r of reaches) {
      const cur = currentStates.get(r.pipeId)!;
      const nxt = nextStates.get(r.pipeId)!;
      cur.H.set(nxt.H);
      cur.Q.set(nxt.Q);
      cur.cavityVol.set(nxt.cavityVol);
    }

    // Sample time series
    if (step % Math.max(1, Math.round(0.05 / dtSec)) === 0) {
      const nodeHeads = new Map<string, number>();
      const nodeDischarges = new Map<string, number>();
      let maxCavStep = 0.0;

      for (const r of reaches) {
        const cur = currentStates.get(r.pipeId)!;
        const pipe = network.pipes.find((p) => p.id === r.pipeId)!;
        nodeHeads.set(pipe.startNodeId, Math.round(cur.H[0] * 100) / 100);
        nodeHeads.set(pipe.endNodeId, Math.round(cur.H[r.numSections] * 100) / 100);
        nodeDischarges.set(pipe.id, Math.round(cur.Q[0] * 10000) / 10.0); // L/s

        for (let s = 0; s <= r.numSections; s++) {
          if (cur.cavityVol[s] > maxCavStep) maxCavStep = cur.cavityVol[s];
        }
      }

      timeSeries.push({
        timeSec: Math.round(t * 100) / 100,
        nodeHeads,
        nodeDischarges,
        maxCavityVolumeM3: maxCavStep,
      });
    }
  }

  return {
    commonDtSec: dtSec,
    reaches,
    envelopeMaxHeadM: envMaxH,
    envelopeMinHeadM: envMinH,
    maxCavityVolM3: maxCavityMap,
    maxPositiveSurgeDeltaHM: globalMaxPositiveSurge,
    maxNegativeSurgeDeltaHM: globalMaxNegativeSurge,
    cavitationOccurred,
    pipeJoukowskyHeads: joukowskyMap,
    timeSeries,
  };
}

function rAreaRef(r?: MocPipeReach): number {
  return Math.max(0.01, r?.areaM2 ?? 0.05);
}
