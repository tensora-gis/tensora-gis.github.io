/**
 * WebGPU WGSL Compute Shaders for 2D Coupled Sediment Transport & Exner Morphodynamics
 */

export const SEDIMENT_WGSL_SHADERS = /* wgsl */ `
struct SedimentParams {
  d50M: f32,
  specificGravity: f32,
  bedPorosity: f32,
  waterDensity: f32,
  bedChangeCapPct: f32,
  dtSec: f32,
  morphDtSec: f32,
  numCells: u32,
  formula: u32, // 0 = Engelund-Hansen, 1 = MPM, 2 = van Rijn, 3 = Toffaleti
};

@group(0) @binding(0) var<uniform> params: SedimentParams;

struct SedCellHydro {
  depth: f32,
  u: f32,
  v: f32,
  manningN: f32,
};

struct SedCellState {
  shields: f32,
  transportRate: f32,
  concentration: f32,
  bedChange: f32,
  bedElevation: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
};

// Packed into 2 storage bindings (well within WebGPU spec maxStorageBuffersPerShaderStage = 8)
@group(0) @binding(1) var<storage, read> hydroInputs: array<SedCellHydro>;
@group(0) @binding(2) var<storage, read_write> sedStates: array<SedCellState>;

const G: f32 = 9.81;
const RHO_SEDIMENT_WATER_NU: f32 = 1.0e-6;

fn computeShields(h: f32, velMag: f32, n: f32) -> f32 {
  if (h <= 0.005 || velMag <= 0.001) {
    return 0.0;
  }
  let hCbrt = pow(max(h, 0.001), 0.3333333);
  let tauB = (params.waterDensity * G * n * n * velMag * velMag) / max(hCbrt, 0.01);
  let subWeight = (params.specificGravity - 1.0) * params.waterDensity * G * params.d50M;
  return tauB / max(subWeight, 1.0e-7);
}

@compute @workgroup_size(64)
fn computeSedimentCapacity(@builtin(global_invocation_id) global_id: vec3<u32>) {
  let idx = global_id.x;
  if (idx >= params.numCells) {
    return;
  }

  let hin = hydroInputs[idx];
  let h = hin.depth;
  let ux = hin.u;
  let vy = hin.v;
  let n = hin.manningN;
  let velMag = sqrt(ux * ux + vy * vy);

  let theta = computeShields(h, velMag, n);
  sedStates[idx].shields = theta;

  if (h <= 0.01 || velMag <= 0.01 || theta <= 0.047) {
    sedStates[idx].transportRate = 0.0;
    return;
  }

  let R = max(0.01, params.specificGravity - 1.0);
  let sqrtGravD = sqrt(R * G * params.d50M * params.d50M * params.d50M);

  var qs: f32 = 0.0;

  if (params.formula == 0u) {
    // Engelund-Hansen total load
    let tauB = theta * R * params.waterDensity * G * params.d50M;
    let cf = max(0.001, (2.0 * tauB) / (params.waterDensity * velMag * velMag + 1.0e-5));
    qs = (0.05 / cf) * pow(theta, 2.5) * sqrtGravD;
  } else if (params.formula == 1u) {
    // Meyer-Peter & Muller bedload
    let excess = theta - 0.047;
    if (excess > 0.0) {
      qs = 8.0 * pow(excess, 1.5) * sqrtGravD;
    }
  } else if (params.formula == 2u) {
    // van Rijn bedload + depth-integrated suspended load
    let dStar = params.d50M * pow((R * G) / (RHO_SEDIMENT_WATER_NU * RHO_SEDIMENT_WATER_NU), 0.3333333);
    let thetaCrit = max(0.03, 0.047 * pow(max(dStar, 1.0), -0.1));
    if (theta > thetaCrit) {
      let T = (theta - thetaCrit) / thetaCrit;
      let qb = 0.053 * sqrtGravD * pow(T, 2.1) / pow(max(dStar, 1.0), 0.3);
      let dOverH = clamp(params.d50M / max(h, 0.01), 1.0e-5, 1.0);
      let qsusp = 0.012 * velMag * h * pow(T, 2.4) * pow(dOverH, 1.2) / pow(max(dStar, 1.0), 0.6);
      qs = qb + qsusp;
    }
  } else {
    // Toffaleti sand-bed approximation
    let excess = max(0.0, theta - 0.047);
    qs = 4.5 * pow(excess, 1.65) * sqrtGravD * (1.0 + 0.1 * velMag);
  }

  sedStates[idx].transportRate = qs;
}
`;
