// Weakly Dispersive Non-Hydrostatic Dynamic Pressure Poisson & Velocity Projection
// Solves 2D Elliptic Poisson for depth-averaged dynamic pressure q in WGSL

struct PoissonParams {
  numCells: u32,
  dtSec: f32,
  rhoWater: f32,
  omegaJacobi: f32, // under-relaxation parameter (0.8 - 0.9)
};

struct CellState {
  depth: f32,
  u: f32,
  v: f32,
  wse: f32,
};

struct CellStatic {
  bedElevation: f32,
  manningN: f32,
  cellArea: f32,
  solidMask: u32,
  stationJ: u32,
  isBoundary: u32,
  centerX: f32,
  centerY: f32,
};

struct FaceData {
  neighbors: vec4<i32>,
  faceLengths: vec4<f32>,
  faceNormalsX: vec4<f32>,
  faceNormalsY: vec4<f32>,
};

struct DynamicPressureData {
  qDynamic: f32,        // dynamic pressure [Pa]
  rhsSource: f32,       // Poisson right hand side
  qResidual: f32,
  pad: f32,
};

// Ping-pong dynamic pressure buffers prevent race conditions in Jacobi iterations (5 storage bindings <= 8 limit)
@group(0) @binding(0) var<uniform> params: PoissonParams;
@group(0) @binding(1) var<storage, read> cellStatic: array<CellStatic>;
@group(0) @binding(2) var<storage, read> faceData: array<FaceData>;
@group(0) @binding(3) var<storage, read_write> hydroState: array<CellState>;
@group(0) @binding(4) var<storage, read> pressIn: array<DynamicPressureData>;
@group(0) @binding(5) var<storage, read_write> pressOut: array<DynamicPressureData>;

// Kernel 1: Assemble RHS Divergence of Intermediate Predictor Velocity u*
@compute @workgroup_size(64, 1, 1)
fn assembleRhs(@builtin(global_invocation_id) global_id: vec3<u32>) {
  let idx = global_id.x;
  if (idx >= params.numCells) {
    return;
  }

  let stat = cellStatic[idx];
  let cur = hydroState[idx];
  if (stat.solidMask == 1u || cur.depth <= 0.005) {
    pressOut[idx].rhsSource = 0.0;
    pressOut[idx].qDynamic = 0.0;
    pressOut[idx].qResidual = 0.0;
    return;
  }

  let faces = faceData[idx];
  var divHu: f32 = 0.0;
  let safeDt = max(1.0e-4, params.dtSec);

  for (var f: u32 = 0u; f < 4u; f = f + 1u) {
    let nbr = faces.neighbors[f];
    let len = faces.faceLengths[f];
    let nx = faces.faceNormalsX[f];
    let ny = faces.faceNormalsY[f];

    var uFace: f32 = cur.u;
    var vFace: f32 = cur.v;
    var hFace: f32 = cur.depth;

    if (nbr >= 0 && cellStatic[nbr].solidMask == 0u && hydroState[nbr].depth > 0.005) {
      let nbrState = hydroState[nbr];
      uFace = 0.5 * (cur.u + nbrState.u);
      vFace = 0.5 * (cur.v + nbrState.v);
      hFace = 0.5 * (cur.depth + nbrState.depth);
    } else if (nbr == -1 || nbr == -2 || (f == 3u && stat.isBoundary == 1u) || (f == 1u && stat.isBoundary == 2u)) {
      // Open inlet/outlet continuity
      uFace = cur.u;
      vFace = cur.v;
      hFace = cur.depth;
    } else {
      // Solid wall boundary: zero normal velocity
      let vn = cur.u * nx + cur.v * ny;
      uFace = cur.u - vn * nx;
      vFace = cur.v - vn * ny;
    }

    let qn = hFace * (uFace * nx + vFace * ny);
    divHu = divHu + qn * len;
  }

  // RHS = (rho / dt) * (div(h * u*) / Area) matching u^{n+1} = u* - (dt/rho)*grad(q)
  let rhs = (params.rhoWater / safeDt) * (divHu / max(stat.cellArea, 0.1));
  pressOut[idx].rhsSource = rhs;
  pressOut[idx].qDynamic = 0.0;
}

// Kernel 2: Race-Free Ping-Pong Jacobi Iteration Sweep for div(h grad q) - (4/h) q = RHS
@compute @workgroup_size(64, 1, 1)
fn jacobiSweep(@builtin(global_invocation_id) global_id: vec3<u32>) {
  let idx = global_id.x;
  if (idx >= params.numCells) {
    return;
  }

  let stat = cellStatic[idx];
  let cur = hydroState[idx];
  let prev = pressIn[idx];
  if (stat.solidMask == 1u || cur.depth <= 0.005) {
    pressOut[idx].qDynamic = 0.0;
    pressOut[idx].rhsSource = prev.rhsSource;
    pressOut[idx].qResidual = 0.0;
    return;
  }

  let faces = faceData[idx];
  let hC = cur.depth;
  let qC = prev.qDynamic;
  let rhs = prev.rhsSource;
  let area = max(stat.cellArea, 0.1);

  var diagCoeff: f32 = -4.0 / max(0.05, hC);
  var offDiagSum: f32 = 0.0;

  for (var f: u32 = 0u; f < 4u; f = f + 1u) {
    let nbr = faces.neighbors[f];
    let len = faces.faceLengths[f];

    if (nbr >= 0 && cellStatic[nbr].solidMask == 0u && hydroState[nbr].depth > 0.005) {
      let nbrStat = cellStatic[nbr];
      let hFace = 0.5 * (hC + hydroState[nbr].depth);
      let dx = nbrStat.centerX - stat.centerX;
      let dy = nbrStat.centerY - stat.centerY;
      let dist = max(0.25, sqrt(dx * dx + dy * dy));
      let lapCoeff = (hFace * len) / (dist * area);
      diagCoeff = diagCoeff - lapCoeff;
      offDiagSum = offDiagSum + lapCoeff * pressIn[nbr].qDynamic;
    } else if (nbr == -1 || nbr == -2 || (f == 3u && stat.isBoundary == 1u) || (f == 1u && stat.isBoundary == 2u)) {
      let dOpen = max(0.25, 0.5 * area / max(len, 0.1));
      let lapOpen = (hC * len) / (dOpen * area);
      diagCoeff = diagCoeff - lapOpen;
    }
  }

  let qTarget = (rhs - offDiagSum) / diagCoeff;
  let qUpdated = (1.0 - params.omegaJacobi) * qC + params.omegaJacobi * qTarget;
  pressOut[idx].qDynamic = qUpdated;
  pressOut[idx].rhsSource = rhs;
  pressOut[idx].qResidual = abs(qUpdated - qC);
}

// Kernel 3: Velocity Projection Corrector: u^{n+1} = u* - (dt / rho) * grad(q)
@compute @workgroup_size(64, 1, 1)
fn projectVelocity(@builtin(global_invocation_id) global_id: vec3<u32>) {
  let idx = global_id.x;
  if (idx >= params.numCells) {
    return;
  }

  let stat = cellStatic[idx];
  if (stat.solidMask == 1u || hydroState[idx].depth <= 0.005) {
    return;
  }

  let faces = faceData[idx];
  let qC = pressIn[idx].qDynamic;
  var gradQx: f32 = 0.0;
  var gradQy: f32 = 0.0;

  for (var f: u32 = 0u; f < 4u; f = f + 1u) {
    let nbr = faces.neighbors[f];
    let len = faces.faceLengths[f];
    let nx = faces.faceNormalsX[f];
    let ny = faces.faceNormalsY[f];

    var qFace = qC;
    if (nbr >= 0 && cellStatic[nbr].solidMask == 0u && hydroState[nbr].depth > 0.005) {
      qFace = 0.5 * (qC + pressIn[nbr].qDynamic);
    } else if (nbr == -1 || nbr == -2 || (f == 3u && stat.isBoundary == 1u) || (f == 1u && stat.isBoundary == 2u)) {
      qFace = 0.0;
    }

    gradQx = gradQx + (qFace * nx * len);
    gradQy = gradQy + (qFace * ny * len);
  }

  let area = max(stat.cellArea, 0.1);
  gradQx = gradQx / area;
  gradQy = gradQy / area;

  let corrCoeff = max(1.0e-4, params.dtSec) / params.rhoWater;
  hydroState[idx].u = hydroState[idx].u - corrCoeff * gradQx;
  hydroState[idx].v = hydroState[idx].v - corrCoeff * gradQy;
}
