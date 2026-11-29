/**
 * FHWA HDS-5 Culvert Hydraulics & Rating Curve Solver
 *
 * Implements the Federal Highway Administration (FHWA) Hydraulic Design of
 * Highway Culverts (HDS-5) formulation for:
 * 1. Unsubmerged & Submerged Inlet Control rating equations (Form 1 & Form 2)
 * 2. Full-barrel / Part-full Outlet Control energy balance [Eq. 1.7]
 * 3. Entrance loss Ke, friction loss (Manning), and velocity head
 * 4. Governing headwater calculation: HW = max(HWinlet, HWoutlet)
 * 5. Bidirectional rating curve lookup: Q(HW) and HW(Q)
 */

export type CulvertShape = 'circular' | 'box';

export type CulvertMaterial =
  | 'concrete-pipe'
  | 'corrugated-metal-pipe'
  | 'concrete-box'
  | 'smooth-hdpe';

export interface CulvertBarrelsDefinition {
  shape: CulvertShape;
  material: CulvertMaterial;
  diameterM?: number;       // For circular barrels (internal diameter D [m])
  spanM?: number;           // For box culverts (internal width B [m])
  riseM?: number;           // For box culverts (internal height D [m])
  numberOfBarrels: number;  // Number of parallel barrels
  lengthM: number;          // Total barrel length through formation L [m]
  slopeMPerM: number;       // Longitudinal culvert invert slope S0 [m/m]
  invertInletElevM: number; // Upstream inlet invert elevation [m]
  invertOutletElevM: number;// Downstream outlet invert elevation [m]
  manningN?: number;        // Barrel roughness n
  entranceLossKe?: number;  // Entrance loss coefficient Ke
}

export interface Hds5Coefficients {
  K: number;
  M: number;
  c: number;
  Y: number;
}

/**
 * Standard FHWA HDS-5 Inlet Control Design Coefficients (Table A.1)
 */
export const HDS5_INLET_COEFFICIENTS: Record<CulvertMaterial, Hds5Coefficients> = {
  'concrete-pipe': {
    K: 0.0098,
    M: 2.0,
    c: 0.0398,
    Y: 0.67,
  },
  'corrugated-metal-pipe': {
    K: 0.0078,
    M: 2.0,
    c: 0.034,
    Y: 0.74,
  },
  'concrete-box': {
    K: 0.026,
    M: 1.0,
    c: 0.0385,
    Y: 0.81,
  },
  'smooth-hdpe': {
    K: 0.0098,
    M: 2.0,
    c: 0.0398,
    Y: 0.67,
  },
};

const G = 9.80665; // m/s^2
/**
 * SI unit conversion factor Ku = (1 ft / 0.3048 m)^0.5 = 1.811304
 * Required by FHWA HDS-5 (Appendix A / Eq. A.1) when using US-customary
 * inlet coefficients (K, M, c, Y) with SI Q [m^3/s], A [m^2], and D [m].
 */
const KU_SI = 1.8113;

/**
 * Computes flow area, top width, and wetted perimeter for depth y in a circular or box barrel.
 */
function barrelSectionGeometry(
  shape: 'circular' | 'box',
  D: number,
  B: number,
  yRaw: number
): { area: number; topWidth: number; wettedPerimeter: number } {
  const y = Math.max(0.0, Math.min(D, yRaw));
  if (y <= 0.0) {
    return { area: 0.0, topWidth: shape === 'circular' ? 0.0 : B, wettedPerimeter: 0.0 };
  }
  if (shape === 'box') {
    return {
      area: B * y,
      topWidth: B,
      wettedPerimeter: B + 2.0 * y,
    };
  }
  if (y >= D) {
    return {
      area: (Math.PI * D * D) / 4.0,
      topWidth: 0.0,
      wettedPerimeter: Math.PI * D,
    };
  }
  const cosArg = Math.max(-1.0, Math.min(1.0, 1.0 - (2.0 * y) / D));
  const theta = 2.0 * Math.acos(cosArg); // Central angle [rad]
  const area = (D * D * (theta - Math.sin(theta))) / 8.0;
  const wettedPerimeter = 0.5 * D * theta;
  const topWidth = D * Math.sin(0.5 * theta);
  return { area, topWidth, wettedPerimeter };
}

/**
 * Solves open-channel critical depth yc [m] where Q^2 * T / (g * A^3) = 1.
 */
function solveCriticalDepth(
  shape: 'circular' | 'box',
  D: number,
  B: number,
  qPerBarrel: number
): { dc: number; ac: number } {
  if (qPerBarrel <= 0.0) {
    return { dc: 0.0, ac: 0.0 };
  }
  if (shape === 'box') {
    const qUnit = qPerBarrel / Math.max(1e-6, B);
    const dcRaw = Math.pow((qUnit * qUnit) / G, 1.0 / 3.0);
    const dc = Math.min(D, dcRaw);
    return { dc, ac: B * Math.max(1e-6, dc) };
  }
  // Circular pipe critical depth by bisection on A^3 / T = Q^2 / g
  const targetRatio = (qPerBarrel * qPerBarrel) / G;
  let lo = 1e-6 * D;
  let hi = 0.9999 * D;
  const geomHi = barrelSectionGeometry('circular', D, B, hi);
  if ((geomHi.area * geomHi.area * geomHi.area) / Math.max(1e-9, geomHi.topWidth) <= targetRatio) {
    return { dc: hi, ac: geomHi.area };
  }
  for (let iter = 0; iter < 36; iter++) {
    const mid = 0.5 * (lo + hi);
    const gMid = barrelSectionGeometry('circular', D, B, mid);
    const ratio = (gMid.area * gMid.area * gMid.area) / Math.max(1e-9, gMid.topWidth);
    if (ratio < targetRatio) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const dc = 0.5 * (lo + hi);
  const ac = barrelSectionGeometry('circular', D, B, dc).area;
  return { dc, ac: Math.max(1e-6, ac) };
}

/**
 * Solves part-full Manning normal depth yn [m] for qPerBarrel <= Q_cap.
 */
function solvePartFullNormalDepth(
  shape: 'circular' | 'box',
  D: number,
  B: number,
  qPerBarrel: number,
  manningN: number,
  slope: number
): number {
  if (qPerBarrel <= 0.0) return 0.0;
  const maxFrac = shape === 'circular' ? 0.93 : 0.999; // Peak circular capacity occurs near y/D = 0.938
  let lo = 0.0;
  let hi = maxFrac * D;
  const coeff = Math.sqrt(slope) / Math.max(1e-4, manningN);
  for (let iter = 0; iter < 32; iter++) {
    const mid = 0.5 * (lo + hi);
    const gm = barrelSectionGeometry(shape, D, B, mid);
    const rh = gm.wettedPerimeter > 1e-9 ? gm.area / gm.wettedPerimeter : 0.0;
    const qMid = coeff * gm.area * Math.pow(Math.max(0.0, rh), 2.0 / 3.0);
    if (qMid < qPerBarrel) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

/**
 * Default Manning n roughness values for culvert materials
 */
export function getDefaultManningN(material: CulvertMaterial): number {
  switch (material) {
    case 'concrete-pipe':
    case 'concrete-box':
      return 0.013;
    case 'corrugated-metal-pipe':
      return 0.024;
    case 'smooth-hdpe':
      return 0.010;
  }
}

/**
 * Default entrance loss coefficient Ke
 */
export function getDefaultEntranceLossKe(material: CulvertMaterial): number {
  switch (material) {
    case 'concrete-pipe':
      return 0.50; // Square edge with headwall
    case 'concrete-box':
      return 0.50; // Wingwall flare 30 to 75 deg
    case 'corrugated-metal-pipe':
      return 0.90; // Projecting barrel
    case 'smooth-hdpe':
      return 0.50;
  }
}

export interface CulvertRatingPoint {
  dischargeM3s: number;
  headwaterInletM: number;
  headwaterOutletM: number;
  governingHeadwaterM: number;
  governingRegime: 'inlet-control' | 'outlet-control';
  barrelVelocityMPerSec: number;
  outletVelocityMPerSec: number;
}

/**
 * Computes the culvert hydraulic performance for a specified total discharge Q [m^3/s]
 * and downstream tailwater depth h_tw [m].
 */
export function solveCulvertRating(
  culvert: CulvertBarrelsDefinition,
  totalDischargeM3s: number,
  tailwaterDepthM: number = 0.5
): CulvertRatingPoint {
  const numBarrels = Math.max(1, culvert.numberOfBarrels);
  const safeQ = Math.max(0.0, totalDischargeM3s);
  const qPerBarrel = safeQ / numBarrels;

  const D = culvert.shape === 'circular'
    ? (culvert.diameterM ?? 1.0)
    : (culvert.riseM ?? 1.0);
  const B = culvert.shape === 'circular'
    ? D
    : (culvert.spanM ?? 1.0);

  const fullArea = culvert.shape === 'circular'
    ? (Math.PI * D * D) / 4.0
    : B * D;

  const fullWettedPerimeter = culvert.shape === 'circular'
    ? Math.PI * D
    : 2.0 * (B + D);

  const fullHydraulicRadius = fullArea / fullWettedPerimeter;

  const manningN = culvert.manningN ?? getDefaultManningN(culvert.material);
  const Ke = culvert.entranceLossKe ?? getDefaultEntranceLossKe(culvert.material);
  const L = Math.max(1.0, culvert.lengthM);
  const S = Math.max(0.0001, culvert.slopeMPerM);
  const tw = Math.max(0.0, tailwaterDepthM);

  if (qPerBarrel <= 1e-8) {
    const tailwaterSurface = culvert.invertOutletElevM + tw;
    const baseHw = Math.max(culvert.invertInletElevM, tailwaterSurface);
    return {
      dischargeM3s: safeQ,
      headwaterInletM: culvert.invertInletElevM,
      headwaterOutletM: baseHw,
      governingHeadwaterM: baseHw,
      governingRegime: tailwaterSurface > culvert.invertInletElevM ? 'outlet-control' : 'inlet-control',
      barrelVelocityMPerSec: 0.0,
      outletVelocityMPerSec: 0.0,
    };
  }

  const coeffs = HDS5_INLET_COEFFICIENTS[culvert.material];

  // Parameter for inlet equations: Ku * Q / (A * D^0.5) where Ku = 1.8113 for SI -> Table A.1
  const adSqrt = fullArea * Math.sqrt(D);
  const dischargeIntensity = (KU_SI * qPerBarrel) / adSqrt;

  // 1. INLET CONTROL
  // Form 1 (Unsubmerged): HW_i / D = Hc/D + K * (Ku * Q / (A*D^0.5))^M - 0.5*S
  const { dc: criticalDepth, ac: criticalArea } = solveCriticalDepth(culvert.shape, D, B, qPerBarrel);
  const Hc = criticalDepth + (qPerBarrel * qPerBarrel) / (2.0 * G * criticalArea * criticalArea);

  const hwUnsubmerged = Math.max(
    0.0,
    D * ((Hc / D) + coeffs.K * Math.pow(dischargeIntensity, coeffs.M) - 0.5 * S)
  );

  // Form 2 (Submerged): HW_i / D = c * (Ku * Q / (A*D^0.5))^2 + Y - 0.5*S
  const hwSubmerged = Math.max(
    0.0,
    D * (coeffs.c * Math.pow(dischargeIntensity, 2.0) + coeffs.Y - 0.5 * S)
  );

  // Smooth blending across transition zone [3.5, 4.0]
  let hwInletAboveInvert: number;
  if (dischargeIntensity <= 3.5) {
    hwInletAboveInvert = hwUnsubmerged;
  } else if (dischargeIntensity >= 4.0) {
    hwInletAboveInvert = hwSubmerged;
  } else {
    const blend = (dischargeIntensity - 3.5) / 0.5;
    hwInletAboveInvert = (1.0 - blend) * hwUnsubmerged + blend * hwSubmerged;
  }

  const headwaterInletElevM = culvert.invertInletElevM + hwInletAboveInvert;

  // 2. OUTLET CONTROL (Eq. 1.7 + open-channel part-full blend at low Q / unsubmerged TW)
  const fullCapacityQ =
    (fullArea * Math.pow(fullHydraulicRadius, 2.0 / 3.0) * Math.sqrt(S)) / Math.max(1e-4, manningN);
  const barrelVelocityFull = qPerBarrel / fullArea;
  const frictionLossCoeff = (19.63 * manningN * manningN * L) / Math.pow(fullHydraulicRadius, 4.0 / 3.0);
  const totalLossCoeff = Ke + frictionLossCoeff + 1.0;
  const totalHeadLossFull = totalLossCoeff * (barrelVelocityFull * barrelVelocityFull) / (2.0 * G);

  const hoFull = Math.min(D, (criticalDepth + D) * 0.5);
  const headwaterOutletFullElevM = culvert.invertOutletElevM + Math.max(tw, hoFull) + totalHeadLossFull;

  let headwaterOutletElevM = headwaterOutletFullElevM;
  let actualBarrelVelocity = barrelVelocityFull;
  let actualOutletVelocity = barrelVelocityFull;

  if (qPerBarrel < fullCapacityQ && tw < D) {
    const yn = solvePartFullNormalDepth(culvert.shape, D, B, qPerBarrel, manningN, S);
    const yFlow = Math.min(D, Math.max(yn, criticalDepth));
    const partGeom = barrelSectionGeometry(culvert.shape, D, B, yFlow);
    const vPart = qPerBarrel / Math.max(1e-6, partGeom.area);
    const rhPart = partGeom.wettedPerimeter > 1e-6 ? partGeom.area / partGeom.wettedPerimeter : fullHydraulicRadius;
    const partFriction = (19.63 * manningN * manningN * L) / Math.pow(Math.max(1e-4, rhPart), 4.0 / 3.0);
    const partEnergyAboveInlet = yFlow + (1.0 + Ke) * ((vPart * vPart) / (2.0 * G));
    const tailwaterBackwaterElev =
      culvert.invertOutletElevM + tw + (partFriction + Ke + 1.0) * ((vPart * vPart) / (2.0 * G));
    const hwPartFullElevM = Math.max(
      culvert.invertInletElevM + partEnergyAboveInlet,
      tailwaterBackwaterElev
    );

    const qRatio = qPerBarrel / Math.max(1e-6, fullCapacityQ);
    const tFull = qRatio <= 0.80 ? 0.0 : qRatio >= 1.0 ? 1.0 : (qRatio - 0.80) / 0.20;
    headwaterOutletElevM = (1.0 - tFull) * Math.min(hwPartFullElevM, headwaterOutletFullElevM) + tFull * headwaterOutletFullElevM;

    const yOut = Math.min(D, Math.max(yFlow, tw));
    const outGeom = barrelSectionGeometry(culvert.shape, D, B, yOut);
    const vOutPart = qPerBarrel / Math.max(1e-6, outGeom.area);
    actualBarrelVelocity = (1.0 - tFull) * vPart + tFull * barrelVelocityFull;
    actualOutletVelocity = (1.0 - tFull) * vOutPart + tFull * barrelVelocityFull;
  }

  // 3. GOVERNING REGIME: Maximum required headwater
  const governingRegime = headwaterInletElevM >= headwaterOutletElevM
    ? ('inlet-control' as const)
    : ('outlet-control' as const);

  const governingHeadwaterM = Math.max(headwaterInletElevM, headwaterOutletElevM);

  return {
    dischargeM3s: safeQ,
    headwaterInletM: headwaterInletElevM,
    headwaterOutletM: headwaterOutletElevM,
    governingHeadwaterM,
    governingRegime,
    barrelVelocityMPerSec: actualBarrelVelocity,
    outletVelocityMPerSec: actualOutletVelocity,
  };
}

/**
 * Computes the culvert discharge Q [m^3/s] given an allowable headwater elevation HW [m]
 * using bisection search.
 */
export function solveCulvertDischargeForHeadwater(
  culvert: CulvertBarrelsDefinition,
  targetHeadwaterElevM: number,
  tailwaterDepthM: number = 0.5
): number {
  const zeroHw = solveCulvertRating(culvert, 0.0, tailwaterDepthM).governingHeadwaterM;
  if (targetHeadwaterElevM <= zeroHw) {
    return 0.0;
  }

  let qLow = 0.0;
  let qHigh = 100.0; // Initial high guess

  // Expand high bracket if needed
  while (solveCulvertRating(culvert, qHigh, tailwaterDepthM).governingHeadwaterM < targetHeadwaterElevM) {
    qHigh *= 2.0;
    if (qHigh > 5000.0) break;
  }

  // Bisection
  for (let iter = 0; iter < 48; iter++) {
    const qMid = 0.5 * (qLow + qHigh);
    const res = solveCulvertRating(culvert, qMid, tailwaterDepthM);
    const diff = res.governingHeadwaterM - targetHeadwaterElevM;

    if (Math.abs(diff) < 1e-4 || (qHigh - qLow) < 1e-5) {
      return qMid;
    }

    if (diff > 0) {
      qHigh = qMid;
    } else {
      qLow = qMid;
    }
  }

  return 0.5 * (qLow + qHigh);
}
