// 2nd-Order MUSCL-Hancock Space-Time Reconstruction with TVD Minmod Limiter
// Audusse Well-Balanced Surface Elevation (eta = h + zb) Reconstructor

struct MusclParams {
  numCells: u32,
  dtSec: f32,
  g: f32,
  thetaLimiter: f32, // 1.0 = Minmod, 2.0 = Superbee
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

struct MusclFaceStates {
  hL: vec4<f32>,
  uL: vec4<f32>,
  vL: vec4<f32>,
  wseL: vec4<f32>,
};

@group(0) @binding(0) var<uniform> params: MusclParams;
@group(0) @binding(1) var<storage, read> cellStatic: array<CellStatic>;
@group(0) @binding(2) var<storage, read> faceData: array<FaceData>;
@group(0) @binding(3) var<storage, read> stateIn: array<CellState>;
@group(0) @binding(4) var<storage, read_write> faceStatesOut: array<MusclFaceStates>;

const H_DRY: f32 = 0.001;

fn minmod(a: f32, b: f32) -> f32 {
  if (a * b <= 0.0) {
    return 0.0;
  }
  let s = sign(a);
  return s * min(abs(a), abs(b));
}

fn vanLeer(a: f32, b: f32) -> f32 {
  if (a * b <= 0.0) {
    return 0.0;
  }
  return (2.0 * a * b) / (a + b);
}

fn isWetFluid(idx: i32) -> bool {
  return idx >= 0 && cellStatic[idx].solidMask == 0u && stateIn[idx].depth > H_DRY;
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) global_id: vec3<u32>) {
  let idx = global_id.x;
  if (idx >= params.numCells) {
    return;
  }

  let stat = cellStatic[idx];
  let cur = stateIn[idx];
  let zC = stat.bedElevation;
  let etaC = cur.depth + zC;

  if (stat.solidMask == 1u || cur.depth <= H_DRY) {
    var fallback: MusclFaceStates;
    fallback.hL = vec4<f32>(select(cur.depth, 0.0, stat.solidMask == 1u));
    fallback.uL = vec4<f32>(select(cur.u, 0.0, stat.solidMask == 1u));
    fallback.vL = vec4<f32>(select(cur.v, 0.0, stat.solidMask == 1u));
    fallback.wseL = vec4<f32>(select(etaC, zC, stat.solidMask == 1u));
    faceStatesOut[idx] = fallback;
    return;
  }

  let faces = faceData[idx];
  let nbr0 = faces.neighbors.x; // -eta (bank)
  let nbr1 = faces.neighbors.y; // +xi (downstream)
  let nbr2 = faces.neighbors.z; // +eta (bank)
  let nbr3 = faces.neighbors.w; // -xi (upstream)

  // 1. Curvilinear metric derivatives [units/m] along xi (3 -> 1)
  var dEtaBack: f32 = 0.0; var dHBack: f32 = 0.0; var dUBack: f32 = 0.0; var dVBack: f32 = 0.0;
  var dEtaFwd: f32 = 0.0;  var dHFwd: f32 = 0.0;  var dUFwd: f32 = 0.0;  var dVFwd: f32 = 0.0;
  var xiVecX: f32 = 0.0;   var xiVecY: f32 = 0.0;

  if (isWetFluid(nbr3)) {
    let nStat = cellStatic[nbr3];
    let nSt = stateIn[nbr3];
    let dx = stat.centerX - nStat.centerX;
    let dy = stat.centerY - nStat.centerY;
    let ds = max(0.25, sqrt(dx * dx + dy * dy));
    let etaN = nSt.depth + nStat.bedElevation;
    dEtaBack = (etaC - etaN) / ds;
    dHBack = (cur.depth - nSt.depth) / ds;
    dUBack = (cur.u - nSt.u) / ds;
    dVBack = (cur.v - nSt.v) / ds;
    xiVecX = xiVecX + dx / ds;
    xiVecY = xiVecY + dy / ds;
  }
  if (isWetFluid(nbr1)) {
    let nStat = cellStatic[nbr1];
    let nSt = stateIn[nbr1];
    let dx = nStat.centerX - stat.centerX;
    let dy = nStat.centerY - stat.centerY;
    let ds = max(0.25, sqrt(dx * dx + dy * dy));
    let etaN = nSt.depth + nStat.bedElevation;
    dEtaFwd = (etaN - etaC) / ds;
    dHFwd = (nSt.depth - cur.depth) / ds;
    dUFwd = (nSt.u - cur.u) / ds;
    dVFwd = (nSt.v - cur.v) / ds;
    xiVecX = xiVecX + dx / ds;
    xiVecY = xiVecY + dy / ds;
  }

  let dEta_dXi = minmod(dEtaBack, dEtaFwd);
  let dH_dXi = minmod(dHBack, dHFwd);
  let dU_dXi = minmod(dUBack, dUFwd);
  let dV_dXi = minmod(dVBack, dVFwd);

  // 2. Curvilinear metric derivatives [units/m] along eta (0 -> 2)
  var dEtaLeft: f32 = 0.0;  var dHLeft: f32 = 0.0;  var dULeft: f32 = 0.0;  var dVLeft: f32 = 0.0;
  var dEtaRight: f32 = 0.0; var dHRight: f32 = 0.0; var dURight: f32 = 0.0; var dVRight: f32 = 0.0;
  var etaVecX: f32 = 0.0;   var etaVecY: f32 = 0.0;

  if (isWetFluid(nbr0)) {
    let nStat = cellStatic[nbr0];
    let nSt = stateIn[nbr0];
    let dx = stat.centerX - nStat.centerX;
    let dy = stat.centerY - nStat.centerY;
    let ds = max(0.25, sqrt(dx * dx + dy * dy));
    let etaN = nSt.depth + nStat.bedElevation;
    dEtaLeft = (etaC - etaN) / ds;
    dHLeft = (cur.depth - nSt.depth) / ds;
    dULeft = (cur.u - nSt.u) / ds;
    dVLeft = (cur.v - nSt.v) / ds;
    etaVecX = etaVecX + dx / ds;
    etaVecY = etaVecY + dy / ds;
  }
  if (isWetFluid(nbr2)) {
    let nStat = cellStatic[nbr2];
    let nSt = stateIn[nbr2];
    let dx = nStat.centerX - stat.centerX;
    let dy = nStat.centerY - stat.centerY;
    let ds = max(0.25, sqrt(dx * dx + dy * dy));
    let etaN = nSt.depth + nStat.bedElevation;
    dEtaRight = (etaN - etaC) / ds;
    dHRight = (nSt.depth - cur.depth) / ds;
    dURight = (nSt.u - cur.u) / ds;
    dVRight = (nSt.v - cur.v) / ds;
    etaVecX = etaVecX + dx / ds;
    etaVecY = etaVecY + dy / ds;
  }

  let dEta_dEta = minmod(dEtaLeft, dEtaRight);
  let dH_dEta = minmod(dHLeft, dHRight);
  let dU_dEta = minmod(dULeft, dURight);
  let dV_dEta = minmod(dVLeft, dVRight);

  // 3. Transform local (d/dXi, d/dEta) into global Cartesian (d/dx, d/dy)
  let xiLen = sqrt(xiVecX * xiVecX + xiVecY * xiVecY);
  let etaLen = sqrt(etaVecX * etaVecX + etaVecY * etaVecY);
  let eXiX = select(faces.faceNormalsX.y, xiVecX / max(xiLen, 1.0e-6), xiLen > 1.0e-6);
  let eXiY = select(faces.faceNormalsY.y, xiVecY / max(xiLen, 1.0e-6), xiLen > 1.0e-6);
  let eEtaX = select(faces.faceNormalsX.z, etaVecX / max(etaLen, 1.0e-6), etaLen > 1.0e-6);
  let eEtaY = select(faces.faceNormalsY.z, etaVecY / max(etaLen, 1.0e-6), etaLen > 1.0e-6);

  let det = eXiX * eEtaY - eXiY * eEtaX;
  var dEtaX: f32 = 0.0; var dEtaY: f32 = 0.0;
  var dHX: f32 = 0.0;   var dHY: f32 = 0.0;
  var dUX: f32 = 0.0;   var dUY: f32 = 0.0;
  var dVX: f32 = 0.0;   var dVY: f32 = 0.0;

  if (abs(det) > 1.0e-4) {
    let invDet = 1.0 / det;
    dEtaX = invDet * (eEtaY * dEta_dXi - eXiY * dEta_dEta);
    dEtaY = invDet * (-eEtaX * dEta_dXi + eXiX * dEta_dEta);
    dHX = invDet * (eEtaY * dH_dXi - eXiY * dH_dEta);
    dHY = invDet * (-eEtaX * dH_dXi + eXiX * dH_dEta);
    dUX = invDet * (eEtaY * dU_dXi - eXiY * dU_dEta);
    dUY = invDet * (-eEtaX * dU_dXi + eXiX * dU_dEta);
    dVX = invDet * (eEtaY * dV_dXi - eXiY * dV_dEta);
    dVY = invDet * (-eEtaX * dV_dXi + eXiX * dV_dEta);
  }

  // 4. Full 2D Hancock half-time predictor
  let halfDt = 0.5 * params.dtSec;
  let etaPred = etaC - halfDt * (cur.depth * (dUX + dVY) + cur.u * dHX + cur.v * dHY);
  let uPred   = cur.u - halfDt * (cur.u * dUX + cur.v * dUY + params.g * dEtaX);
  let vPred   = cur.v - halfDt * (cur.u * dVX + cur.v * dVY + params.g * dEtaY);

  // 5. Extrapolate to each face using true physical half-distances [m]
  var hArr: array<f32, 4>;
  var uArr: array<f32, 4>;
  var vArr: array<f32, 4>;
  var wArr: array<f32, 4>;

  for (var f: u32 = 0u; f < 4u; f = f + 1u) {
    let nbr = faces.neighbors[f];
    if (!isWetFluid(nbr)) {
      hArr[f] = cur.depth;
      uArr[f] = cur.u;
      vArr[f] = cur.v;
      wArr[f] = etaC;
    } else {
      let fLen = max(0.25, faces.faceLengths[f]);
      let nStat = cellStatic[nbr];
      let cDist = max(0.25, sqrt((nStat.centerX - stat.centerX) * (nStat.centerX - stat.centerX) + (nStat.centerY - stat.centerY) * (nStat.centerY - stat.centerY)));
      let halfDist = min(0.5 * (stat.cellArea / fLen), 0.5 * cDist);
      let dfx = halfDist * faces.faceNormalsX[f];
      let dfy = halfDist * faces.faceNormalsY[f];

      let etaFace = etaPred + dEtaX * dfx + dEtaY * dfy;
      let hFace = max(0.0, etaFace - zC);
      if (hFace <= H_DRY) {
        hArr[f] = 0.0;
        uArr[f] = 0.0;
        vArr[f] = 0.0;
        wArr[f] = zC;
      } else {
        hArr[f] = hFace;
        uArr[f] = uPred + dUX * dfx + dUY * dfy;
        vArr[f] = vPred + dVX * dfx + dVY * dfy;
        wArr[f] = etaFace;
      }
    }
  }

  var outFace: MusclFaceStates;
  outFace.hL = vec4<f32>(hArr[0], hArr[1], hArr[2], hArr[3]);
  outFace.uL = vec4<f32>(uArr[0], uArr[1], uArr[2], uArr[3]);
  outFace.vL = vec4<f32>(vArr[0], vArr[1], vArr[2], vArr[3]);
  outFace.wseL = vec4<f32>(wArr[0], wArr[1], wArr[2], wArr[3]);
  faceStatesOut[idx] = outFace;
}
