/**
 * 1D Saint-Venant Dynamic Wave Sewer Routing with Preissmann Virtual Slot
 * and Two-Phase Air Geyser Prediction.
 *
 * Implements:
 * 1. 1D Saint-Venant partial-flow and surcharged open-channel/pressurized PDE routing.
 * 2. Preissmann virtual slot for seamless transition to surcharged closed-conduit flow.
 * 3. 4-point implicit Preissmann box scheme (theta in [0.55, 1.0]).
 * 4. Coupled nodal manhole storage continuity with surface flood weir discharge.
 * 5. Newton-Raphson nonlinear loop with CSR sparse Jacobian assembly & iterative solve.
 * 6. Dropshaft two-phase air pocket compression & geyser blowout risk index.
 */

import {
  WastewaterNetwork,
  WastewaterManhole,
  WastewaterOutfall,
  WastewaterWetWell,
} from '../types/wastewater';

const G = 9.80665;
const P_ATM_PA = 101325.0; // 1 atm in Pa
const RHO_WATER = 1000.0;
const RHO_AIR = 1.225;
const GAMMA_AIR = 1.4; // Adiabatic compression index

export interface DynamicWaveOptions {
  simulationDurationSec?: number; // Total simulation window (default 3600s or 600s)
  dtSec?: number; // Time step (default 5s to 15s)
  thetaWeight?: number; // Preissmann temporal weighting factor (0.55 - 1.0, default 0.60)
  waveCelerityA?: number; // Pressure wave speed in surcharged slot (m/s, default 15.0 m/s)
  maxIterations?: number; // Max Newton-Raphson iterations per step (default 25)
  tolerance?: number; // Convergence tolerance for head/discharge (default 1e-4)
}

export interface ConduitDynamicResult {
  conduitId: string;
  maxDepthM: number;
  maxCapacityRatio: number; // max d/D
  peakFlowLs: number;
  minFlowLs: number;
  peakVelocityMs: number;
  isSurcharged: boolean;
  hadFlowReversal: boolean;
  finalHglUpstreamM: number;
  finalHglDownstreamM: number;
}

export interface ManholeDynamicResult {
  manholeId: string;
  peakHglM: number;
  maxDepthM: number;
  isSurcharged: boolean;
  isFlooded: boolean;
  floodedVolumeM3: number;
  peakAirPressureKPa: number;
  geyserRisk: 'None' | 'Moderate' | 'Severe' | 'Critical';
  maxDropshaftAirEntrainmentLs: number;
}

export interface DynamicWaveTimeSeriesPoint {
  timeSec: number;
  totalInflowLs: number;
  totalOutflowLs: number;
  floodedManholesCount: number;
  surchargedPipesCount: number;
  maxCapacityRatio: number;
  manholeHglMap: Record<string, number>;
  conduitFlowMap: Record<string, number>;
}

export interface DynamicWaveSimulationResult {
  converged: boolean;
  iterationsCount: number;
  continuityErrorPercent: number;
  durationSec: number;
  dtSec: number;
  conduitResults: Map<string, ConduitDynamicResult>;
  manholeResults: Map<string, ManholeDynamicResult>;
  timeSeries: DynamicWaveTimeSeriesPoint[];
  criticalGeyserManholes: string[];
  surchargedConduitIds: string[];
}

/**
 * Evaluates circular open-channel cross-section with Preissmann virtual slot
 */
export function getPreissmannSection(
  depthM: number,
  diameterM: number,
  celerityA: number = 15.0
): {
  areaM2: number;
  topWidthM: number;
  hydraulicRadiusM: number;
  dAdy: number;
  isSurcharged: boolean;
} {
  const D = Math.max(0.1, diameterM);
  const Afull = (Math.PI * D * D) / 4.0;
  const Pfull = Math.PI * D;

  // Preissmann slot width: Ts = g * Afull / a^2 (Eq. 3.3)
  const slotWidthTs = Math.max(0.001, (G * Afull) / (celerityA * celerityA));

  if (depthM <= D) {
    // Open-channel circular partial flow
    const y = Math.max(0.001, depthM);
    const xi = Math.max(0.0001, Math.min(0.9999, y / D));
    const theta = 2.0 * Math.acos(1.0 - 2.0 * xi);

    const A = (D * D * (theta - Math.sin(theta))) / 8.0;
    const T = Math.max(0.001, D * Math.sin(theta / 2.0));
    const P = Math.max(0.001, (D * theta) / 2.0);
    const Rh = Math.max(0.0005, A / P);

    return {
      areaM2: Math.max(1e-5, A),
      topWidthM: T,
      hydraulicRadiusM: Rh,
      dAdy: T,
      isSurcharged: false,
    };
  } else {
    // Pressurized flow through Preissmann slot
    const surchargeDepth = depthM - D;
    const A = Afull + slotWidthTs * surchargeDepth;
    const T = slotWidthTs;
    const Rh = Afull / Pfull; // Traditional SWMM / Preissmann pressurized Rh

    return {
      areaM2: A,
      topWidthM: T,
      hydraulicRadiusM: Rh,
      dAdy: slotWidthTs,
      isSurcharged: true,
    };
  }
}

/**
 * Calculates dynamic friction slope Sf
 * Sf = n^2 * |Q| * Q / (A^2 * Rh^(4/3))
 */
export function getDynamicFrictionSlope(
  dischargeM3s: number,
  areaM2: number,
  hydraulicRadiusM: number,
  manningN: number
): number {
  if (areaM2 <= 1e-6 || hydraulicRadiusM <= 1e-6) return 0.0;
  const v = dischargeM3s / areaM2;
  const rh43 = Math.pow(hydraulicRadiusM, 4.0 / 3.0);
  return (manningN * manningN * Math.abs(v) * v) / rh43;
}

/**
 * Compressed Sparse Row (CSR) Linear Solver for Preissmann Box Implicit Jacobians
 * Solves A * x = b via Bi-Conjugate Gradient Stabilized (BiCGSTAB) with Jacobi preconditioning.
 */
export class CsrMatrix {
  public n: number;
  public rowPtr: Int32Array;
  public colIdx: Int32Array;
  public values: Float64Array;

  constructor(n: number, rowPtr: Int32Array, colIdx: Int32Array, values: Float64Array) {
    this.n = n;
    this.rowPtr = rowPtr;
    this.colIdx = colIdx;
    this.values = values;
  }

  public multiply(x: Float64Array, y: Float64Array): void {
    for (let i = 0; i < this.n; i++) {
      let sum = 0.0;
      const start = this.rowPtr[i];
      const end = this.rowPtr[i + 1];
      for (let k = start; k < end; k++) {
        sum += this.values[k] * x[this.colIdx[k]];
      }
      y[i] = sum;
    }
  }

  public solveBiCGSTAB(b: Float64Array, maxIter: number = 200, tol: number = 1e-7): Float64Array {
    const n = this.n;
    const x = new Float64Array(n);

    // Diagonal Jacobi preconditioner
    const diagInv = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let diag = 1.0;
      for (let k = this.rowPtr[i]; k < this.rowPtr[i + 1]; k++) {
        if (this.colIdx[k] === i) {
          diag = this.values[k];
          break;
        }
      }
      diagInv[i] = Math.abs(diag) > 1e-12 ? 1.0 / diag : 1.0;
    }

    const r = new Float64Array(n);
    const Ax = new Float64Array(n);
    this.multiply(x, Ax);
    for (let i = 0; i < n; i++) r[i] = b[i] - Ax[i];

    const rHat = new Float64Array(r);
    const p = new Float64Array(n);
    const v = new Float64Array(n);
    const s = new Float64Array(n);
    const t = new Float64Array(n);
    const yArr = new Float64Array(n);
    const zArr = new Float64Array(n);

    let rho1 = 1.0;
    let alpha = 1.0;
    let omega = 1.0;

    let normB = 0.0;
    for (let i = 0; i < n; i++) normB += b[i] * b[i];
    normB = Math.sqrt(normB);
    if (normB < 1e-12) return x;

    for (let iter = 0; iter < maxIter; iter++) {
      let rho2 = 0.0;
      for (let i = 0; i < n; i++) rho2 += rHat[i] * r[i];

      if (Math.abs(rho2) < 1e-20) break;

      if (iter === 0) {
        for (let i = 0; i < n; i++) p[i] = r[i];
      } else {
        if (Math.abs(omega) < 1e-20 || Math.abs(rho1) < 1e-20) break;
        const beta = (rho2 / rho1) * (alpha / omega);
        if (!Number.isFinite(beta)) break;
        for (let i = 0; i < n; i++) {
          p[i] = r[i] + beta * (p[i] - omega * v[i]);
        }
      }

      // Precondition y = K^-1 * p
      for (let i = 0; i < n; i++) yArr[i] = diagInv[i] * p[i];
      this.multiply(yArr, v);

      let rHatV = 0.0;
      for (let i = 0; i < n; i++) rHatV += rHat[i] * v[i];
      if (Math.abs(rHatV) < 1e-20) break;
      alpha = rho2 / rHatV;

      for (let i = 0; i < n; i++) s[i] = r[i] - alpha * v[i];

      let normS = 0.0;
      for (let i = 0; i < n; i++) normS += s[i] * s[i];
      if (Math.sqrt(normS) < tol * normB) {
        for (let i = 0; i < n; i++) x[i] += alpha * yArr[i];
        break;
      }

      // Precondition z = K^-1 * s
      for (let i = 0; i < n; i++) zArr[i] = diagInv[i] * s[i];
      this.multiply(zArr, t);

      let tt = 0.0;
      let ts = 0.0;
      for (let i = 0; i < n; i++) {
        tt += t[i] * t[i];
        ts += t[i] * s[i];
      }
      omega = Math.abs(tt) > 1e-20 ? ts / tt : 0.0;

      for (let i = 0; i < n; i++) {
        x[i] += alpha * yArr[i] + omega * zArr[i];
        r[i] = s[i] - omega * t[i];
      }

      rho1 = rho2;

      let resNorm = 0.0;
      for (let i = 0; i < n; i++) resNorm += r[i] * r[i];
      if (Math.sqrt(resNorm) < tol * normB) break;
    }

    return x;
  }
}

/**
 * Builds CSR representation from a coordinate list of triplets (row, col, value)
 */
export function buildCsrFromTriplets(
  n: number,
  triplets: { row: number; col: number; val: number }[]
): CsrMatrix {
  // Aggregate duplicates
  const map = new Map<string, number>();
  for (const tr of triplets) {
    if (tr.row < 0 || tr.row >= n || tr.col < 0 || tr.col >= n) continue;
    const key = `${tr.row},${tr.col}`;
    map.set(key, (map.get(key) ?? 0.0) + tr.val);
  }

  const rowCounts = new Int32Array(n);
  for (const key of map.keys()) {
    const comma = key.indexOf(',');
    const r = parseInt(key.slice(0, comma), 10);
    rowCounts[r]++;
  }

  const rowPtr = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) {
    rowPtr[i + 1] = rowPtr[i] + rowCounts[i];
  }

  const nnz = rowPtr[n];
  const colIdx = new Int32Array(nnz);
  const values = new Float64Array(nnz);
  const currentOffset = new Int32Array(rowPtr);

  for (const [key, val] of map.entries()) {
    const comma = key.indexOf(',');
    const r = parseInt(key.slice(0, comma), 10);
    const c = parseInt(key.slice(comma + 1), 10);
    const idx = currentOffset[r]++;
    colIdx[idx] = c;
    values[idx] = val;
  }

  return new CsrMatrix(n, rowPtr, colIdx, values);
}

function getDiurnalMultiplier(network: WastewaterNetwork, timeSec: number): number {
  const hourFloat = ((timeSec / 3600.0) % 24.0 + 24.0) % 24.0;
  const mults = network.patterns?.[0]?.multipliers;
  if (mults && mults.length > 0) {
    const idx = Math.floor(hourFloat) % mults.length;
    return Math.max(0.1, mults[idx] ?? 1.0);
  }
  const diurnalMult = 1.0 + 0.5 * Math.sin(((hourFloat - 4.0) * Math.PI) / 12.0);
  return Math.max(0.5, diurnalMult);
}

function getManholeInflowM3s(m: WastewaterManhole, timeSec: number, network: WastewaterNetwork): number {
  const pop = Math.max(0, m.population || 0);
  const lpcd = Math.max(0, m.unitLoadingLpcd ?? 135);
  const avgPopLs = (pop * lpcd) / 86400.0;
  const sanitaryLs = avgPopLs + (m.baseDryWeatherFlowLs || 0);
  const mult = getDiurnalMultiplier(network, timeSec);
  const iiLs = Math.max(0, m.inflowInfiltrationLs || 0);
  return (sanitaryLs * mult + iiLs) / 1000.0;
}

/**
 * Computes pumped discharge Q_pump (m3/s) for a pump + connected force main resistance
 * under current suction node head Hu and discharge node head Hd.
 */
function solvePumpForceMainFlowM3s(
  pump: {
    status: 'ON' | 'OFF';
    ratedDischargeLs: number;
    dynamicHeadM: number;
    shutoffHeadM?: number;
    maxFlowLs?: number;
    vfdSpeedRatio?: number;
  },
  suctionH: number,
  dischargeH: number,
  minCutLevelM: number | null,
  kSysPerM3s1852: number
): number {
  if (pump.status !== 'ON') return 0.0;

  let levelGain = 1.0;
  if (minCutLevelM !== null) {
    if (suctionH <= minCutLevelM) return 0.0;
    const band = 0.15;
    if (suctionH < minCutLevelM + band) {
      levelGain = (suctionH - minCutLevelM) / band;
    }
  }

  const speed = Math.max(0.3, pump.vfdSpeedRatio ?? 1.0);
  const qRated = Math.max(0.001, ((pump.ratedDischargeLs || 30.0) / 1000.0) * speed);
  const hRated = Math.max(1.0, (pump.dynamicHeadM || 20.0) * speed * speed);
  const hShutoff = Math.max(
    hRated + 1.0,
    (pump.shutoffHeadM ?? hRated * 1.33) * speed * speed
  );
  const qMax = Math.max(qRated * 1.2, ((pump.maxFlowLs ?? (pump.ratedDischargeLs || 30.0) * 1.6) / 1000.0) * speed);

  const staticLift = dischargeH - suctionH;
  if (staticLift >= hShutoff) return 0.0;

  // Pump curve H_pump(Q) = hShutoff - a * Q^2 where a = (hShutoff - hRated) / qRated^2
  const aPump = (hShutoff - hRated) / (qRated * qRated);
  // Solve f(Q) = hShutoff - aPump*Q^2 - kSys*Q^1.852 - staticLift = 0
  let lo = 0.0;
  let hi = qMax;
  for (let it = 0; it < 20; it++) {
    const mid = 0.5 * (lo + hi);
    const hAvail = hShutoff - aPump * mid * mid - kSysPerM3s1852 * Math.pow(mid, 1.852);
    if (hAvail > staticLift) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi) * levelGain;
}

/**
 * Executes a full 1D Saint-Venant Dynamic Wave routing simulation
 * with Preissmann virtual slot, coupled lift stations, and dropshaft air pocket geyser tracking.
 */
export function runDynamicWaveSimulation(
  network: WastewaterNetwork,
  options: DynamicWaveOptions = {}
): DynamicWaveSimulationResult {
  const durationSec = Math.max(60.0, options.simulationDurationSec ?? 600.0);
  const dtSec = Math.max(1.0, Math.min(30.0, options.dtSec ?? 5.0));
  const theta = Math.max(0.55, Math.min(1.0, options.thetaWeight ?? 0.60));
  const celerityA = Math.max(5.0, options.waveCelerityA ?? 15.0);
  const maxIter = options.maxIterations ?? 25;
  const tol = options.tolerance ?? 1e-4;

  const manholes = network.manholes || [];
  const wetWells = network.wetWells || [];
  const outfalls = network.outfalls || [];
  const conduits = network.conduits || [];
  const pumps = network.pumps || [];
  const forceMains = network.forceMains || [];

  type NodeEntry =
    | { index: number; type: 'manhole'; element: WastewaterManhole }
    | { index: number; type: 'wet-well'; element: WastewaterWetWell }
    | { index: number; type: 'outfall'; element: WastewaterOutfall };

  const nodeMap = new Map<string, NodeEntry>();
  const indexToEntry: NodeEntry[] = [];

  for (const m of manholes) {
    const entry: NodeEntry = { index: indexToEntry.length, type: 'manhole', element: m };
    nodeMap.set(m.id, entry);
    indexToEntry.push(entry);
  }
  for (const w of wetWells) {
    const entry: NodeEntry = { index: indexToEntry.length, type: 'wet-well', element: w };
    nodeMap.set(w.id, entry);
    indexToEntry.push(entry);
  }
  for (const o of outfalls) {
    const entry: NodeEntry = { index: indexToEntry.length, type: 'outfall', element: o };
    nodeMap.set(o.id, entry);
    indexToEntry.push(entry);
  }

  const N = indexToEntry.length;
  const numConduits = conduits.length;

  if (N === 0) {
    return {
      converged: true,
      iterationsCount: 0,
      continuityErrorPercent: 0,
      durationSec,
      dtSec,
      conduitResults: new Map(),
      manholeResults: new Map(),
      timeSeries: [],
      criticalGeyserManholes: [],
      surchargedConduitIds: [],
    };
  }

  // State vectors: Nodal HGL elevations H_j (m MSL)
  const H = new Float64Array(N);
  const Hprev = new Float64Array(N);
  const Q = new Float64Array(numConduits);
  const Qprev = new Float64Array(numConduits);

  // Pair each pump with any force main serving its discharge link
  const pairedForceMainIds = new Set<string>();
  const pumpLinks = pumps.map((p) => {
    const fm = forceMains.find(
      (f) => f.startNodeId === p.startNodeId && f.endNodeId === p.endNodeId
    ) || forceMains.find((f) => f.startNodeId === p.endNodeId);
    if (fm) pairedForceMainIds.add(fm.id);
    const fmDiaM = Math.max(0.05, (fm?.diameterMm || 200) / 1000.0);
    const fmLenM = Math.max(10.0, fm?.lengthM || 100.0);
    const fmC = fm?.cFactor || 120.0;
    const kSysPerM3s1852 = 10.67 * Math.pow(1.0 / fmC, 1.852) * Math.pow(fmDiaM, -4.87) * fmLenM;
    return { pump: p, kSysPerM3s1852 };
  });

  const standaloneForceMains = forceMains.filter((fm) => !pairedForceMainIds.has(fm.id));

  // Air pocket states for dropshaft manholes
  interface AirPocketState {
    volumeM3: number;
    initialVolumeM3: number;
    airMassKg: number;
    initialAirMassKg: number;
    pressurePa: number;
    peakPressurePa: number;
    maxAirEntrainmentLs: number;
    geyserRisk: 'None' | 'Moderate' | 'Severe' | 'Critical';
  }
  const airPocketMap = new Map<string, AirPocketState>();
  const MH_INIT_DEPTH = 0.05;

  for (const m of manholes) {
    const chamberArea = (Math.PI * Math.pow((m.diameterMm || 1200) / 1000.0, 2)) / 4.0;
    const depth = Math.max(1.0, m.depth || (m.rimElevation - m.invertElevation) || 2.5);
    const initialAirVol = Math.max(0.5, chamberArea * Math.max(0.5, depth - MH_INIT_DEPTH));
    const initialAirMass = initialAirVol * RHO_AIR;
    airPocketMap.set(m.id, {
      volumeM3: initialAirVol,
      initialVolumeM3: initialAirVol,
      airMassKg: initialAirMass,
      initialAirMassKg: initialAirMass,
      pressurePa: P_ATM_PA,
      peakPressurePa: P_ATM_PA,
      maxAirEntrainmentLs: 0.0,
      geyserRisk: 'None',
    });
  }

  // Initialize nodal HGL
  for (let i = 0; i < N; i++) {
    const entry = indexToEntry[i];
    if (entry.type === 'manhole') {
      H[i] = entry.element.invertElevation + MH_INIT_DEPTH;
    } else if (entry.type === 'wet-well') {
      const w = entry.element;
      const midLevel = 0.5 * (w.minWaterLevelM + w.maxWaterLevelM);
      H[i] = Math.max(w.floorElevation + 0.3, Math.min(w.rimElevation - 0.5, midLevel));
    } else {
      const o = entry.element;
      H[i] = o.receivingWaterElevation ?? (o.invertElevation + 0.25);
    }
    Hprev[i] = H[i];
  }

  // Initialize conduit flows to 0 so initial continuity matches initial storage seamlessly
  for (let k = 0; k < numConduits; k++) {
    Q[k] = 0.0;
    Qprev[k] = 0.0;
  }

  // Precompute conduit endpoint indices & storage split weights (internal nodes carry 100% of conduit storage)
  const conduitEndpoints = conduits.map((c) => {
    const uNode = nodeMap.get(c.startNodeId);
    const dNode = nodeMap.get(c.endNodeId);
    const uInternal = uNode && uNode.type !== 'outfall';
    const dInternal = dNode && dNode.type !== 'outfall';
    let wU = 0.0;
    let wD = 0.0;
    if (uInternal && dInternal) {
      wU = 0.5;
      wD = 0.5;
    } else if (uInternal) {
      wU = 1.0;
    } else if (dInternal) {
      wD = 1.0;
    }
    return { uNode, dNode, wU, wD };
  });

  // Helper to compute exact internal nodal storage volume vector V[0..N-1] (chamber + apportioned conduit volume)
  const computeNodeVolumes = (heads: Float64Array): Float64Array => {
    const V = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const entry = indexToEntry[i];
      if (entry.type === 'manhole') {
        const Dmh = (entry.element.diameterMm || 1200) / 1000.0;
        const Amh = (Math.PI * Dmh * Dmh) / 4.0;
        V[i] = Amh * Math.max(0.0, heads[i] - entry.element.invertElevation);
      } else if (entry.type === 'wet-well') {
        const Dww = Math.max(1.0, entry.element.diameterM || 3.5);
        const Aww = (Math.PI * Dww * Dww) / 4.0;
        V[i] = Aww * Math.max(0.0, heads[i] - entry.element.floorElevation);
      }
    }
    for (let k = 0; k < numConduits; k++) {
      const ep = conduitEndpoints[k];
      if (!ep.uNode || !ep.dNode) continue;
      if (ep.wU === 0 && ep.wD === 0) continue;
      const c = conduits[k];
      const L = Math.max(5.0, c.lengthM);
      const D = (c.diameterMm || 300) / 1000.0;
      const yu = Math.max(0.0, heads[ep.uNode.index] - c.upstreamInvertM);
      const yd = Math.max(0.0, heads[ep.dNode.index] - c.downstreamInvertM);
      const yAvg = 0.5 * (yu + yd);
      const geom = getPreissmannSection(yAvg, D, celerityA);
      const volK = geom.areaM2 * L;
      if (ep.wU > 0) V[ep.uNode.index] += ep.wU * volK;
      if (ep.wD > 0) V[ep.dNode.index] += ep.wD * volK;
    }
    return V;
  };

  let Vprev = computeNodeVolumes(Hprev);
  let initialStorageM3 = 0.0;
  for (let i = 0; i < N; i++) initialStorageM3 += Vprev[i];

  // Envelopes & metrics
  const conduitPeakFlow = new Float64Array(numConduits);
  const conduitMinFlow = new Float64Array(numConduits).fill(Infinity);
  const conduitMaxDepth = new Float64Array(numConduits);
  const conduitMaxCapRatio = new Float64Array(numConduits);
  const conduitSurcharged = new Array<boolean>(numConduits).fill(false);
  const conduitReversed = new Array<boolean>(numConduits).fill(false);

  const manholePeakHgl = new Float64Array(manholes.length);
  const manholeMaxDepth = new Float64Array(manholes.length);
  const manholeFlooded = new Array<boolean>(manholes.length).fill(false);
  const manholeFloodedVol = new Float64Array(manholes.length);

  for (let i = 0; i < manholes.length; i++) {
    manholePeakHgl[i] = H[i];
    manholeMaxDepth[i] = H[i] - manholes[i].invertElevation;
  }

  let totalSimulatedInflowM3 = 0.0;
  let totalSimulatedOutflowM3 = 0.0;
  let totalSimulatedFloodM3 = 0.0;
  let allStepsConverged = true;
  let totalNewtonIters = 0;

  const totalSteps = Math.ceil(durationSec / dtSec);
  const timeSeries: DynamicWaveTimeSeriesPoint[] = [];

  for (let step = 0; step < totalSteps; step++) {
    const t = step * dtSec;
    Hprev.set(H);
    Qprev.set(Q);
    Vprev = computeNodeVolumes(Hprev);

    let stepConverged = false;
    let lastResMax = Infinity;
    const latestFloodQ = new Float64Array(N);
    const pumpFlows = new Float64Array(pumpLinks.length);
    const fmFlows = new Float64Array(standaloneForceMains.length);

    for (let iter = 0; iter < maxIter; iter++) {
      totalNewtonIters++;
      const R = new Float64Array(N);
      const triplets: { row: number; col: number; val: number }[] = [];
      latestFloodQ.fill(0);

      // 1. Conduits: 1D Dynamic Wave Preissmann Box + Upwind Dry-Bed Cut-Off + Exact Quadratic Friction
      const evalConduitQ = (k: number, Hu: number, Hd: number): { q: number; yu: number; yd: number; yAvg: number; dAdy: number } => {
        const c = conduits[k];
        const uIdx = conduitEndpoints[k].uNode!.index;
        const dIdx = conduitEndpoints[k].dNode!.index;
        const L = Math.max(5.0, c.lengthM);
        const D = (c.diameterMm || 300) / 1000.0;
        const n = c.manningN || 0.013;

        const yu = Math.max(0.0, Hu - c.upstreamInvertM);
        const yd = Math.max(0.0, Hd - c.downstreamInvertM);
        const yAvg = 0.5 * (yu + yd);
        const geomStorage = getPreissmannSection(Math.max(0.001, yAvg), D, celerityA);

        // Effective downstream head for free overfalls into deep manholes / wet wells
        const minOverfallHead = c.downstreamInvertM + Math.min(0.4 * yu, 0.2 * D);
        const hdEff = Hd >= minOverfallHead ? Hd : minOverfallHead;
        const yuPrev = Math.max(0.0, Hprev[uIdx] - c.upstreamInvertM);
        const minOverfallPrev = c.downstreamInvertM + Math.min(0.4 * yuPrev, 0.2 * D);
        const hdEffPrev = Math.max(Hprev[dIdx], minOverfallPrev);

        const grad = theta * (Hu - hdEff) + (1.0 - theta) * (Hprev[uIdx] - hdEffPrev);

        // Upwind hydraulic depth prevents downstream tailwater from sucking water out of an empty upstream manhole
        const donorY = grad >= 0 ? yu : yd;
        if (donorY <= 1e-5) {
          return { q: 0.0, yu, yd, yAvg, dAdy: geomStorage.dAdy };
        }

        const isSurcharged = yu >= D && yd >= D;
        const yHyd = isSurcharged
          ? Math.max(D, yAvg)
          : Math.max(0.001, 0.8 * donorY + 0.2 * Math.min(yu, yd));
        const geom = getPreissmannSection(yHyd, D, celerityA);
        const A = geom.areaM2;
        const Rh = geom.hydraulicRadiusM;

        // C1-smoothstep dry-bed transition factor (0 at donorY=0 -> 1 at donorY=0.03m)
        const wetT = Math.max(0.0, Math.min(1.0, donorY / 0.03));
        const wetGain = wetT * wetT * (3.0 - 2.0 * wetT);

        const transCoeff = (G * A * dtSec) / L;
        const qRhs = Qprev[k] + transCoeff * grad;
        const cFric = (dtSec * G * n * n) / (Math.pow(Rh, 4.0 / 3.0) * Math.max(1e-5, A));

        let qSolved = qRhs;
        if (cFric > 1e-9) {
          const sign = qRhs >= 0 ? 1.0 : -1.0;
          qSolved = (sign * (Math.sqrt(1.0 + 4.0 * cFric * Math.abs(qRhs)) - 1.0)) / (2.0 * cFric);
        }

        return { q: qSolved * wetGain, yu, yd, yAvg, dAdy: geomStorage.dAdy };
      };

      for (let k = 0; k < numConduits; k++) {
        const c = conduits[k];
        const ep = conduitEndpoints[k];
        if (!ep.uNode || !ep.dNode) continue;

        const uIdx = ep.uNode.index;
        const dIdx = ep.dNode.index;
        const Hu = H[uIdx];
        const Hd = H[dIdx];
        const L = Math.max(5.0, c.lengthM);

        const baseRes = evalConduitQ(k, Hu, Hd);
        Q[k] = baseRes.q;

        R[uIdx] -= Q[k];
        R[dIdx] += Q[k];

        const epsH = 1e-4;
        const qDu = evalConduitQ(k, Hu + epsH, Hd).q;
        const qDd = evalConduitQ(k, Hu, Hd + epsH).q;
        const dQ_dHu = (qDu - baseRes.q) / epsH;
        const dQ_dHd = (qDd - baseRes.q) / epsH;

        triplets.push({ row: uIdx, col: uIdx, val: -dQ_dHu });
        triplets.push({ row: uIdx, col: dIdx, val: -dQ_dHd });
        triplets.push({ row: dIdx, col: uIdx, val: dQ_dHu });
        triplets.push({ row: dIdx, col: dIdx, val: dQ_dHd });

        // Conduit storage capacitance Jacobian contribution: -w * 0.5 * L * dAdy / dtSec
        const storDeriv = (0.5 * L * baseRes.dAdy) / dtSec;
        if (ep.wU > 0) {
          if (Hu >= c.upstreamInvertM) triplets.push({ row: uIdx, col: uIdx, val: -ep.wU * storDeriv });
          if (Hd >= c.downstreamInvertM) triplets.push({ row: uIdx, col: dIdx, val: -ep.wU * storDeriv });
        }
        if (ep.wD > 0) {
          if (Hu >= c.upstreamInvertM) triplets.push({ row: dIdx, col: uIdx, val: -ep.wD * storDeriv });
          if (Hd >= c.downstreamInvertM) triplets.push({ row: dIdx, col: dIdx, val: -ep.wD * storDeriv });
        }
      }

      // 2. Active Pumps & Force Mains
      for (let pIdx = 0; pIdx < pumpLinks.length; pIdx++) {
        const { pump, kSysPerM3s1852 } = pumpLinks[pIdx];
        const sNode = nodeMap.get(pump.startNodeId);
        const dNode = nodeMap.get(pump.endNodeId);
        if (!sNode || !dNode) continue;

        const minCut = sNode.type === 'wet-well' ? sNode.element.minWaterLevelM : null;
        const qp = solvePumpForceMainFlowM3s(
          pump,
          H[sNode.index],
          H[dNode.index],
          minCut,
          kSysPerM3s1852
        );
        pumpFlows[pIdx] = qp;
        R[sNode.index] -= qp;
        R[dNode.index] += qp;

        if (qp > 1e-6) {
          const epsH = 0.05;
          const qpDs = solvePumpForceMainFlowM3s(pump, H[sNode.index] + epsH, H[dNode.index], minCut, kSysPerM3s1852);
          const qpDd = solvePumpForceMainFlowM3s(pump, H[sNode.index], H[dNode.index] + epsH, minCut, kSysPerM3s1852);
          const dQ_dHs = (qpDs - qp) / epsH;
          const dQ_dHd = (qpDd - qp) / epsH;
          triplets.push({ row: sNode.index, col: sNode.index, val: -dQ_dHs });
          triplets.push({ row: sNode.index, col: dNode.index, val: -dQ_dHd });
          triplets.push({ row: dNode.index, col: sNode.index, val: dQ_dHs });
          triplets.push({ row: dNode.index, col: dNode.index, val: dQ_dHd });
        }
      }

      for (let fIdx = 0; fIdx < standaloneForceMains.length; fIdx++) {
        const fm = standaloneForceMains[fIdx];
        const uNode = nodeMap.get(fm.startNodeId);
        const dNode = nodeMap.get(fm.endNodeId);
        if (!uNode || !dNode) continue;
        const L = Math.max(10.0, fm.lengthM || 100.0);
        const D = Math.max(0.05, (fm.diameterMm || 150) / 1000.0);
        const C = fm.cFactor || 120.0;
        const kPipe = 10.67 * Math.pow(1.0 / C, 1.852) * Math.pow(D, -4.87) * L;
        const dH = H[uNode.index] - H[dNode.index];
        const qMag = Math.pow(Math.max(0.0, Math.abs(dH)) / Math.max(1e-6, kPipe), 1.0 / 1.852);
        const qFm = dH >= 0 ? qMag : -qMag;
        fmFlows[fIdx] = qFm;
        const cond = (1.0 / 1.852) * (Math.abs(qFm) / Math.max(0.05, Math.abs(dH)));
        R[uNode.index] -= qFm;
        R[dNode.index] += qFm;
        triplets.push({ row: uNode.index, col: uNode.index, val: -cond });
        triplets.push({ row: uNode.index, col: dNode.index, val: cond });
        triplets.push({ row: dNode.index, col: uNode.index, val: cond });
        triplets.push({ row: dNode.index, col: dNode.index, val: -cond });
      }

      // 3. Exact Storage Rate, Nodal Inflows, Surface Flooding & Outfall Fixed BCs
      const Vcurr = computeNodeVolumes(H);

      for (let i = 0; i < N; i++) {
        const entry = indexToEntry[i];

        if (entry.type === 'outfall') {
          const o = entry.element;
          const targetH = o.receivingWaterElevation ?? (o.invertElevation + 0.25);
          R[i] = targetH - H[i];
          triplets.push({ row: i, col: i, val: -1.0 }); // Exact Jacobian for d(targetH - H)/dH = -1.0
          continue;
        }

        const storageRate = (Vcurr[i] - Vprev[i]) / dtSec;

        if (entry.type === 'wet-well') {
          const w = entry.element;
          const Dww = Math.max(1.0, w.diameterM || 3.5);
          const Aww = (Math.PI * Dww * Dww) / 4.0;
          let dFlood_dH = 0.0;
          let qFlood = 0.0;
          if (H[i] > w.rimElevation) {
            const floodHead = H[i] - w.rimElevation;
            const perim = Math.PI * Dww;
            qFlood = 1.67 * perim * Math.pow(floodHead, 1.5);
            dFlood_dH = 1.5 * 1.67 * perim * Math.sqrt(floodHead);
          }
          latestFloodQ[i] = qFlood;
          R[i] -= storageRate + qFlood;
          triplets.push({ row: i, col: i, val: -(Aww / dtSec) - dFlood_dH });
          continue;
        }

        const m = entry.element;
        const Dmh = (m.diameterMm || 1200) / 1000.0;
        const Amh = (Math.PI * Dmh * Dmh) / 4.0;
        const qInflow = getManholeInflowM3s(m, t, network);

        let dFlood_dH = 0.0;
        let qFlood = 0.0;
        if (H[i] > m.rimElevation) {
          const floodHead = H[i] - m.rimElevation;
          const Cw = 1.67;
          const perim = Math.PI * Dmh;
          qFlood = Cw * perim * Math.pow(floodHead, 1.5);
          dFlood_dH = 1.5 * Cw * perim * Math.sqrt(floodHead);
        }
        latestFloodQ[i] = qFlood;

        R[i] += qInflow - storageRate - qFlood;
        triplets.push({
          row: i,
          col: i,
          val: -(Amh / dtSec) - dFlood_dH,
        });
      }

      // Convergence check
      let resMax = 0.0;
      for (let i = 0; i < N; i++) {
        const av = Math.abs(R[i]);
        if (!Number.isFinite(av)) {
          resMax = Infinity;
          break;
        }
        if (av > resMax) resMax = av;
      }
      lastResMax = resMax;

      if (resMax < tol) {
        stepConverged = true;
        break;
      }
      if (!Number.isFinite(resMax)) break;

      const csr = buildCsrFromTriplets(N, triplets);
      const rhs = new Float64Array(N);
      for (let i = 0; i < N; i++) rhs[i] = -R[i];

      const dH = csr.solveBiCGSTAB(rhs, 120, 1e-7);

      // Damped step guard (prevents overshoot across Preissmann transition)
      let maxDh = 0.0;
      for (let i = 0; i < N; i++) {
        if (!Number.isFinite(dH[i])) {
          dH[i] = 0.0;
        }
        maxDh = Math.max(maxDh, Math.abs(dH[i]));
      }
      const damp = maxDh > 1.0 ? 1.0 / maxDh : 0.85;
      for (let i = 0; i < N; i++) {
        const entry = indexToEntry[i];
        H[i] += damp * dH[i];
        if (entry.type === 'manhole') {
          if (H[i] < entry.element.invertElevation) H[i] = entry.element.invertElevation;
        } else if (entry.type === 'wet-well') {
          if (H[i] < entry.element.floorElevation) H[i] = entry.element.floorElevation;
        }
      }
    }

    if (!stepConverged || !Number.isFinite(lastResMax)) {
      allStepsConverged = false;
    }

    // 4. Accumulate Flood Volumes & Mass Balances ONCE per converged timestep
    for (let i = 0; i < N; i++) {
      if (latestFloodQ[i] > 1e-6) {
        totalSimulatedFloodM3 += latestFloodQ[i] * dtSec;
        if (indexToEntry[i].type === 'manhole') {
          manholeFlooded[i] = true;
          manholeFloodedVol[i] += latestFloodQ[i] * dtSec;
        }
      }
    }

    let stepInflowM3s = 0.0;
    for (let i = 0; i < manholes.length; i++) {
      stepInflowM3s += getManholeInflowM3s(manholes[i], t, network);
    }
    totalSimulatedInflowM3 += stepInflowM3s * dtSec;

    let stepOutflowM3s = 0.0;
    const outfallNodeIds = new Set(outfalls.map((o) => o.id));
    for (let k = 0; k < numConduits; k++) {
      if (outfallNodeIds.has(conduits[k].endNodeId)) {
        stepOutflowM3s += Q[k];
      }
      if (outfallNodeIds.has(conduits[k].startNodeId)) {
        stepOutflowM3s -= Q[k];
      }
    }
    for (let pIdx = 0; pIdx < pumpLinks.length; pIdx++) {
      if (outfallNodeIds.has(pumpLinks[pIdx].pump.endNodeId)) {
        stepOutflowM3s += pumpFlows[pIdx];
      }
    }
    for (let fIdx = 0; fIdx < standaloneForceMains.length; fIdx++) {
      if (outfallNodeIds.has(standaloneForceMains[fIdx].endNodeId)) {
        stepOutflowM3s += fmFlows[fIdx];
      }
    }
    totalSimulatedOutflowM3 += stepOutflowM3s * dtSec;

    // 5. Two-Phase Dropshaft Entrainment & Geyser Risk Assessment
    for (let i = 0; i < manholes.length; i++) {
      const m = manholes[i];
      const air = airPocketMap.get(m.id);
      if (!air) continue;

      const waterDepth = Math.max(0.0, H[i] - m.invertElevation);
      let totalIncomingFlowM3s = 0.0;
      let maxDropH = 0.0;
      let maxInPipeDia = 0.25;
      for (let k = 0; k < numConduits; k++) {
        const inc = conduits[k];
        if (inc.endNodeId === m.id) {
          totalIncomingFlowM3s += Math.max(0.0, Q[k]);
          const drop = Math.max(0.0, inc.downstreamInvertM - m.invertElevation);
          if (drop > maxDropH) maxDropH = drop;
          maxInPipeDia = Math.max(maxInPipeDia, (inc.diameterMm || 250) / 1000.0);
        }
      }

      const isDropStructure = Boolean(m.hasDropConnection || maxDropH > 0.6);
      const Dm = (m.diameterMm || 1200) / 1000.0;
      const chamberArea = (Math.PI * Dm * Dm) / 4.0;
      const waterVol = Math.max(0.0, waterDepth * chamberArea);
      const totalChamberVol = chamberArea * Math.max(1.0, m.depth || (m.rimElevation - m.invertElevation));
      const currentAirVol = Math.max(0.05, totalChamberVol - waterVol);

      if (!isDropStructure) {
        air.pressurePa = P_ATM_PA;
        air.geyserRisk = 'None';
        continue;
      }

      let qAirEntM3s = 0.0;
      if (totalIncomingFlowM3s > 0.002) {
        qAirEntM3s = 0.05 * totalIncomingFlowM3s * Math.sqrt(Math.max(0.6, maxDropH) / Dm);
      }

      // Crown submergence chokes free venting down to cover vent holes (2 x 25mm)
      const crownSubmerged = waterDepth >= maxInPipeDia * 0.75;
      const Avent = crownSubmerged ? 0.001 : 0.15;
      const deltaP = Math.max(0.0, air.pressurePa - P_ATM_PA);
      const qAirVentM3s = 0.62 * Avent * Math.sqrt((2.0 * deltaP) / RHO_AIR);

      air.airMassKg = Math.max(
        (air.initialAirMassKg * currentAirVol) / air.initialVolumeM3,
        air.airMassKg + (qAirEntM3s - qAirVentM3s) * RHO_AIR * dtSec
      );
      air.volumeM3 = currentAirVol;

      const massRatio = air.airMassKg / air.initialAirMassKg;
      const volRatio = air.initialVolumeM3 / air.volumeM3;
      air.pressurePa = P_ATM_PA * Math.max(1.0, massRatio * Math.pow(volRatio, GAMMA_AIR));
      if (air.pressurePa > air.peakPressurePa) air.peakPressurePa = air.pressurePa;

      const qAirEntLs = qAirEntM3s * 1000.0;
      if (qAirEntLs > air.maxAirEntrainmentLs) air.maxAirEntrainmentLs = qAirEntLs;

      const pressureRatio = air.pressurePa / P_ATM_PA;
      const isSurchargedNearRim = H[i] >= m.rimElevation - 0.5;
      if (pressureRatio >= 1.45 || (pressureRatio >= 1.25 && isSurchargedNearRim)) {
        air.geyserRisk = 'Critical';
      } else if (pressureRatio >= 1.20) {
        if (air.geyserRisk !== 'Critical') air.geyserRisk = 'Severe';
      } else if (pressureRatio >= 1.03) {
        if (air.geyserRisk === 'None') air.geyserRisk = 'Moderate';
      }
    }

    // 6. Update Peak/Min Envelopes
    let stepSurchargedCount = 0;
    let stepMaxCapRatio = 0.0;
    for (let k = 0; k < numConduits; k++) {
      const qAbs = Math.abs(Q[k]);
      if (qAbs > conduitPeakFlow[k]) conduitPeakFlow[k] = qAbs;
      if (Q[k] < conduitMinFlow[k]) conduitMinFlow[k] = Q[k];
      if (Q[k] < -1e-4) conduitReversed[k] = true;

      const c = conduits[k];
      const ep = conduitEndpoints[k];
      if (ep.uNode && ep.dNode) {
        const yu = Math.max(0.0, H[ep.uNode.index] - c.upstreamInvertM);
        const yd = Math.max(0.0, H[ep.dNode.index] - c.downstreamInvertM);
        const yMax = Math.max(yu, yd);
        const D = (c.diameterMm || 300) / 1000.0;
        const capRatio = yMax / D;
        if (yMax > conduitMaxDepth[k]) conduitMaxDepth[k] = yMax;
        if (capRatio > conduitMaxCapRatio[k]) conduitMaxCapRatio[k] = capRatio;
        if (capRatio > stepMaxCapRatio) stepMaxCapRatio = capRatio;
        if (capRatio >= 1.0) {
          conduitSurcharged[k] = true;
          stepSurchargedCount++;
        }
      }
    }

    for (let i = 0; i < manholes.length; i++) {
      if (H[i] > manholePeakHgl[i]) manholePeakHgl[i] = H[i];
      const d = H[i] - manholes[i].invertElevation;
      if (d > manholeMaxDepth[i]) manholeMaxDepth[i] = d;
    }

    if (step % Math.max(1, Math.round(15.0 / dtSec)) === 0) {
      const manholeHglMap: Record<string, number> = {};
      const conduitFlowMap: Record<string, number> = {};

      for (let i = 0; i < manholes.length; i++) {
        manholeHglMap[manholes[i].id] = Math.round(H[i] * 100) / 100;
      }
      for (let wIdx = 0; wIdx < wetWells.length; wIdx++) {
        manholeHglMap[wetWells[wIdx].id] = Math.round(H[manholes.length + wIdx] * 100) / 100;
      }
      for (let k = 0; k < numConduits; k++) {
        conduitFlowMap[conduits[k].id] = Math.round(Q[k] * 10000) / 10.0;
      }

      let floodedCount = 0;
      for (let i = 0; i < manholes.length; i++) {
        if (H[i] >= manholes[i].rimElevation) floodedCount++;
      }

      timeSeries.push({
        timeSec: t,
        totalInflowLs: Math.round(stepInflowM3s * 10000) / 10.0,
        totalOutflowLs: Math.round(stepOutflowM3s * 10000) / 10.0,
        floodedManholesCount: floodedCount,
        surchargedPipesCount: stepSurchargedCount,
        maxCapacityRatio: Math.round(stepMaxCapRatio * 100) / 100,
        manholeHglMap,
        conduitFlowMap,
      });
    }
  }

  // Exact Mass Continuity Error (without artificial *0.01 or Math.min clamps!)
  const Vfinal = computeNodeVolumes(H);
  let finalStorageM3 = 0.0;
  for (let i = 0; i < N; i++) finalStorageM3 += Vfinal[i];

  const deltaStorageM3 = finalStorageM3 - initialStorageM3;
  const netBalance = Math.abs(
    totalSimulatedInflowM3 - (totalSimulatedOutflowM3 + totalSimulatedFloodM3 + deltaStorageM3)
  );
  const denomMass = Math.max(1e-6, totalSimulatedInflowM3 + initialStorageM3);
  const continuityErrorPercent = totalSimulatedInflowM3 > 0.01 ? (netBalance / denomMass) * 100.0 : 0.0;

  // Build result records
  const conduitResults = new Map<string, ConduitDynamicResult>();
  const surchargedConduitIds: string[] = [];

  for (let k = 0; k < numConduits; k++) {
    const c = conduits[k];
    const ep = conduitEndpoints[k];
    const D = (c.diameterMm || 300) / 1000.0;
    const peakFlowLs = conduitPeakFlow[k] * 1000.0;
    const yPeak = Math.max(0.01, conduitMaxDepth[k]);
    const flowArea = yPeak >= D ? (Math.PI * D * D) / 4.0 : getPreissmannSection(yPeak, D, celerityA).areaM2;
    const peakVel = flowArea > 0 ? conduitPeakFlow[k] / flowArea : 0.0;
    const isSurch = conduitMaxCapRatio[k] >= 1.0 || conduitSurcharged[k];
    const minQ = Number.isFinite(conduitMinFlow[k]) ? conduitMinFlow[k] : 0.0;

    if (isSurch) surchargedConduitIds.push(c.id);

    conduitResults.set(c.id, {
      conduitId: c.id,
      maxDepthM: Math.round(conduitMaxDepth[k] * 1000) / 1000,
      maxCapacityRatio: Math.round(conduitMaxCapRatio[k] * 100) / 100,
      peakFlowLs: Math.round(peakFlowLs * 10) / 10,
      minFlowLs: Math.round(minQ * 10000) / 10.0,
      peakVelocityMs: Math.round(peakVel * 100) / 100,
      isSurcharged: isSurch,
      hadFlowReversal: conduitReversed[k],
      finalHglUpstreamM: ep.uNode ? Math.round(H[ep.uNode.index] * 100) / 100 : 0,
      finalHglDownstreamM: ep.dNode ? Math.round(H[ep.dNode.index] * 100) / 100 : 0,
    });
  }

  const manholeResults = new Map<string, ManholeDynamicResult>();
  const criticalGeyserManholes: string[] = [];

  for (let i = 0; i < manholes.length; i++) {
    const m = manholes[i];
    const air = airPocketMap.get(m.id)!;
    const isSurch = manholePeakHgl[i] >= m.rimElevation - 0.2;

    if (air.geyserRisk === 'Critical' || air.geyserRisk === 'Severe') {
      criticalGeyserManholes.push(m.id);
    }

    manholeResults.set(m.id, {
      manholeId: m.id,
      peakHglM: Math.round(manholePeakHgl[i] * 100) / 100,
      maxDepthM: Math.round(manholeMaxDepth[i] * 100) / 100,
      isSurcharged: isSurch,
      isFlooded: manholeFlooded[i],
      floodedVolumeM3: Math.round(manholeFloodedVol[i] * 100) / 100,
      peakAirPressureKPa: Math.round((air.peakPressurePa / 1000.0) * 10) / 10,
      geyserRisk: air.geyserRisk,
      maxDropshaftAirEntrainmentLs: Math.round(air.maxAirEntrainmentLs * 10) / 10,
    });
  }

  return {
    converged: allStepsConverged,
    iterationsCount: totalNewtonIters,
    continuityErrorPercent: Math.round(continuityErrorPercent * 1000) / 1000,
    durationSec,
    dtSec,
    conduitResults,
    manholeResults,
    timeSeries,
    criticalGeyserManholes,
    surchargedConduitIds,
  };
}
