/**
 * Wastewater Collection & Sewer Hydraulics Solver Engine
 *
 * Implements:
 * 1. Diurnal sanitary peaking factors (Babbitt, Harmon, Ten-States, Custom).
 * 2. Topological directed graph accumulation of dry weather flow and wet weather I&I.
 * 3. Exact circular pipe partial-flow Manning's open-channel hydraulics (normal depth,
 *    hydraulic radius, velocity, Froude number).
 * 4. Longitudinal backwater Hydraulic Grade Line (HGL) and surcharge detection.
 * 5. Self-cleansing (min 0.6 m/s) and scour (max 3.0 m/s) velocity compliance checks.
 * 6. Lift station pumping dynamics, wet well mass balance, and force main friction losses.
 */

import {
  WastewaterConduit,
  WastewaterManhole,
  WastewaterNetwork,
  WastewaterOutfall,
  WastewaterSimulationSummary,
  WastewaterWetWell,
  HourlySewerSimulationPoint,
  SewerConstraintDesignResult,
  H2SCorrosionResult,
  InflowInfiltrationResult,
  LiftStationCycleResult,
} from '../types/wastewater';
import {
  runDynamicWaveSimulation,
  getPreissmannSection,
  DynamicWaveSimulationResult,
} from './dynamicWaveSolver';

const G = 9.80665; // m/s^2

/**
 * Computes diurnal peaking multiplier M based on contributing population in thousands.
 */
export function computePeakingFactor(
  population: number,
  formula: 'babbitt' | 'harmon' | 'ten-states' | 'constant',
  customFactor = 2.5
): number {
  const pThousands = Math.max(0.05, population / 1000);

  switch (formula) {
    case 'babbitt': {
      // Babbitt: M = 5 / (P^0.2), standard range [1.5, 4.5]
      const m = 5 / Math.pow(pThousands, 0.2);
      return Math.min(4.5, Math.max(1.5, Math.round(m * 100) / 100));
    }
    case 'harmon': {
      // Harmon: M = 1 + 14 / (4 + sqrt(P)), standard range [1.5, 4.0]
      const m = 1 + 14 / (4 + Math.sqrt(pThousands));
      return Math.min(4.0, Math.max(1.5, Math.round(m * 100) / 100));
    }
    case 'ten-states': {
      // Ten-States Recommended Standards: M = (18 + sqrt(P)) / (4 + sqrt(P))
      const m = (18 + Math.sqrt(pThousands)) / (4 + Math.sqrt(pThousands));
      return Math.min(4.0, Math.max(1.5, Math.round(m * 100) / 100));
    }
    case 'constant':
    default:
      return Math.max(1.0, customFactor);
  }
}

/**
 * Solves circular pipe partial flow geometry via Manning's formula.
 * Returns normal depth yn (m), depth ratio d/D, flow area A (m^2),
 * velocity V (m/s), and hydraulic radius Rh (m).
 */
export function solveManningPartialFlow(
  dischargeM3s: number,
  diameterM: number,
  manningN: number,
  slopeMPerM: number
): {
  depthM: number;
  depthRatio: number;
  areaM2: number;
  velocityMs: number;
  hydraulicRadiusM: number;
  froudeNumber: number;
  isSurcharged: boolean;
} {
  const S = Math.max(0.0001, slopeMPerM);
  const D = diameterM;

  // Full-pipe properties
  const aFull = (Math.PI * D * D) / 4;
  const rhFull = D / 4;
  const qFullM3s = (1.0 / manningN) * aFull * Math.pow(rhFull, 2 / 3) * Math.sqrt(S);

  if (dischargeM3s <= 0.000001) {
    return {
      depthM: 0,
      depthRatio: 0,
      areaM2: 0,
      velocityMs: 0,
      hydraulicRadiusM: 0,
      froudeNumber: 0,
      isSurcharged: false,
    };
  }

  // Surcharged pipe condition
  if (dischargeM3s >= qFullM3s) {
    const vActual = dischargeM3s / aFull;
    const ratio = Math.round((dischargeM3s / qFullM3s) * 100) / 100;
    return {
      depthM: D,
      depthRatio: ratio,
      areaM2: Math.round(aFull * 1000) / 1000,
      velocityMs: Math.round(vActual * 100) / 100,
      hydraulicRadiusM: Math.round(rhFull * 1000) / 1000,
      froudeNumber: Math.round((vActual / Math.sqrt(G * D)) * 100) / 100,
      isSurcharged: true,
    };
  }

  // Bisection solver for wetted angle theta in [0.01, 2*PI]
  // Target: Q(theta) = (1/n) * A(theta) * Rh(theta)^(2/3) * S^(1/2) - Q = 0
  let low = 0.01;
  let high = 2 * Math.PI - 0.001;
  let mid = (low + high) / 2;

  const computeQ = (theta: number) => {
    const a = (D * D / 8) * (theta - Math.sin(theta));
    const p = (D / 2) * theta;
    const rh = a / p;
    return (1.0 / manningN) * a * Math.pow(rh, 2 / 3) * Math.sqrt(S);
  };

  for (let iter = 0; iter < 40; iter++) {
    mid = (low + high) / 2;
    const qMid = computeQ(mid);
    if (Math.abs(qMid - dischargeM3s) <= Math.max(1e-8, 1e-5 * dischargeM3s)) break;

    if (qMid < dischargeM3s) {
      low = mid;
    } else {
      high = mid;
    }
  }

  const theta = mid;
  const depthM = Math.min(D, (D / 2) * (1 - Math.cos(theta / 2)));
  const areaM2 = (D * D / 8) * (theta - Math.sin(theta));
  const perimeterM = (D / 2) * theta;
  const hydraulicRadiusM = areaM2 / perimeterM;
  const velocityMs = dischargeM3s / Math.max(0.0001, areaM2);
  const topWidthM = Math.max(0.001, D * Math.sin(theta / 2));
  const hydraulicDepthM = areaM2 / topWidthM;
  const froudeNumber = velocityMs / Math.sqrt(G * hydraulicDepthM);

  return {
    depthM: Math.round(depthM * 1000) / 1000,
    depthRatio: Math.round((depthM / D) * 100) / 100,
    areaM2: Math.round(areaM2 * 10000) / 10000,
    velocityMs: Math.round(velocityMs * 100) / 100,
    hydraulicRadiusM: Math.round(hydraulicRadiusM * 1000) / 1000,
    froudeNumber: Math.round(froudeNumber * 100) / 100,
    isSurcharged: false,
  };
}

/**
 * Computes maximum permissible d/D ratio under selected design standard
 */
function getMaxAllowedDepthRatio(
  diaMm: number,
  standard: 'CPHEEO' | 'WEF_ASCE' = 'CPHEEO'
): number {
  if (standard === 'WEF_ASCE') return 0.80;
  if (diaMm <= 250) return 0.67;
  if (diaMm <= 500) return 0.75;
  return 0.80;
}

/**
 * Solves operating point of a wastewater submersible pump against static lift + Hazen-Williams force main resistance
 */
function solvePumpOperatingPoint(
  ratedQ: number,
  ratedH: number,
  shutoffH: number,
  qMax: number,
  staticLiftM: number,
  kSysPerLs1852: number
): { qOpLs: number; hOpM: number } {
  if (shutoffH <= staticLiftM) {
    return { qOpLs: 0, hOpM: 0 };
  }
  const aPump = (shutoffH - ratedH) / Math.max(1e-3, ratedQ * ratedQ);
  let lo = 0;
  let hi = Math.max(ratedQ, qMax);
  for (let i = 0; i < 24; i++) {
    const mid = 0.5 * (lo + hi);
    const hPump = shutoffH - aPump * mid * mid;
    const hSys = staticLiftM + kSysPerLs1852 * Math.pow(mid, 1.852);
    if (hPump > hSys) lo = mid;
    else hi = mid;
  }
  const qOpLs = Math.round(0.5 * (lo + hi) * 10) / 10;
  const hOpM = Math.round((staticLiftM + kSysPerLs1852 * Math.pow(qOpLs, 1.852)) * 10) / 10;
  return { qOpLs, hOpM };
}

/**
 * Runs complete hydraulic analysis on the wastewater network.
 */
export function simulateWastewaterNetwork(network: WastewaterNetwork): {
  updatedNetwork: WastewaterNetwork;
  summary: WastewaterSimulationSummary;
} {
  const routingMethod = network.routingMethod || 'DYNAMICWAVE';
  const designStandard = network.designStandard || 'CPHEEO';
  const manholes = network.manholes.map((m) => ({ ...m }));
  const conduits = network.conduits.map((c) => ({ ...c }));
  const wetWells = network.wetWells.map((w) => ({ ...w }));
  const pumps = network.pumps.map((p) => ({ ...p }));
  const forceMains = network.forceMains.map((f) => ({ ...f }));
  const outfalls = network.outfalls.map((o) => ({ ...o }));

  // 1. Calculate nodal sanitary production at each manhole
  let totalPopulation = 0;
  let totalDryWeatherFlowLs = 0;
  let totalInflowInfiltrationLs = 0;

  const nodeMap = new Map<string, WastewaterManhole | WastewaterWetWell | WastewaterOutfall>();
  manholes.forEach((m) => nodeMap.set(m.id, m));
  wetWells.forEach((w) => nodeMap.set(w.id, w));
  outfalls.forEach((o) => nodeMap.set(o.id, o));

  const localAvgSanitaryMap = new Map<string, number>();
  const localPopMap = new Map<string, number>();
  const localIIMap = new Map<string, number>();

  manholes.forEach((m) => {
    const pop = Math.max(0, m.population || 0);
    const lpcd = Math.max(0, m.unitLoadingLpcd ?? 135);
    const avgSewageLs = (pop * lpcd) / 86400;
    const totalAvgLs = avgSewageLs + (m.baseDryWeatherFlowLs || 0);

    const localM = computePeakingFactor(pop, m.peakingFormula, m.customPeakingFactor);
    const localPeakSanitaryLs = totalAvgLs * localM;

    m.averageSanitaryFlowLs = Math.round(totalAvgLs * 100) / 100;
    m.peakSanitaryFlowLs = Math.round(localPeakSanitaryLs * 100) / 100;

    localAvgSanitaryMap.set(m.id, totalAvgLs);
    localPopMap.set(m.id, pop);
    localIIMap.set(m.id, m.inflowInfiltrationLs || 0);

    totalPopulation += pop;
    totalDryWeatherFlowLs += totalAvgLs;
    totalInflowInfiltrationLs += m.inflowInfiltrationLs || 0;
  });

  // 2. Unified Directed Graph Topological Accumulation (Conduits + Active Lift Pumps + Standalone Force Mains)
  type EdgeRef =
    | { kind: 'conduit'; id: string; startNodeId: string; endNodeId: string }
    | { kind: 'pump'; id: string; startNodeId: string; endNodeId: string }
    | { kind: 'forcemain'; id: string; startNodeId: string; endNodeId: string };

  const downstreamConduitsByNode = new Map<string, WastewaterConduit[]>();
  const upstreamConduitsByNode = new Map<string, WastewaterConduit[]>();
  const outEdgesByNode = new Map<string, EdgeRef[]>();
  const inDegree = new Map<string, number>();

  nodeMap.forEach((_, id) => {
    downstreamConduitsByNode.set(id, []);
    upstreamConduitsByNode.set(id, []);
    outEdgesByNode.set(id, []);
    inDegree.set(id, 0);
  });

  conduits.forEach((c) => {
    downstreamConduitsByNode.get(c.startNodeId)?.push(c);
    upstreamConduitsByNode.get(c.endNodeId)?.push(c);
    outEdgesByNode.get(c.startNodeId)?.push({
      kind: 'conduit',
      id: c.id,
      startNodeId: c.startNodeId,
      endNodeId: c.endNodeId,
    });
    inDegree.set(c.endNodeId, (inDegree.get(c.endNodeId) || 0) + 1);
  });

  const pairedFmIds = new Set<string>();
  pumps.forEach((p) => {
    const fmMatch =
      forceMains.find((f) => f.startNodeId === p.startNodeId && f.endNodeId === p.endNodeId) ||
      forceMains.find((f) => f.startNodeId === p.endNodeId);
    if (fmMatch) pairedFmIds.add(fmMatch.id);
    if (p.status === 'ON') {
      outEdgesByNode.get(p.startNodeId)?.push({
        kind: 'pump',
        id: p.id,
        startNodeId: p.startNodeId,
        endNodeId: p.endNodeId,
      });
      inDegree.set(p.endNodeId, (inDegree.get(p.endNodeId) || 0) + 1);
    }
  });

  forceMains.forEach((fm) => {
    if (!pairedFmIds.has(fm.id)) {
      outEdgesByNode.get(fm.startNodeId)?.push({
        kind: 'forcemain',
        id: fm.id,
        startNodeId: fm.startNodeId,
        endNodeId: fm.endNodeId,
      });
      inDegree.set(fm.endNodeId, (inDegree.get(fm.endNodeId) || 0) + 1);
    }
  });

  const queue: string[] = [];
  inDegree.forEach((deg, id) => {
    if (deg === 0) queue.push(id);
  });

  const cumPopMap = new Map<string, number>();
  const cumAvgMap = new Map<string, number>();
  const cumIIMap = new Map<string, number>();
  const cumulativeFlowAtNode = new Map<string, number>();
  const pumpFlowMap = new Map<string, number>();
  const fmFlowMap = new Map<string, number>();

  nodeMap.forEach((_, id) => {
    cumPopMap.set(id, localPopMap.get(id) ?? 0);
    cumAvgMap.set(id, localAvgSanitaryMap.get(id) ?? 0);
    cumIIMap.set(id, localIIMap.get(id) ?? 0);
  });

  const sortedNodeIds: string[] = [];
  const visitedNodes = new Set<string>();
  while (queue.length > 0) {
    const uId = queue.shift()!;
    visitedNodes.add(uId);
    sortedNodeIds.push(uId);

    const nodeObj = nodeMap.get(uId);
    const uPop = cumPopMap.get(uId) ?? 0;
    const uAvg = cumAvgMap.get(uId) ?? 0;
    const uII = cumIIMap.get(uId) ?? 0;

    // Cumulative peaking formula anchored to reach contributing population
    const formula =
      nodeObj && nodeObj.type === 'manhole' ? nodeObj.peakingFormula : 'harmon';
    const customF =
      nodeObj && nodeObj.type === 'manhole' ? nodeObj.customPeakingFactor : 2.5;
    const reachM = uAvg > 0 ? computePeakingFactor(uPop, formula, customF) : 1.0;
    const uFlowLs = uAvg * reachM + uII;
    cumulativeFlowAtNode.set(uId, uFlowLs);

    const outEdges = outEdgesByNode.get(uId) || [];
    const nOut = outEdges.length;
    if (nOut > 0) {
      const sharePop = uPop / nOut;
      const shareAvg = uAvg / nOut;
      const shareII = uII / nOut;
      const shareFlow = uFlowLs / nOut;

      for (const edge of outEdges) {
        if (edge.kind === 'conduit') {
          const cond = conduits.find((c) => c.id === edge.id);
          if (cond) cond.designFlowLs = Math.round(shareFlow * 100) / 100;
        } else if (edge.kind === 'pump') {
          pumpFlowMap.set(edge.id, shareFlow);
        } else if (edge.kind === 'forcemain') {
          fmFlowMap.set(edge.id, shareFlow);
        }

        cumPopMap.set(edge.endNodeId, (cumPopMap.get(edge.endNodeId) ?? 0) + sharePop);
        cumAvgMap.set(edge.endNodeId, (cumAvgMap.get(edge.endNodeId) ?? 0) + shareAvg);
        cumIIMap.set(edge.endNodeId, (cumIIMap.get(edge.endNodeId) ?? 0) + shareII);

        const nextDeg = (inDegree.get(edge.endNodeId) ?? 1) - 1;
        inDegree.set(edge.endNodeId, nextDeg);
        if (nextDeg === 0) queue.push(edge.endNodeId);
      }
    }
  }

  // Fallback for any disconnected/cyclic nodes
  nodeMap.forEach((nodeObj, id) => {
    if (!visitedNodes.has(id)) {
      const uPop = cumPopMap.get(id) ?? 0;
      const uAvg = cumAvgMap.get(id) ?? 0;
      const uII = cumIIMap.get(id) ?? 0;
      const formula = nodeObj.type === 'manhole' ? nodeObj.peakingFormula : 'harmon';
      const customF = nodeObj.type === 'manhole' ? nodeObj.customPeakingFactor : 2.5;
      const reachM = uAvg > 0 ? computePeakingFactor(uPop, formula, customF) : 1.0;
      cumulativeFlowAtNode.set(id, uAvg * reachM + uII);
    }
  });

  // 3. Evaluate Pumping Stations & Force Mains (exact Q^1.852 system curve intersection & ON/OFF gating)
  let totalPumpPowerKw = 0;
  pumps.forEach((p) => {
    const suctionInflow = cumulativeFlowAtNode.get(p.startNodeId) || 0;
    const wetWell = wetWells.find((w) => w.id === p.startNodeId);
    if (wetWell) {
      wetWell.inflowLs = Math.round(suctionInflow * 100) / 100;
    }

    const speed = Math.max(0.3, p.vfdSpeedRatio ?? 1.0);
    const ratedQ = (p.ratedDischargeLs || 30) * speed;
    const ratedH = (p.dynamicHeadM || 25) * speed * speed;
    const shutoffH =
      p.shutoffHeadM !== undefined
        ? Math.max(ratedH + 1, p.shutoffHeadM * speed * speed)
        : Math.round(ratedH * 1.33 * 10) / 10;
    p.shutoffHeadM = shutoffH;
    p.maxFlowLs = p.maxFlowLs || Math.round(ratedQ * 1.45 * 10) / 10;

    if (p.status !== 'ON') {
      p.operatingFlowLs = 0;
      p.operatingHeadM = 0;
      p.powerKw = 0;
      return;
    }

    const targetNode = nodeMap.get(p.endNodeId);
    const zDischarge = targetNode
      ? targetNode.type === 'outfall'
        ? Math.max(targetNode.invertElevation, targetNode.receivingWaterElevation)
        : targetNode.type === 'manhole'
        ? targetNode.invertElevation
        : targetNode.floorElevation
      : 170;
    const zSuction = wetWell ? 0.5 * (wetWell.minWaterLevelM + wetWell.maxWaterLevelM) : 165;
    const staticLiftM = Math.max(0.5, zDischarge - zSuction);

    const connectedFm =
      forceMains.find((f) => f.startNodeId === p.startNodeId && f.endNodeId === p.endNodeId) ||
      forceMains.find((f) => f.startNodeId === p.endNodeId);
    const fmDiaM = Math.max(0.05, (connectedFm?.diameterMm || 150) / 1000);
    const fmLenM = connectedFm?.lengthM || 100;
    const fmC = connectedFm?.cFactor || 120;
    // Correct Hazen-Williams resistance per (L/s)^1.852
    const kSysPerLs1852 =
      10.67 * Math.pow(0.001 / fmC, 1.852) * Math.pow(fmDiaM, -4.87) * fmLenM;

    const { qOpLs, hOpM } = solvePumpOperatingPoint(
      ratedQ,
      ratedH,
      shutoffH,
      p.maxFlowLs,
      staticLiftM,
      kSysPerLs1852
    );

    p.operatingFlowLs = qOpLs;
    p.operatingHeadM = hOpM;

    const qM3s = qOpLs / 1000;
    const eff = Math.max(0.2, (p.efficiencyPercent || 75) / 100);
    const kw = (9.81 * qM3s * hOpM) / eff;
    p.powerKw = Math.round(kw * 10) / 10;
    totalPumpPowerKw += p.powerKw;
  });

  let totalForceMainLength = 0;
  forceMains.forEach((fm) => {
    const diaM = Math.max(0.05, (fm.diameterMm || 150) / 1000);
    const areaM2 = (Math.PI * diaM * diaM) / 4;
    const pump = pumps.find(
      (p) => (p.startNodeId === fm.startNodeId && p.endNodeId === fm.endNodeId) || p.endNodeId === fm.startNodeId
    );
    const flowLs = pump
      ? pump.status === 'ON'
        ? (pumpFlowMap.get(pump.id) ?? cumulativeFlowAtNode.get(pump.startNodeId) ?? pump.operatingFlowLs ?? 0)
        : 0
      : fmFlowMap.get(fm.id) ?? cumulativeFlowAtNode.get(fm.startNodeId) ?? 0;
    const flowM3s = Math.max(0, flowLs) / 1000;
    fm.velocityMs = flowM3s > 0 ? Math.round((flowM3s / areaM2) * 100) / 100 : 0;

    const c = fm.cFactor || 120;
    const hf =
      flowM3s > 0
        ? 10.67 * Math.pow(flowM3s / c, 1.852) * Math.pow(diaM, -4.87) * (fm.lengthM || 100)
        : 0;
    fm.frictionHeadlossM = Math.round(hf * 10) / 10;
    totalForceMainLength += fm.lengthM || 100;
  });

  // 4. Compute conduit gravity Manning hydraulics & tractive force
  let maxCapacityRatio = 0;
  let criticalConduitId = conduits[0]?.id || '';
  let minVelocity = 999;
  let minVelocityConduitId = '';
  let maxVelocity = 0;
  let maxVelocityConduitId = '';
  let minTractiveForce = 999;
  let minTractiveForceConduitId = '';
  let totalGravityLength = 0;

  const surchargedConduitIds: string[] = [];
  const subCleansingConduitIds: string[] = [];
  const scourWarningConduitIds: string[] = [];
  const reverseSlopeConduitIds: string[] = [];

  conduits.forEach((c) => {
    const startNode = nodeMap.get(c.startNodeId);
    const endNode = nodeMap.get(c.endNodeId);

    if (c.upstreamInvertM === undefined) {
      if (startNode && 'invertElevation' in startNode) c.upstreamInvertM = startNode.invertElevation;
      else if (startNode && 'floorElevation' in startNode) c.upstreamInvertM = startNode.floorElevation;
    }
    if (c.downstreamInvertM === undefined) {
      if (endNode && 'invertElevation' in endNode) c.downstreamInvertM = endNode.invertElevation;
      else if (endNode && 'floorElevation' in endNode) c.downstreamInvertM = endNode.floorElevation;
    }

    const length = Math.max(1, c.lengthM || 50);
    c.lengthM = Math.round(length * 10) / 10;
    totalGravityLength += c.lengthM;

    const slope = (c.upstreamInvertM - c.downstreamInvertM) / length;
    c.slopeMPerM = Math.round(slope * 10000) / 10000;

    const diaM = Math.max(0.1, (c.diameterMm || 250) / 1000);
    const manningN = c.manningN || (c.material === 'PVC' || c.material === 'HDPE' ? 0.01 : 0.013);
    const designFlowM3s = Math.max(0, (c.designFlowLs || 0) / 1000);
    const aFull = (Math.PI * diaM * diaM) / 4;
    const rhFull = diaM / 4;

    if (slope <= 0) {
      // Zero gravity free-surface capacity on flat or adverse slope (pressurized surcharge only)
      c.isReverseSlope = true;
      reverseSlopeConduitIds.push(c.id);
      c.fullCapacityLs = 0;
      c.fullVelocityMs = 0;
      const vPressurized = designFlowM3s / aFull;
      c.flowDepthM = diaM;
      c.flowDepthRatio = designFlowM3s > 0 ? 1.5 : 1.0;
      c.actualVelocityMs = Math.round(vPressurized * 100) / 100;
      c.hydraulicRadiusM = Math.round(rhFull * 1000) / 1000;
      c.froudeNumber = Math.round((vPressurized / Math.sqrt(G * diaM)) * 100) / 100;
      c.isSurcharged = designFlowM3s > 0;
      c.tractiveForcePa = 0;
      c.tractiveForceOk = false;
    } else {
      c.isReverseSlope = false;
      const qFullM3s = (1.0 / manningN) * aFull * Math.pow(rhFull, 2 / 3) * Math.sqrt(slope);
      c.fullCapacityLs = Math.round(qFullM3s * 1000 * 10) / 10;
      c.fullVelocityMs = Math.round((qFullM3s / aFull) * 100) / 100;

      const hydraulics = solveManningPartialFlow(designFlowM3s, diaM, manningN, slope);
      c.flowDepthM = hydraulics.depthM;
      c.flowDepthRatio = hydraulics.depthRatio;
      c.actualVelocityMs = hydraulics.velocityMs;
      c.hydraulicRadiusM = hydraulics.hydraulicRadiusM;
      c.froudeNumber = hydraulics.froudeNumber;
      c.isSurcharged = hydraulics.isSurcharged;

      const effectiveS = hydraulics.isSurcharged
        ? Math.pow((designFlowM3s * manningN) / (aFull * Math.pow(rhFull, 2 / 3)), 2)
        : slope;
      const tauPa = 9810 * hydraulics.hydraulicRadiusM * effectiveS;
      c.tractiveForcePa = Math.round(tauPa * 100) / 100;
      c.tractiveForceOk = c.tractiveForcePa >= 1.50;
    }

    if (endNode && 'invertElevation' in endNode) {
      const dropM = c.downstreamInvertM - endNode.invertElevation;
      if (dropM > 0.60) {
        c.isDropInlet = true;
        c.dropHeightM = Math.round(dropM * 100) / 100;
      } else {
        c.isDropInlet = false;
        c.dropHeightM = 0;
      }
    }

    c.selfCleansingOk = (c.actualVelocityMs || 0) >= 0.60;
    c.scourVelocityOk = (c.actualVelocityMs || 0) <= 3.00;

    if ((c.flowDepthRatio || 0) > maxCapacityRatio) {
      maxCapacityRatio = c.flowDepthRatio || 0;
      criticalConduitId = c.id;
    }
    if ((c.actualVelocityMs || 0) > 0 && (c.actualVelocityMs || 0) < minVelocity) {
      minVelocity = c.actualVelocityMs || 0;
      minVelocityConduitId = c.id;
    }
    if ((c.actualVelocityMs || 0) > maxVelocity) {
      maxVelocity = c.actualVelocityMs || 0;
      maxVelocityConduitId = c.id;
    }
    if ((c.actualVelocityMs || 0) > 0 && (c.tractiveForcePa || 0) < minTractiveForce) {
      minTractiveForce = c.tractiveForcePa || 0;
      minTractiveForceConduitId = c.id;
    }

    if (c.isSurcharged) surchargedConduitIds.push(c.id);
    if (!c.selfCleansingOk && (c.designFlowLs || 0) > 0.5) subCleansingConduitIds.push(c.id);
    if (!c.scourVelocityOk) scourWarningConduitIds.push(c.id);
  });

  // 5. Trace steady Hydraulic Grade Line (HGL) with downstream-to-upstream backwater integration
  const floodedManholeIds: string[] = [];
  let dropManholeCount = 0;

  const nodeHglMap = new Map<string, number>();
  outfalls.forEach((o) => {
    nodeHglMap.set(o.id, o.receivingWaterElevation ?? o.invertElevation + 0.25);
  });
  wetWells.forEach((w) => {
    nodeHglMap.set(w.id, 0.5 * (w.minWaterLevelM + w.maxWaterLevelM));
  });
  manholes.forEach((m) => {
    const incomingConduits = upstreamConduitsByNode.get(m.id) || [];
    const outgoingConduits = downstreamConduitsByNode.get(m.id) || [];
    let maxPipeWaterDepth = 0.05;
    incomingConduits.forEach((c) => {
      if ((c.flowDepthM || 0) > maxPipeWaterDepth) maxPipeWaterDepth = c.flowDepthM!;
    });
    outgoingConduits.forEach((c) => {
      if ((c.flowDepthM || 0) > maxPipeWaterDepth) maxPipeWaterDepth = c.flowDepthM!;
    });
    nodeHglMap.set(m.id, m.invertElevation + maxPipeWaterDepth);
  });

  // Standard-step upstream energy integration when NOT pure Kinematic
  if (routingMethod !== 'KINEMATIC') {
    for (let pass = 0; pass < conduits.length + 1; pass++) {
      let changed = false;
      for (const c of conduits) {
        const hd = nodeHglMap.get(c.endNodeId);
        const startM = nodeMap.get(c.startNodeId);
        if (hd === undefined || !startM || startM.type !== 'manhole') continue;
        // Free overfall prevents tailwater below downstream invert from pulling upstream down
        if (hd <= c.downstreamInvertM) continue;

        const qM3s = (c.designFlowLs || 0) / 1000;
        const diaM = Math.max(0.1, (c.diameterMm || 250) / 1000);
        const manningN = c.manningN || 0.013;
        const aFull = (Math.PI * diaM * diaM) / 4;
        const rhFull = diaM / 4;
        const sfFull = qM3s > 0 ? Math.pow((qM3s * manningN) / (aFull * Math.pow(rhFull, 2 / 3)), 2) : 0;

        const hStartCurrent = nodeHglMap.get(c.startNodeId) ?? startM.invertElevation;
        let hUpRequired = hStartCurrent;
        if (hd >= c.downstreamInvertM + diaM || c.isSurcharged) {
          // Pressurized backwater / friction slope
          hUpRequired = Math.max(hStartCurrent, hd + sfFull * c.lengthM);
        } else {
          // M1 backwater tailwater envelope
          const normalH = c.upstreamInvertM + (c.flowDepthM || 0);
          hUpRequired = Math.max(normalH, hd - 0.1 * Math.max(0, c.upstreamInvertM - c.downstreamInvertM));
        }

        if (hUpRequired > hStartCurrent + 1e-4) {
          nodeHglMap.set(c.startNodeId, hUpRequired);
          changed = true;
        }
      }
      if (!changed) break;
    }
  }

  manholes.forEach((m) => {
    const incomingConduits = upstreamConduitsByNode.get(m.id) || [];
    const outgoingConduits = downstreamConduitsByNode.get(m.id) || [];

    const incomingDrops = incomingConduits
      .map((c) => c.downstreamInvertM - m.invertElevation)
      .filter((d) => d > 0.60);
    if (incomingDrops.length > 0) {
      m.hasDropConnection = true;
      m.dropHeightM = Math.round(Math.max(...incomingDrops) * 100) / 100;
      dropManholeCount++;
    } else {
      m.hasDropConnection = false;
      m.dropHeightM = 0;
    }

    const hgl = nodeHglMap.get(m.id) ?? m.invertElevation + 0.15;
    const wDepth = Math.max(0, hgl - m.invertElevation);

    m.totalInflowLs = Math.round((cumulativeFlowAtNode.get(m.id) || 0) * 100) / 100;
    m.waterDepthM = Math.round(wDepth * 100) / 100;
    m.waterElevationM = Math.round(hgl * 100) / 100;

    if (m.waterElevationM > m.rimElevation) {
      m.isFlooding = true;
      floodedManholeIds.push(m.id);
    } else {
      m.isFlooding = false;
    }

    const maxDiaM =
      outgoingConduits.length > 0
        ? Math.max(...outgoingConduits.map((oc) => (oc.diameterMm || 250) / 1000))
        : 0.25;
    if (wDepth > maxDiaM) {
      m.isSurcharged = true;
      m.surchargeDepthM = Math.round((wDepth - maxDiaM) * 100) / 100;
    } else {
      m.isSurcharged = false;
      m.surchargeDepthM = 0;
    }

    // Backwater-induced surcharge flag on incoming/outgoing conduits
    incomingConduits.forEach((c) => {
      if (hgl > c.downstreamInvertM + (c.diameterMm || 250) / 1000 && !c.isSurcharged) {
        c.isSurcharged = true;
        if (!surchargedConduitIds.includes(c.id)) surchargedConduitIds.push(c.id);
      }
    });
  });

  // 6. Outfall Discharges & Peak Flow Continuity
  let totalOutfallDischargeLs = 0;
  outfalls.forEach((out) => {
    const inflow = cumulativeFlowAtNode.get(out.id) || 0;
    out.totalDischargeLs = Math.round(inflow * 100) / 100;
    totalOutfallDischargeLs += out.totalDischargeLs;
  });

  const sinkTotalPeakLs = (() => {
    // True peak sanitary+I&I arriving at all terminal sinks (outfalls + any terminal manholes/wetwells without outgoing active links)
    let sum = totalOutfallDischargeLs;
    manholes.forEach((m) => {
      if ((outEdgesByNode.get(m.id)?.length || 0) === 0) {
        sum += cumulativeFlowAtNode.get(m.id) || 0;
      }
    });
    wetWells.forEach((w) => {
      if ((outEdgesByNode.get(w.id)?.length || 0) === 0) {
        sum += cumulativeFlowAtNode.get(w.id) || 0;
      }
    });
    return Math.round(sum * 100) / 100;
  })();

  const totalPeakSanitaryFlowLs = sinkTotalPeakLs;
  const flowImbalanceLs = Math.round(Math.abs(totalPeakSanitaryFlowLs - totalOutfallDischargeLs) * 100) / 100;

  // 7. 24-Hour Diurnal EPS with Hourly Manning Routing & Wet-Well Mass Balance
  const patternMults =
    network.patterns?.[0]?.multipliers && network.patterns[0].multipliers.length >= 24
      ? network.patterns[0].multipliers.slice(0, 24)
      : [
          0.50, 0.40, 0.35, 0.35, 0.45, 0.65, 0.95, 1.45,
          1.80, 1.60, 1.35, 1.15, 1.20, 1.10, 1.05, 1.00,
          1.05, 1.25, 1.55, 1.75, 1.50, 1.25, 0.95, 0.70,
        ];

  const primaryWw = wetWells[0];
  const primaryPump = primaryWw ? pumps.find((p) => p.startNodeId === primaryWw.id) : undefined;
  let wwVolumeM3 = primaryWw
    ? (0.5 * (primaryWw.minWaterLevelM + primaryWw.maxWaterLevelM) - primaryWw.floorElevation) *
      ((Math.PI * Math.pow(primaryWw.diameterM || 3.5, 2)) / 4)
    : 0;
  let hysteresisPumpOn = primaryPump?.status === 'ON' && primaryWw
    ? 0.5 * (primaryWw.minWaterLevelM + primaryWw.maxWaterLevelM) >= primaryWw.minWaterLevelM
    : false;

  const hourlySimulationPoints: HourlySewerSimulationPoint[] = patternMults.map((mult, hour) => {
    const timeLabel = `${hour.toString().padStart(2, '0')}:00`;
    const hourFlowTotal = Math.round((totalDryWeatherFlowLs * mult + totalInflowInfiltrationLs) * 100) / 100;

    let hrMaxRatio = 0;
    const conduitFlows: Record<string, number> = {};
    const conduitDepthRatios: Record<string, number> = {};
    const manholeWaterElevs: Record<string, number> = {};

    // Compute per-conduit hourly flow from base ADWF/I&I ratio
    conduits.forEach((c) => {
      const baseDesignQ = c.designFlowLs || 0;
      const adwfFrac = totalPeakSanitaryFlowLs > 0 ? totalDryWeatherFlowLs / totalPeakSanitaryFlowLs : 0.7;
      const iiFrac = 1 - adwfFrac;
      const avgCondAdwf = baseDesignQ * adwfFrac / Math.max(1, computePeakingFactor(totalPopulation || 1000, 'harmon'));
      const condIi = baseDesignQ * iiFrac;
      const qHrLs = Math.max(0, avgCondAdwf * mult + condIi);
      const qHrM3s = qHrLs / 1000;
      const diaM = Math.max(0.1, (c.diameterMm || 250) / 1000);
      const manningN = c.manningN || 0.013;
      const hyd = c.slopeMPerM > 0 ? solveManningPartialFlow(qHrM3s, diaM, manningN, c.slopeMPerM) : null;
      const ratio = hyd ? hyd.depthRatio : qHrLs > 0 ? 1.5 : 0;
      conduitFlows[c.id] = Math.round(qHrLs * 100) / 100;
      conduitDepthRatios[c.id] = Math.round(ratio * 100) / 100;
      if (ratio > hrMaxRatio) hrMaxRatio = ratio;
    });

    manholes.forEach((m) => {
      const outC = downstreamConduitsByNode.get(m.id) || [];
      let maxD = 0.05;
      outC.forEach((oc) => {
        const diaM = (oc.diameterMm || 250) / 1000;
        const d = Math.min(diaM * (conduitDepthRatios[oc.id] || 0), m.depth + 0.5);
        if (d > maxD) maxD = d;
      });
      manholeWaterElevs[m.id] = Math.round((m.invertElevation + maxD) * 100) / 100;
    });

    // Integrate wet well hourly storage balance with pump ON/OFF hysteresis
    let wetWellLevelM = 0;
    let pumpState: 'ON' | 'OFF' = 'OFF';
    if (primaryWw) {
      const areaM2 = (Math.PI * Math.pow(primaryWw.diameterM || 3.5, 2)) / 4;
      const wwBaseIn = primaryWw.inflowLs || 0;
      const qInHrM3s = (wwBaseIn * (mult / Math.max(1, computePeakingFactor(totalPopulation || 1000, 'harmon')))) / 1000;
      const curLevel = primaryWw.floorElevation + wwVolumeM3 / Math.max(0.5, areaM2);
      if (primaryPump?.status === 'ON') {
        if (curLevel >= primaryWw.maxWaterLevelM) hysteresisPumpOn = true;
        else if (curLevel <= primaryWw.minWaterLevelM) hysteresisPumpOn = false;
      } else {
        hysteresisPumpOn = false;
      }
      const qPumpCapM3s = hysteresisPumpOn ? (primaryPump?.operatingFlowLs || primaryPump?.ratedDischargeLs || 0) / 1000 : 0;
      const avgPumpedM3s = hysteresisPumpOn ? Math.min(qPumpCapM3s, qInHrM3s + Math.max(0, wwVolumeM3 - (primaryWw.minWaterLevelM - primaryWw.floorElevation) * areaM2) / 3600) : 0;
      wwVolumeM3 = Math.max(
        0,
        Math.min(
          (primaryWw.rimElevation - primaryWw.floorElevation) * areaM2,
          wwVolumeM3 + (qInHrM3s - avgPumpedM3s) * 3600
        )
      );
      wetWellLevelM = Math.round((primaryWw.floorElevation + wwVolumeM3 / Math.max(0.5, areaM2)) * 100) / 100;
      pumpState = hysteresisPumpOn ? 'ON' : 'OFF';
    }

    return {
      hour,
      timeLabel,
      diurnalMultiplier: mult,
      totalFlowLs: hourFlowTotal,
      criticalConduitId,
      maxCapacityUtilization: Math.round(hrMaxRatio * 100) / 100,
      wetWellWaterLevelM: wetWellLevelM,
      pumpOperatingState: pumpState,
      conduitFlows,
      conduitDepthRatios,
      manholeWaterElevs,
    };
  });

  // 8. Automated Gravity Sewer Constraint-Based Sizing & Slope Design (CPHEEO Cl. 3.7 or WEF/ASCE)
  const STANDARD_SEWER_DIAMETERS_MM = [150, 200, 250, 300, 375, 450, 500, 600, 750, 900, 1000, 1200];

  const constraintDesignResults: SewerConstraintDesignResult[] = conduits.map((c) => {
    const startNode = nodeMap.get(c.startNodeId);
    const endNode = nodeMap.get(c.endNodeId);
    const startRim = startNode && 'rimElevation' in startNode ? startNode.rimElevation : c.upstreamInvertM + 2.0;
    const endRim = endNode && 'rimElevation' in endNode ? endNode.rimElevation : c.downstreamInvertM + 2.0;

    const currentDia = c.diameterMm || 250;
    const maxAllowedRatio = getMaxAllowedDepthRatio(currentDia, designStandard);
    const currentSlopePct = Math.round(c.slopeMPerM * 100 * 1000) / 1000;
    const flowLs = c.designFlowLs || 0;
    const capRatio = c.flowDepthRatio || 0;
    const velocity = c.actualVelocityMs || 0;

    const upstreamCoverM = Math.round((startRim - c.upstreamInvertM - currentDia / 1000) * 100) / 100;
    const downstreamCoverM = Math.round((endRim - c.downstreamInvertM - currentDia / 1000) * 100) / 100;
    const minCoverM = Math.min(upstreamCoverM, downstreamCoverM);

    let recDia = currentDia;
    let recSlopePct = currentSlopePct;
    let upstreamDropM = 0;
    let downstreamDropM = c.dropHeightM ?? 0;
    let designStatus: SewerConstraintDesignResult['designStatus'] = 'Optimal';
    let designNote = `Conforms to ${designStandard} self-cleansing (V >= 0.6 m/s) and capacity (d/D <= ${maxAllowedRatio.toFixed(2)}) limits.`;

    if (c.isReverseSlope || capRatio > maxAllowedRatio || c.isSurcharged) {
      const designFlowM3s = Math.max(0.0001, flowLs / 1000);
      const manningN = c.manningN || 0.013;
      const targetSlope = c.slopeMPerM > 0.0002 ? c.slopeMPerM : 0.004;
      let chosenDia = STANDARD_SEWER_DIAMETERS_MM[STANDARD_SEWER_DIAMETERS_MM.length - 1];
      for (const cand of STANDARD_SEWER_DIAMETERS_MM) {
        if (cand < currentDia && !c.isReverseSlope) continue;
        const hyd = solveManningPartialFlow(designFlowM3s, cand / 1000, manningN, targetSlope);
        const candLimit = getMaxAllowedDepthRatio(cand, designStandard);
        if (!hyd.isSurcharged && hyd.depthRatio <= candLimit) {
          chosenDia = cand;
          break;
        }
      }
      recDia = chosenDia;
      recSlopePct = Math.round(targetSlope * 100 * 1000) / 1000;
      designStatus = 'Upsize Required: Capacity Exceeded';
      designNote = c.isReverseSlope
        ? `Adverse slope (${currentSlopePct}%). Re-grade to positive ${recSlopePct}% at DN${recDia}mm.`
        : `Capacity d/D=${capRatio.toFixed(2)} exceeds ${designStandard} limit (${maxAllowedRatio}). Upsize from ${currentDia}mm to ${recDia}mm.`;
    } else if (c.isDropInlet && (c.dropHeightM ?? 0) > 0.60) {
      designStatus = 'Drop Manhole Required';
      designNote = `Drop inlet height ${(c.dropHeightM ?? 0).toFixed(2)}m > 0.60m. Provide external vertical backdrop pipe.`;
    } else if (velocity < 0.60 && flowLs > 0.5) {
      recSlopePct = Math.max(Math.round(Math.max(currentSlopePct * 1.5, 0.40) * 1000) / 1000, 0.40);
      designStatus = 'Steepen Slope: Self-Cleansing Low Velocity';
      designNote = `Velocity ${velocity.toFixed(2)} m/s < 0.60 m/s self-cleansing minimum. Steepen grade to ${recSlopePct.toFixed(2)}%.`;
    } else if (velocity > 3.00) {
      recSlopePct = Math.max(0.20, Math.round(currentSlopePct * 0.6 * 1000) / 1000);
      downstreamDropM = Math.round(Math.max(0.6, ((currentSlopePct - recSlopePct) / 100) * c.lengthM) * 100) / 100;
      designStatus = 'Flatten Slope: Scour High Velocity';
      designNote = `Velocity ${velocity.toFixed(2)} m/s > 3.00 m/s scour limit. Flatten slope to ${recSlopePct.toFixed(2)}% with ${downstreamDropM}m drop manhole.`;
    }

    if (minCoverM < 1.20) {
      designNote += ` [Warning: Shallow cover ${minCoverM.toFixed(2)}m < 1.20m — provide RCC encasement.]`;
    }

    return {
      conduitId: c.id,
      currentDiameterMm: currentDia,
      recommendedDiameterMm: recDia,
      currentSlopePercent: currentSlopePct,
      recommendedSlopePercent: recSlopePct,
      upstreamDropM,
      downstreamDropM,
      coverDepthM: minCoverM,
      designStatus,
      designNote,
    };
  });

  // 9. Pomeroy-Parkhurst Hydrogen Sulfide (H2S) Corrosion (Exact US cfs Z-index conversion: Q_cfs = Q_m3s * 35.3147)
  const bod5 = network.bod5MgL ?? 250;
  const tempC = network.temperatureC ?? 25;
  const h2sCorrosionResults: H2SCorrosionResult[] = conduits.map((c) => {
    const slope = Math.max(0.0002, Math.abs(c.slopeMPerM));
    const flowM3s = Math.max(0.0001, (c.designFlowLs || 0) / 1000);
    const flowCfs = Math.max(0.0035, flowM3s * 35.3147);

    // Exact circular wetted perimeter to top-width ratio P/b = (theta/2) / sin(theta/2)
    const dOverD = Math.max(0.05, Math.min(0.95, c.flowDepthRatio || 0.4));
    const theta = 2 * Math.acos(1 - 2 * dOverD);
    const pOverB = Math.max(1.0, (theta / 2) / Math.max(0.15, Math.sin(theta / 2)));

    const tempFactor = Math.pow(1.07, tempC - 20);
    const zFactor = Math.round(((bod5 * tempFactor) / (Math.pow(slope, 0.5) * Math.pow(flowCfs, 0.33))) * pOverB);

    let corrosionPotential: H2SCorrosionResult['corrosionPotential'] = 'Low';
    let crownLossMmPerYear = 0.25;
    let odorRisk: H2SCorrosionResult['odorRisk'] = 'Negligible';

    if (zFactor > 10000) {
      corrosionPotential = 'Severe';
      crownLossMmPerYear = Math.round((1.5 + (zFactor - 10000) / 10000) * 100) / 100;
      odorRisk = 'High';
    } else if (zFactor >= 5000) {
      corrosionPotential = 'Moderate';
      crownLossMmPerYear = Math.round((0.5 + (zFactor - 5000) / 10000) * 100) / 100;
      odorRisk = 'Moderate';
    } else {
      corrosionPotential = 'Low';
      crownLossMmPerYear = Math.round((0.15 + zFactor / 30000) * 100) / 100;
      odorRisk = 'Negligible';
    }

    const buildupRate = Math.round((0.000025 * zFactor) * 1000) / 1000;

    return {
      conduitId: c.id,
      bod5MgL: bod5,
      temperatureC: tempC,
      zFactor,
      sulfideBuildupRateMgLHr: buildupRate,
      corrosionPotential,
      crownLossMmPerYear,
      odorRisk,
    };
  });

  // 10. Inflow & Infiltration (I&I) Analysis
  const inflowInfiltrationResults: InflowInfiltrationResult[] = manholes.map((m) => {
    const dryWeatherFlowLs = m.averageSanitaryFlowLs ?? 0;
    const gwiFlowLs = Math.round((Math.max(0, m.depth) * 0.12) * 100) / 100;
    const rdiiFlowLs = Math.round((m.inflowInfiltrationLs ?? 0) * 100) / 100;
    const peakSanitaryLs = m.peakSanitaryFlowLs ?? 0;
    const totalWetWeatherPeakLs = Math.round((peakSanitaryLs + gwiFlowLs + rdiiFlowLs) * 100) / 100;
    const dilutionRatio =
      dryWeatherFlowLs > 0.01
        ? Math.round((totalWetWeatherPeakLs / dryWeatherFlowLs) * 100) / 100
        : 0;

    return {
      manholeId: m.id,
      dryWeatherFlowLs,
      rdiiFlowLs,
      gwiFlowLs,
      totalWetWeatherPeakLs,
      dilutionRatio,
    };
  });

  // 11. Lift Station Wet Well Cycling & Energy Dynamics (Strict Pump-Well Matching)
  let dailyEnergyKwh = 0;
  const liftStationCycleResults: LiftStationCycleResult[] = wetWells.map((w) => {
    const connectedPump = pumps.find((p) => p.startNodeId === w.id);
    const inflowLs = w.inflowLs ?? 0;
    const isOn = connectedPump?.status === 'ON';
    const pumpDischargeLs = isOn ? (connectedPump?.operatingFlowLs || connectedPump?.ratedDischargeLs || 0) : 0;
    const headM = isOn ? (connectedPump?.operatingHeadM || connectedPump?.dynamicHeadM || 0) : 0;

    const diamM = w.diameterM || 3.5;
    const areaM2 = (Math.PI * diamM * diamM) / 4;
    const deltaHM = Math.max(0.2, w.maxWaterLevelM - w.minWaterLevelM);
    const effectiveVolM3 = Math.round((areaM2 * deltaHM) * 10) / 10;

    const qInM3s = inflowLs / 1000;
    const qPumpM3s = pumpDischargeLs / 1000;
    let cycleTimeMin = 0;
    let startsPerHour = 0;
    let isCyclingAcceptable = true;

    if (!isOn || qPumpM3s <= 0) {
      cycleTimeMin = 0;
      startsPerHour = 0;
      isCyclingAcceptable = inflowLs === 0;
    } else if (qPumpM3s <= qInM3s) {
      cycleTimeMin = 0;
      startsPerHour = 0;
      isCyclingAcceptable = false; // Pump overwhelmed / continuous overflow risk
    } else if (qInM3s > 0) {
      const fillSec = effectiveVolM3 / qInM3s;
      const emptySec = effectiveVolM3 / (qPumpM3s - qInM3s);
      cycleTimeMin = Math.round(((fillSec + emptySec) / 60) * 10) / 10;
      startsPerHour = Math.round((60 / cycleTimeMin) * 10) / 10;
      isCyclingAcceptable = startsPerHour <= 10.0;
    }

    const wireToWaterPowerKw = isOn ? (connectedPump?.powerKw ?? 0) : 0;
    const operatingHoursPerDay =
      isOn && qPumpM3s > 0 && inflowLs > 0
        ? Math.min(24, (inflowLs / (qPumpM3s * 1000)) * 24)
        : 0;
    const dailyKwh = Math.round((wireToWaterPowerKw * operatingHoursPerDay) * 10) / 10;
    const annualCost = Math.round(dailyKwh * 365 * 0.12);

    dailyEnergyKwh += dailyKwh;

    return {
      wetWellId: w.id,
      inflowLs,
      pumpDischargeLs,
      effectiveVolumeM3: effectiveVolM3,
      cycleTimeMinutes: cycleTimeMin,
      startsPerHour,
      operatingHeadM: headM,
      wireToWaterPowerKw,
      dailyPumpingKwh: dailyKwh,
      annualEnergyCostUsd: annualCost,
      isCyclingAcceptable,
    };
  });

  const annualEnergyCostUsd = Math.round(dailyEnergyKwh * 365 * 0.12);

  // 12. 1D Saint-Venant Dynamic Wave Preissmann Slot & Geyser Simulation (when routingMethod === 'DYNAMICWAVE')
  let dynamicWaveSimulationResult: DynamicWaveSimulationResult | undefined = undefined;
  const geyserRiskManholeIds: string[] = [];

  conduits.forEach((c) => {
    const diaM = (c.diameterMm || 300) / 1000.0;
    const aFull = (Math.PI * diaM * diaM) / 4.0;
    c.preissmannSlotWidthM = Math.round(((G * aFull) / (15.0 * 15.0)) * 10000) / 10000;
    c.hadFlowReversal = false;
  });

  let overallConverged = true;
  if (routingMethod === 'DYNAMICWAVE' && conduits.length > 0 && manholes.length > 0) {
    dynamicWaveSimulationResult = runDynamicWaveSimulation({
      ...network,
      manholes,
      conduits,
      wetWells,
      pumps,
      forceMains,
      outfalls,
    });
    overallConverged = dynamicWaveSimulationResult.converged;

    dynamicWaveSimulationResult.conduitResults.forEach((dyn, cid) => {
      const c = conduits.find((cond) => cond.id === cid);
      if (c) {
        c.hadFlowReversal = dyn.hadFlowReversal;
        if (dyn.isSurcharged && !surchargedConduitIds.includes(c.id)) {
          c.isSurcharged = true;
          surchargedConduitIds.push(c.id);
        }
      }
    });

    dynamicWaveSimulationResult.manholeResults.forEach((dyn, mid) => {
      const m = manholes.find((mh) => mh.id === mid);
      if (m) {
        m.geyserRisk = dyn.geyserRisk;
        m.peakAirPressureKPa = dyn.peakAirPressureKPa;
        if (dyn.geyserRisk === 'Critical' || dyn.geyserRisk === 'Severe') {
          if (!geyserRiskManholeIds.includes(m.id)) geyserRiskManholeIds.push(m.id);
        }
        if (dyn.isFlooded && !floodedManholeIds.includes(m.id)) {
          m.isFlooding = true;
          floodedManholeIds.push(m.id);
        }
        if (dyn.isSurcharged && !m.isSurcharged) {
          m.isSurcharged = true;
        }
        if (dyn.peakHglM > (m.waterElevationM ?? -Infinity)) {
          m.waterElevationM = dyn.peakHglM;
          m.waterDepthM = Math.round(Math.max(0, dyn.peakHglM - m.invertElevation) * 100) / 100;
        }
      }
    });
  } else {
    manholes.forEach((m) => {
      m.geyserRisk = 'None';
      m.peakAirPressureKPa = 101.3;
    });
  }

  const summary: WastewaterSimulationSummary = {
    converged: overallConverged,
    runTimestamp: new Date().toISOString().replace('T', ' ').slice(0, 19),
    routingMethod,
    designStandard,
    totalPopulation,
    totalDryWeatherFlowLs: Math.round(totalDryWeatherFlowLs * 100) / 100,
    totalPeakSanitaryFlowLs: Math.round(totalPeakSanitaryFlowLs * 100) / 100,
    totalInflowInfiltrationLs: Math.round(totalInflowInfiltrationLs * 100) / 100,
    totalOutfallDischargeLs: Math.round(totalOutfallDischargeLs * 100) / 100,
    flowImbalanceLs,
    totalGravityConduitLengthM: Math.round(totalGravityLength * 10) / 10,
    totalForceMainLengthM: Math.round(totalForceMainLength * 10) / 10,
    maxCapacityUtilizationRatio: Math.round(maxCapacityRatio * 100) / 100,
    criticalConduitId,
    minVelocityMs: minVelocity === 999 ? 0 : Math.round(minVelocity * 100) / 100,
    minVelocityConduitId,
    maxVelocityMs: Math.round(maxVelocity * 100) / 100,
    maxVelocityConduitId,
    minTractiveForcePa: minTractiveForce === 999 ? 0 : Math.round(minTractiveForce * 100) / 100,
    minTractiveForceConduitId,
    dropManholeCount,
    totalPumpingPowerKw: Math.round(totalPumpPowerKw * 10) / 10,
    dailyEnergyKwh: Math.round(dailyEnergyKwh * 10) / 10,
    annualEnergyCostUsd,
    surchargedConduitIds,
    subCleansingConduitIds,
    scourWarningConduitIds,
    reverseSlopeConduitIds,
    floodedManholeIds,
    geyserRiskManholeIds,
    dynamicWaveSimulationResult,

    hourlySimulationPoints,
    constraintDesignResults,
    h2sCorrosionResults,
    inflowInfiltrationResults,
    liftStationCycleResults,
  };

  return {
    updatedNetwork: {
      ...network,
      manholes,
      conduits,
      wetWells,
      pumps,
      forceMains,
      outfalls,
    },
    summary,
  };
}

/**
 * Automatically applies constraint-based recommended diameters and slopes
 * to gravity conduits and cascades invert adjustments downstream along the DAG.
 */
export function applyAutoDesignSizing(
  network: WastewaterNetwork,
  recommendations: SewerConstraintDesignResult[]
): WastewaterNetwork {
  const recMap = new Map(recommendations.map((r) => [r.conduitId, r]));
  const updatedManholes = network.manholes.map((m) => ({ ...m }));
  const mhMap = new Map(updatedManholes.map((m) => [m.id, m]));

  const updatedConduits = network.conduits.map((c) => {
    const rec = recMap.get(c.id);
    if (!rec) return { ...c };
    const newDia = rec.recommendedDiameterMm;
    const newSlopeMPerM = Math.max(0.0005, rec.recommendedSlopePercent / 100);
    return {
      ...c,
      diameterMm: newDia,
      slopeMPerM: newSlopeMPerM,
    };
  });

  // Topologically update inverts without leaving breaks across cascaded manholes
  const visited = new Set<string>();
  for (let pass = 0; pass < updatedConduits.length; pass++) {
    let anyChanged = false;
    for (const c of updatedConduits) {
      const upMh = mhMap.get(c.startNodeId);
      const dnMh = mhMap.get(c.endNodeId);
      if (upMh && visited.has(upMh.id)) {
        c.upstreamInvertM = Math.min(c.upstreamInvertM, upMh.invertElevation);
      }
      const newDnInv = Math.round((c.upstreamInvertM - c.slopeMPerM * c.lengthM) * 100) / 100;
      if (Math.abs(newDnInv - c.downstreamInvertM) > 1e-3) {
        c.downstreamInvertM = newDnInv;
        anyChanged = true;
      }
      if (dnMh && newDnInv < dnMh.invertElevation) {
        dnMh.invertElevation = newDnInv;
        dnMh.depth = Math.round(Math.max(1.2, dnMh.rimElevation - dnMh.invertElevation) * 100) / 100;
        visited.add(dnMh.id);
        anyChanged = true;
      }
    }
    if (!anyChanged) break;
  }

  return {
    ...network,
    manholes: updatedManholes,
    conduits: updatedConduits,
  };
}
