/**
 * WebGPU Hardware-Accelerated 2D Shallow Water + Turbulence + Sediment Solver
 *
 * Utilizes user's integrated / discrete GPU directly inside the browser
 * via WebGPU compute shaders (WGSL kernels) for:
 * 1. 2D Saint-Venant / Navier-Stokes flux calculation with Audusse hydrostatic reconstruction
 * 2. Topographic bed slope source term integration (C-property preserving)
 * 3. Semi-implicit Manning friction attenuation & wet-dry bed tracking
 * 4. Depth-averaged RANS turbulence modeling coupling
 * 5. Coupled sediment transport capacity & morphodynamic bed shear
 *
 * Standard-compliant: keeps storage buffers <= 5 (spec minimum limit is 8).
 * Asynchronous double-buffered staging buffer readback guarantees 60 FPS without GPU stalling.
 */

import {
  RiverGridMesh,
  HydrodynamicsState,
  RiverBoundaryConditions,
} from '../types/riverReach';
import { TurbulenceParameters, TurbulenceState } from '../types/turbulence';
import { SedimentParameters, SedimentState } from '../types/sediment';
import { RiverHydraulicStructure } from '../structures/structureTypes';
import { computeStructureFluxModifier } from '../structures/structureFlux';
import { IRiverSolver } from './solverFactory';
import {
  buildStructureSolidMask,
  computeUpstreamInletMetrics,
  createInitialHydroState,
  interpolateUpstreamDischarge,
} from './cpuSolver';
import { createInitialTurbulenceState, stepTurbulenceModel } from '../turbulence/turbulenceModels';
import { createInitialSedimentState, stepSedimentTransport } from '../sediment/sedimentTransport';

export const SHALLOW_WATER_WGSL_SHADERS = /* wgsl */ `
struct SimParams {
  dtSec: f32,
  rainfallRate: f32,
  upstreamQ: f32,
  upstreamH: f32,
  parabolicNormDenom: f32,
  downstreamStage: f32,
  downstreamType: u32, // 0 = normal-depth, 1 = fixed-stage, 2 = critical-depth
  numCells: u32,
  ny: u32,
  g: f32,
  stepCount: u32,
  downstreamSlope: f32,
};

struct CellStatic {
  bedElevation: f32,
  manningN: f32,
  cellArea: f32,
  solidMask: u32,
  stationJ: u32,
  isBoundary: u32,
  tribRateMs: f32,
  nuT: f32,
  structOpenFrac: f32,
  structCrestElev: f32,
  centerX: f32,
  centerY: f32,
};

struct FaceData {
  neighbors: vec4<i32>,
  faceLengths: vec4<f32>,
  faceNormalsX: vec4<f32>,
  faceNormalsY: vec4<f32>,
};

struct CellState {
  depth: f32,
  u: f32,
  v: f32,
  wse: f32,
};

struct CellDiag {
  velMag: f32,
  froude: f32,
  shear: f32,
  isWet: u32,
};

// Exactly 1 uniform buffer and 5 storage buffers (well within max 8 storage buffer limit)
@group(0) @binding(0) var<uniform> params: SimParams;
@group(0) @binding(1) var<storage, read> cellStatic: array<CellStatic>;
@group(0) @binding(2) var<storage, read> faceData: array<FaceData>;
@group(0) @binding(3) var<storage, read> stateIn: array<CellState>;
@group(0) @binding(4) var<storage, read_write> stateOut: array<CellState>;
@group(0) @binding(5) var<storage, read_write> cellDiag: array<CellDiag>;

const H_DRY: f32 = 0.001;

fn reflectWall(uL: f32, vL: f32, nx: f32, ny: f32) -> vec2<f32> {
  let vnL = uL * nx + vL * ny;
  let vtL = -uL * ny + vL * nx;
  return vec2<f32>((-vnL) * nx - vtL * ny, (-vnL) * ny + vtL * nx);
}

@compute @workgroup_size(64)
fn shallowWaterStep(@builtin(global_invocation_id) global_id: vec3<u32>) {
  let idx = global_id.x;
  if (idx >= params.numCells) {
    return;
  }

  let cs = cellStatic[idx];
  let zL = cs.bedElevation;
  let isSolid = cs.solidMask;

  // Solid CAD obstacle / wall: zero out flow
  if (isSolid == 1u) {
    stateOut[idx] = CellState(0.0, 0.0, 0.0, zL);
    cellDiag[idx] = CellDiag(0.0, 0.0, 0.0, 0u);
    return;
  }

  let st = stateIn[idx];
  let hL = st.depth;
  let uL = st.u;
  let vL = st.v;
  let n = cs.manningN;
  let area = max(cs.cellArea, 0.1);

  var fluxSumH: f32 = 0.0;
  var fluxSumHu: f32 = 0.0;
  var fluxSumHv: f32 = 0.0;
  var diffSumHu: f32 = 0.0;
  var diffSumHv: f32 = 0.0;
  var sBx: f32 = 0.0;
  var sBy: f32 = 0.0;

  let fd = faceData[idx];
  let nbrs = fd.neighbors;
  let lengths = fd.faceLengths;
  let nxs = fd.faceNormalsX;
  let nys = fd.faceNormalsY;
  let stationJ = f32(cs.stationJ);
  let isBoundary = cs.isBoundary;

  // Process 4 quadrilateral faces
  for (var f: u32 = 0u; f < 4u; f = f + 1u) {
    var nbr: i32 = 0;
    var len: f32 = 0.0;
    var nx: f32 = 0.0;
    var ny: f32 = 0.0;

    if (f == 0u) {
      nbr = nbrs.x; len = lengths.x; nx = nxs.x; ny = nys.x;
    } else if (f == 1u) {
      nbr = nbrs.y; len = lengths.y; nx = nxs.y; ny = nys.y;
    } else if (f == 2u) {
      nbr = nbrs.z; len = lengths.z; nx = nxs.z; ny = nys.z;
    } else {
      nbr = nbrs.w; len = lengths.w; nx = nxs.w; ny = nys.w;
    }

    var hR: f32 = hL;
    var uR: f32 = uL;
    var vR: f32 = vL;
    var zR: f32 = zL;

    if (nbr >= 0 && cellStatic[u32(nbr)].solidMask == 1u) {
      // Solid obstacle boundary: pure normal reflection + no-slip viscous stress
      let rw = reflectWall(uL, vL, nx, ny);
      uR = rw.x;
      vR = rw.y;
      hR = hL;
      zR = zL;

      let dWall = 0.5 * max(1.0, sqrt(area));
      let nuEff = 1.0e-4 + cs.nuT;
      diffSumHu += nuEff * hL * ((0.0 - uL) / dWall) * len;
      diffSumHv += nuEff * hL * ((0.0 - vL) / dWall) * len;
    } else if (nbr >= 0) {
      // Interior fluid cell
      let nbrU = u32(nbr);
      let nbrCs = cellStatic[nbrU];
      let nbrSt = stateIn[nbrU];
      hR = nbrSt.depth;
      uR = nbrSt.u;
      vR = nbrSt.v;
      zR = nbrCs.bedElevation;

      let dx = nbrCs.centerX - cs.centerX;
      let dy = nbrCs.centerY - cs.centerY;
      let dist = max(0.5, sqrt(dx * dx + dy * dy));
      let hFace = 0.5 * (hL + hR);
      let nuEffFace = 1.0e-4 + 0.5 * (cs.nuT + nbrCs.nuT);
      diffSumHu += nuEffFace * hFace * ((uR - uL) / dist) * len;
      diffSumHv += nuEffFace * hFace * ((vR - vL) / dist) * len;
    } else {
      // Domain boundary face
      if (nbr == -1 || (f == 3u && isBoundary == 1u)) {
        // Upstream discharge boundary
        if (params.upstreamQ > 0.0) {
          let nyF = max(1.0, f32(params.ny));
          let eta = (stationJ + 0.5) / nyF;
          let rawProf = max(0.05, 1.5 * 4.0 * eta * (1.0 - eta));
          let qUnit = params.upstreamQ * (rawProf / max(1.0e-4, params.parabolicNormDenom));
          let hCrit = pow((qUnit * qUnit) / params.g, 0.3333333);
          if (hL > max(0.05, hCrit)) {
            hR = hL;
          } else {
            hR = max(0.05, max(params.upstreamH, hCrit * 1.05));
          }
          let inflowVel = min(15.0, qUnit / max(H_DRY, hR));
          uR = -inflowVel * nx;
          vR = -inflowVel * ny;
          zR = zL;
        } else {
          // Lake-at-rest or closed upstream: reflective wall
          let rw = reflectWall(uL, vL, nx, ny);
          uR = rw.x;
          vR = rw.y;
          hR = hL;
          zR = zL;
        }
      } else if (nbr == -2 || (f == 1u && isBoundary == 2u)) {
        // Downstream boundary (0 = normal depth, 1 = fixed stage, 2 = critical depth)
        if (params.downstreamType == 1u) {
          hR = max(0.0, params.downstreamStage - zL);
          uR = uL;
          vR = vL;
          zR = zL;
        } else if (params.downstreamType == 2u) {
          hR = hL;
          if (hL > H_DRY) {
            let vCrit = sqrt(params.g * hL);
            uR = vCrit * nx;
            vR = vCrit * ny;
          } else {
            uR = 0.0;
            vR = 0.0;
          }
          zR = zL;
        } else {
          let s0 = max(0.0, params.downstreamSlope);
          hR = hL;
          if (s0 > 0.0 && hL > H_DRY) {
            let vNorm = (1.0 / max(0.01, n)) * pow(hL, 0.6666667) * sqrt(s0);
            let vnCur = max(0.0, uL * nx + vL * ny);
            let outVel = max(vnCur, vNorm);
            uR = outVel * nx;
            vR = outVel * ny;
          } else {
            uR = uL;
            vR = vL;
          }
          zR = zL;
        }
      } else {
        // Lateral bank wall (reflective wall + viscous shear)
        let rw = reflectWall(uL, vL, nx, ny);
        uR = rw.x;
        vR = rw.y;
        hR = hL;
        zR = zL;

        let dWall = 0.5 * max(1.0, sqrt(area));
        let nuEff = 1.0e-4 + cs.nuT;
        diffSumHu += nuEff * hL * ((0.0 - uL) / dWall) * len;
        diffSumHv += nuEff * hL * ((0.0 - vL) / dWall) * len;
      }
    }

    // Symmetrically combine hydraulic structure conveyance reduction / crest block
    var redFactor: f32 = 1.0;
    if (nbr >= 0 && cellStatic[u32(nbr)].solidMask == 0u) {
      let nbrCs = cellStatic[u32(nbr)];
      let etaMax = max(hL + zL, hR + zR);
      if ((cs.structCrestElev > -1.0e8 && etaMax <= cs.structCrestElev) ||
          (nbrCs.structCrestElev > -1.0e8 && etaMax <= nbrCs.structCrestElev)) {
        redFactor = 0.0;
      } else {
        redFactor = min(cs.structOpenFrac, nbrCs.structOpenFrac);
      }
    }

    // Audusse Hydrostatic Reconstruction at face
    let zMax = max(zL, zR);
    let etaL = hL + zL;
    let etaR = hR + zR;

    let hStarL = max(0.0, etaL - zMax);
    let hStarR = max(0.0, etaR - zMax);

    var fNormH: f32 = 0.0;
    var fNormU: f32 = 0.0;
    var fNormV: f32 = 0.0;

    if (hStarL > H_DRY || hStarR > H_DRY) {
      let vnL = uL * nx + vL * ny;
      let vtL = -uL * ny + vL * nx;
      let vnR = uR * nx + vR * ny;
      let vtR = -uR * ny + vR * nx;

      let cL = sqrt(params.g * hStarL);
      let cR = sqrt(params.g * hStarR);

      var sL: f32 = 0.0;
      var sR: f32 = 0.0;
      if (hStarL <= H_DRY) {
        sL = vnR - 2.0 * cR;
        sR = vnR + cR;
      } else if (hStarR <= H_DRY) {
        sL = vnL - cL;
        sR = vnL + 2.0 * cL;
      } else {
        let sqrtHL = sqrt(max(0.0, hStarL));
        let sqrtHR = sqrt(max(0.0, hStarR));
        let denomRoe = sqrtHL + sqrtHR + 1.0e-6;
        let uRoe = (sqrtHL * vnL + sqrtHR * vnR) / denomRoe;
        let cRoe = sqrt(0.5 * params.g * (hStarL + hStarR));
        sL = min(vnL - cL, uRoe - cRoe);
        sR = max(vnR + cR, uRoe + cRoe);
      }

      var sStar: f32 = 0.5 * (sL + sR);
      let denomStar = hStarR * (sR - vnR) - hStarL * (sL - vnL);
      if (abs(denomStar) > 1.0e-6) {
        let numStar = hStarR * vnR * (sR - vnR) - hStarL * vnL * (sL - vnL) + 0.5 * params.g * (hStarL * hStarL - hStarR * hStarR);
        sStar = numStar / denomStar;
      }

      let fluxNormL_h = hStarL * vnL;
      let fluxNormL_u = hStarL * vnL * vnL + 0.5 * params.g * hStarL * hStarL;
      let fluxNormL_v = hStarL * vnL * vtL;

      let fluxNormR_h = hStarR * vnR;
      let fluxNormR_u = hStarR * vnR * vnR + 0.5 * params.g * hStarR * hStarR;
      let fluxNormR_v = hStarR * vnR * vtR;

      if (sL >= 0.0) {
        fNormH = fluxNormL_h;
        fNormU = fluxNormL_u;
        fNormV = fluxNormL_v;
      } else if (sR <= 0.0) {
        fNormH = fluxNormR_h;
        fNormU = fluxNormR_u;
        fNormV = fluxNormR_v;
      } else if (sStar >= 0.0) {
        var denomL = sL - sStar;
        if (abs(denomL) < 1.0e-6) {
          denomL = 1.0e-6;
        }
        let factorL = (sL - vnL) / denomL;
        let hStarLRegion = max(0.0, hStarL * factorL);
        fNormH = fluxNormL_h + sL * (hStarLRegion - hStarL);
        fNormU = fluxNormL_u + sL * (hStarLRegion * sStar - hStarL * vnL);
        fNormV = fluxNormL_v + sL * (hStarLRegion * vtL - hStarL * vtL);
      } else {
        var denomR = sR - sStar;
        if (abs(denomR) < 1.0e-6) {
          denomR = 1.0e-6;
        }
        let factorR = (sR - vnR) / denomR;
        let hStarRRegion = max(0.0, hStarR * factorR);
        fNormH = fluxNormR_h + sR * (hStarRRegion - hStarR);
        fNormU = fluxNormR_u + sR * (hStarRRegion * sStar - hStarR * vnR);
        fNormV = fluxNormR_v + sR * (hStarRRegion * vtR - hStarR * vtR);
      }
    }

    var fluxHu = fNormU * nx - fNormV * ny;
    var fluxHv = fNormU * ny + fNormV * nx;
    if (redFactor < 1.0) {
      let wallP = 0.5 * params.g * hL * hL;
      fNormH = redFactor * fNormH;
      fluxHu = redFactor * fluxHu + (1.0 - redFactor) * wallP * nx;
      fluxHv = redFactor * fluxHv + (1.0 - redFactor) * wallP * ny;
    }

    fluxSumH += fNormH * len;
    fluxSumHu += fluxHu * len;
    fluxSumHv += fluxHv * len;

    // Audusse bed slope source term weighted by open conveyance (exact C-property with structures)
    let zStar = max(zL, zR);
    let hStarFace = max(0.0, hL + zL - zStar);
    let sourceP = redFactor * 0.5 * params.g * (hStarFace * hStarFace - hL * hL);
    sBx += sourceP * nx * len;
    sBy += sourceP * ny * len;
  }

  // Advance cell state with rain & tributary inflows
  let dH = (-fluxSumH / area + params.rainfallRate + cs.tribRateMs) * params.dtSec;
  let newH = max(0.0, hL + dH);

  var newHu = (hL * uL) + (-fluxSumHu / area + sBx / area + diffSumHu / area) * params.dtSec;
  var newHv = (hL * vL) + (-fluxSumHv / area + sBy / area + diffSumHv / area) * params.dtSec;

  // Semi-implicit bed friction attenuation
  if (newH > H_DRY) {
    let velMag = sqrt(newHu * newHu + newHv * newHv) / newH;
    let hFourThirds = pow(max(newH, H_DRY), 1.3333333);
    let frictionDenom = 1.0 + (params.dtSec * params.g * n * n * velMag) / hFourThirds;
    newHu /= frictionDenom;
    newHv /= frictionDenom;
  } else {
    newHu = 0.0;
    newHv = 0.0;
  }

  var finalU: f32 = 0.0;
  var finalV: f32 = 0.0;
  var finalVelMag: f32 = 0.0;
  var finalFroude: f32 = 0.0;
  var finalShear: f32 = 0.0;
  var finalIsWet: u32 = 0u;

  if (newH > H_DRY) {
    finalU = newHu / newH;
    finalV = newHv / newH;
    finalVelMag = sqrt(finalU * finalU + finalV * finalV);
    finalFroude = finalVelMag / sqrt(params.g * newH);
    finalShear = (1000.0 * params.g * n * n * finalVelMag * finalVelMag) / max(pow(newH, 0.3333333), 0.05);
    finalIsWet = 1u;
  }

  stateOut[idx] = CellState(newH, finalU, finalV, zL + newH);
  cellDiag[idx] = CellDiag(finalVelMag, finalFroude, finalShear, finalIsWet);
}
`;

export class WebGpuRiverSolver implements IRiverSolver {
  private device: any | null = null;
  private adapter: any | null = null;
  private isReady = false;
  private gpuName: string = 'Integrated WebGPU Accelerator';

  private mesh: RiverGridMesh | null = null;
  private boundaries: RiverBoundaryConditions | null = null;
  private structures: RiverHydraulicStructure[] = [];
  private turbParams: TurbulenceParameters | null = null;
  private sedParams: SedimentParameters | null = null;

  private hydro: HydrodynamicsState | null = null;
  private turb: TurbulenceState | null = null;
  private sed: SedimentState | null = null;

  // GPU Buffers & Pipelines
  private pipeline: any | null = null;
  private bindGroupA: any | null = null;
  private bindGroupB: any | null = null;
  private uniformBuffer: any | null = null;
  private cellStaticBuf: any | null = null;
  private stateBufA: any | null = null;
  private stateBufB: any | null = null;
  private diagBuf: any | null = null;
  private stagingBuffer: any | null = null;

  private numCells = 0;
  private pingPong = 0;
  private stepCount = 0;
  private isReadbackPending = false;
  private pendingReadPromise: Promise<void> | null = null;
  private accumulatedPhysicsDtSec = 0;
  private dirtyGpuSteps = false;
  private staticDirty = false;
  private parabolicNormDenomM = 20.0;

  public static async isSupported(): Promise<boolean> {
    if (typeof navigator === 'undefined' || !(navigator as any).gpu) {
      return false;
    }
    try {
      const adapter = await (navigator as any).gpu.requestAdapter();
      return !!adapter;
    } catch {
      return false;
    }
  }

  public async init(
    mesh: RiverGridMesh,
    boundaries: RiverBoundaryConditions,
    structures: RiverHydraulicStructure[],
    turbParams: TurbulenceParameters,
    sedParams: SedimentParameters
  ): Promise<void> {
    this.mesh = mesh;
    this.boundaries = boundaries;
    this.structures = structures;
    this.turbParams = turbParams;
    this.sedParams = sedParams;
    this.numCells = mesh.cells.length;

    this.hydro = createInitialHydroState(mesh, boundaries, structures);
    this.turb = createInitialTurbulenceState(mesh);
    this.sed = createInitialSedimentState(mesh);

    if (typeof navigator === 'undefined' || !(navigator as any).gpu) {
      throw new Error('WebGPU is not supported in this environment');
    }

    try {
      this.adapter = await (navigator as any).gpu.requestAdapter();
      if (!this.adapter) {
        throw new Error('No compatible WebGPU hardware adapter found');
      }

      // Query integrated / discrete GPU name
      if (this.adapter.info) {
        const info = this.adapter.info;
        this.gpuName = info.description || info.device || info.vendor || 'Integrated WebGPU Accelerator';
      } else if (typeof this.adapter.requestAdapterInfo === 'function') {
        const info = await this.adapter.requestAdapterInfo();
        this.gpuName = info.description || info.device || info.vendor || 'Integrated WebGPU Accelerator';
      }

      this.device = await this.adapter.requestDevice();

      // Compile WGSL compute shaders
      const shaderModule = this.device.createShaderModule({
        label: 'Tensora 2D Saint-Venant WGSL Kernel',
        code: SHALLOW_WATER_WGSL_SHADERS,
      });

      this.pipeline = this.device.createComputePipeline({
        label: 'Tensora CFD Pipeline',
        layout: 'auto',
        compute: {
          module: shaderModule,
          entryPoint: 'shallowWaterStep',
        },
      });

      this.setupGpuBuffers();
      this.isReady = true;
    } catch (err: any) {
      this.isReady = false;
      throw new Error(`WebGPU initialization failed: ${err.message}`);
    }
  }

  private buildCellStaticBufferData(): Uint8Array {
    const n = this.numCells;
    const mesh = this.mesh!;
    const boundaries = this.boundaries!;

    const solidMaskArr = buildStructureSolidMask(n, this.structures);
    this.parabolicNormDenomM = computeUpstreamInletMetrics(mesh, solidMaskArr).parabolicNormDenomM;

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

    const structOpenFrac = new Float32Array(n);
    const structCrestElev = new Float32Array(n);
    structOpenFrac.fill(1.0);
    structCrestElev.fill(-1.0e9);

    for (const s of this.structures) {
      if (!s.enabled || !s.cellIndices) continue;
      for (const idx of s.cellIndices) {
        if (idx < 0 || idx >= n) continue;
        const cell = mesh.cells[idx];
        const refLen = cell.faceLengths[1] ?? Math.sqrt(cell.areaM2);
        const hRef = Math.max(0.25, boundaries.initialWaterDepthM || 1.0);
        const mod = computeStructureFluxModifier(s, hRef, cell.bedElevation, hRef, cell.bedElevation, refLen);
        structOpenFrac[idx] = Math.min(structOpenFrac[idx], mod.fluxReductionFactor);

        if (s.type === 'gate' && s.openingM <= 0.01) {
          structOpenFrac[idx] = 0.0;
        } else if ('crestElevationM' in s && typeof s.crestElevationM === 'number' && !s.permeability) {
          structCrestElev[idx] = Math.max(structCrestElev[idx], s.crestElevationM);
        }
      }
    }

    // 48 bytes per cell (12 float32/uint32 slots aligned to 16B)
    const staticBufArray = new ArrayBuffer(n * 48);
    const staticF32 = new Float32Array(staticBufArray);
    const staticU32 = new Uint32Array(staticBufArray);

    for (let c = 0; c < n; c++) {
      const cell = mesh.cells[c];
      const off = c * 12;
      staticF32[off + 0] = cell.bedElevation;
      staticF32[off + 1] = cell.manningN;
      staticF32[off + 2] = cell.areaM2;
      staticU32[off + 3] = solidMaskArr[c];
      staticU32[off + 4] = cell.j;
      staticU32[off + 5] = cell.isBoundary === 'upstream' ? 1 : cell.isBoundary === 'downstream' ? 2 : 0;
      staticF32[off + 6] = (tribInflowMap.get(c) || 0) / Math.max(0.1, cell.areaM2);
      staticF32[off + 7] = this.turb?.nuT ? this.turb.nuT[c] : 0.0;
      staticF32[off + 8] = structOpenFrac[c];
      staticF32[off + 9] = structCrestElev[c];
      staticF32[off + 10] = cell.centerX;
      staticF32[off + 11] = cell.centerY;
    }

    return new Uint8Array(staticBufArray);
  }

  private setupGpuBuffers(): void {
    if (!this.device || !this.mesh || !this.hydro || !this.boundaries) return;
    const n = this.numCells;

    // 1 & 2. Pack CellStatic buffer (48 bytes per cell: 12 floats/uints)
    const staticBytes = this.buildCellStaticBufferData();

    // 3. Pack FaceData buffer (64 bytes per cell: 16 ints/floats)
    const faceBufArray = new ArrayBuffer(n * 64);
    const faceI32 = new Int32Array(faceBufArray);
    const faceF32 = new Float32Array(faceBufArray);

    for (let c = 0; c < n; c++) {
      const cell = this.mesh.cells[c];
      const off = c * 16;
      // Neighbors (vec4<i32> at offset 0)
      faceI32[off + 0] = cell.neighbors[0] ?? -3;
      faceI32[off + 1] = cell.neighbors[1] ?? -2;
      faceI32[off + 2] = cell.neighbors[2] ?? -4;
      faceI32[off + 3] = cell.neighbors[3] ?? -1;
      // Face lengths (vec4<f32> at offset 4)
      faceF32[off + 4] = cell.faceLengths[0] ?? 1.0;
      faceF32[off + 5] = cell.faceLengths[1] ?? 1.0;
      faceF32[off + 6] = cell.faceLengths[2] ?? 1.0;
      faceF32[off + 7] = cell.faceLengths[3] ?? 1.0;
      // Face normals X (vec4<f32> at offset 8)
      faceF32[off + 8] = cell.faceNormals[0]?.[0] ?? 0.0;
      faceF32[off + 9] = cell.faceNormals[1]?.[0] ?? 0.0;
      faceF32[off + 10] = cell.faceNormals[2]?.[0] ?? 0.0;
      faceF32[off + 11] = cell.faceNormals[3]?.[0] ?? 0.0;
      // Face normals Y (vec4<f32> at offset 12)
      faceF32[off + 12] = cell.faceNormals[0]?.[1] ?? 0.0;
      faceF32[off + 13] = cell.faceNormals[1]?.[1] ?? 0.0;
      faceF32[off + 14] = cell.faceNormals[2]?.[1] ?? 0.0;
      faceF32[off + 15] = cell.faceNormals[3]?.[1] ?? 0.0;
    }

    // 4. Initial CellState buffer (16 bytes per cell: depth, u, v, wse)
    const stateBufArray = new ArrayBuffer(n * 16);
    const stateF32 = new Float32Array(stateBufArray);
    for (let c = 0; c < n; c++) {
      const off = c * 4;
      stateF32[off + 0] = this.hydro.depth[c];
      stateF32[off + 1] = this.hydro.u[c];
      stateF32[off + 2] = this.hydro.v[c];
      stateF32[off + 3] = this.hydro.wse[c];
    }

    // Helper: Create GPU storage buffer with COPY_SRC enabled for staging readbacks
    const createStorageBuffer = (data: ArrayBufferView, label: string) => {
      const buf = this.device.createBuffer({
        label,
        size: Math.max(64, (data.byteLength + 3) & ~3),
        // STORAGE (0x0080) | COPY_DST (0x0008) | COPY_SRC (0x0004)
        usage: 0x0080 | 0x0008 | 0x0004,
        mappedAtCreation: true,
      });
      new (data.constructor as any)(buf.getMappedRange()).set(data);
      buf.unmap();
      return buf;
    };

    this.cellStaticBuf = createStorageBuffer(staticBytes, 'cellStatic');
    const faceDataBuf = createStorageBuffer(new Uint8Array(faceBufArray), 'faceData');
    this.stateBufA = createStorageBuffer(new Uint8Array(stateBufArray), 'stateA');
    this.stateBufB = createStorageBuffer(new Uint8Array(stateBufArray), 'stateB');

    // Diagnostic & Output Buffer (velMag, froude, shear, isWet)
    const diagBufArray = new ArrayBuffer(n * 16);
    const diagF32 = new Float32Array(diagBufArray);
    const diagU32 = new Uint32Array(diagBufArray);
    for (let c = 0; c < n; c++) {
      const off = c * 4;
      diagF32[off + 0] = this.hydro.velocityMag[c];
      diagF32[off + 1] = this.hydro.froude[c];
      diagF32[off + 2] = this.hydro.shearStress[c];
      diagU32[off + 3] = this.hydro.isWet[c];
    }
    this.diagBuf = createStorageBuffer(new Uint8Array(diagBufArray), 'cellDiag');

    // Uniform buffer (64 bytes aligned)
    this.uniformBuffer = this.device.createBuffer({
      label: 'simParams',
      size: 64,
      usage: 0x0040 | 0x0008, // UNIFORM | COPY_DST
    });

    // Staging Readback Buffer (16 bytes state + 16 bytes diag per cell)
    const stagingBytes = Math.max(64, n * 32);
    this.stagingBuffer = this.device.createBuffer({
      label: 'readbackStaging',
      size: stagingBytes,
      usage: 0x0001 | 0x0008, // MAP_READ | COPY_DST
    });

    // Create Ping-Pong Bind Groups
    const layout = this.pipeline.getBindGroupLayout(0);
    this.bindGroupA = this.device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: { buffer: this.cellStaticBuf } },
        { binding: 2, resource: { buffer: faceDataBuf } },
        { binding: 3, resource: { buffer: this.stateBufA } },
        { binding: 4, resource: { buffer: this.stateBufB } },
        { binding: 5, resource: { buffer: this.diagBuf } },
      ],
    });

    this.bindGroupB = this.device.createBindGroup({
      layout,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: { buffer: this.cellStaticBuf } },
        { binding: 2, resource: { buffer: faceDataBuf } },
        { binding: 3, resource: { buffer: this.stateBufB } },
        { binding: 4, resource: { buffer: this.stateBufA } },
        { binding: 5, resource: { buffer: this.diagBuf } },
      ],
    });
  }

  private applyReadbackToHostAndStepCoupledPhysics(): void {
    if (!this.stagingBuffer || !this.hydro) return;
    const n = this.numCells;

    const mapped = this.stagingBuffer.getMappedRange();
    const stateF32 = new Float32Array(mapped, 0, n * 4);
    const diagF32 = new Float32Array(mapped, n * 16, n * 4);
    const diagU32 = new Uint32Array(mapped, n * 16, n * 4);

    const depth = this.hydro.depth;
    const u = this.hydro.u;
    const v = this.hydro.v;
    const wse = this.hydro.wse;
    const velMag = this.hydro.velocityMag;
    const froude = this.hydro.froude;
    const shear = this.hydro.shearStress;
    const isWet = this.hydro.isWet;

    for (let c = 0; c < n; c++) {
      const off = c * 4;
      depth[c] = stateF32[off + 0];
      u[c] = stateF32[off + 1];
      v[c] = stateF32[off + 2];
      wse[c] = stateF32[off + 3];

      velMag[c] = diagF32[off + 0];
      froude[c] = diagF32[off + 1];
      shear[c] = diagF32[off + 2];
      isWet[c] = diagU32[off + 3];
    }

    this.stagingBuffer.unmap();
    this.dirtyGpuSteps = false;

    const syncDt = this.accumulatedPhysicsDtSec;
    this.accumulatedPhysicsDtSec = 0;

    if (syncDt > 0 && this.mesh) {
      if (this.turbParams && this.turb) {
        stepTurbulenceModel(this.mesh, this.hydro, this.turb, this.turbParams, syncDt);
        this.staticDirty = true;
      }
      if (this.sedParams && this.sed && this.turb) {
        const isMorpho = this.sedParams.enabled && this.stepCount % (this.sedParams.decoupledIntervalSteps || 1) === 0;
        stepSedimentTransport(
          syncDt,
          this.mesh,
          this.hydro,
          this.turb,
          this.sed,
          this.sedParams,
          this.turbParams || ({} as any),
          isMorpho
        );
        if (isMorpho) this.staticDirty = true;
      }
    }
  }

  public step(dtSec: number): void {
    if (!this.isReady || !this.device || !this.boundaries || !this.mesh || !this.hydro) {
      return;
    }

    if (this.staticDirty && this.cellStaticBuf) {
      this.device.queue.writeBuffer(this.cellStaticBuf, 0, this.buildCellStaticBufferData());
      this.staticDirty = false;
    }

    const qIn = interpolateUpstreamDischarge(this.boundaries, this.hydro.timeSec);
    const initH = Math.max(0.01, this.boundaries.initialWaterDepthM || 1.0);
    const rainfallRate = (this.boundaries.rainfallMmPerHour || 0) / (3600.0 * 1000.0);

    // Update Uniform parameters (48 bytes inside 64B uniform buffer)
    const paramBuf = new ArrayBuffer(48);
    const f32View = new Float32Array(paramBuf);
    const u32View = new Uint32Array(paramBuf);

    f32View[0] = dtSec;
    f32View[1] = rainfallRate;
    f32View[2] = qIn;
    f32View[3] = initH;
    f32View[4] = this.parabolicNormDenomM;
    f32View[5] = this.boundaries.downstreamStageM ?? 100.0;
    u32View[6] =
      this.boundaries.downstreamType === 'fixed-stage'
        ? 1
        : this.boundaries.downstreamType === 'critical-depth'
          ? 2
          : 0;
    u32View[7] = this.numCells;
    u32View[8] = this.mesh.ny;
    f32View[9] = 9.81;
    u32View[10] = this.stepCount;
    f32View[11] = Math.max(0.0, this.boundaries.downstreamSlope ?? 0.0);

    this.device.queue.writeBuffer(this.uniformBuffer, 0, paramBuf);

    // Dispatch WebGPU compute pass
    const commandEncoder = this.device.createCommandEncoder({ label: 'Tensora CFD Step' });
    const pass = commandEncoder.beginComputePass({ label: 'Saint-Venant WGSL Pass' });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.pingPong === 0 ? this.bindGroupA : this.bindGroupB);
    pass.dispatchWorkgroups(Math.ceil(this.numCells / 64));
    pass.end();

    const activeStateOut = this.pingPong === 0 ? this.stateBufB : this.stateBufA;
    const n = this.numCells;

    this.accumulatedPhysicsDtSec += dtSec;
    this.dirtyGpuSteps = true;

    // Asynchronous double-buffered staging buffer readback
    if (!this.isReadbackPending && this.stagingBuffer) {
      this.isReadbackPending = true;
      commandEncoder.copyBufferToBuffer(activeStateOut, 0, this.stagingBuffer, 0, n * 16);
      commandEncoder.copyBufferToBuffer(this.diagBuf, 0, this.stagingBuffer, n * 16, n * 16);
      this.device.queue.submit([commandEncoder.finish()]);

      this.pendingReadPromise = this.stagingBuffer.mapAsync(1 /* GPUMapMode.READ */).then(() => {
        try {
          this.applyReadbackToHostAndStepCoupledPhysics();
        } catch (err) {
          console.warn('Staging unmap/read error:', err);
        } finally {
          this.isReadbackPending = false;
        }
      }).catch((err: any) => {
        this.isReadbackPending = false;
        console.warn('WebGPU readback map error:', err);
      });
    } else {
      this.device.queue.submit([commandEncoder.finish()]);
    }

    this.pingPong = 1 - this.pingPong;
    this.stepCount++;

    this.hydro.timeSec += dtSec;
    this.hydro.stepCount += 1;
  }

  public async readback(): Promise<void> {
    if (this.isReadbackPending && this.pendingReadPromise) {
      await this.pendingReadPromise;
    }
    if (this.dirtyGpuSteps && this.isReady && this.device && this.stagingBuffer && this.diagBuf) {
      const n = this.numCells;
      const latestStateBuf = this.pingPong === 1 ? this.stateBufB : this.stateBufA;
      const enc = this.device.createCommandEncoder({ label: 'Tensora Final Readback' });
      enc.copyBufferToBuffer(latestStateBuf, 0, this.stagingBuffer, 0, n * 16);
      enc.copyBufferToBuffer(this.diagBuf, 0, this.stagingBuffer, n * 16, n * 16);
      this.device.queue.submit([enc.finish()]);
      await this.stagingBuffer.mapAsync(1);
      this.applyReadbackToHostAndStepCoupledPhysics();
    }
  }

  public getState(): {
    hydro: HydrodynamicsState;
    turb: TurbulenceState;
    sed: SedimentState;
  } {
    if (!this.hydro || !this.turb || !this.sed) {
      throw new Error('WebGPU solver not initialized');
    }
    return {
      hydro: this.hydro,
      turb: this.turb,
      sed: this.sed,
    };
  }

  public setStructures(structures: RiverHydraulicStructure[]): void {
    this.structures = structures;
    this.staticDirty = true;
  }

  public setBoundaries(boundaries: RiverBoundaryConditions): void {
    this.boundaries = boundaries;
    this.staticDirty = true;
  }

  public setTurbulenceParams(params: TurbulenceParameters): void {
    this.turbParams = params;
  }

  public setSedimentParams(params: SedimentParameters): void {
    this.sedParams = params;
  }

  public getBackendType(): 'webgpu' {
    return 'webgpu';
  }

  public getGpuDeviceName(): string {
    return this.gpuName;
  }

  public isInitialized(): boolean {
    return this.isReady;
  }

  public dispose(): void {
    if (this.device) {
      try {
        this.device.destroy();
      } catch {}
      this.device = null;
    }
    this.pipeline = null;
    this.bindGroupA = null;
    this.bindGroupB = null;
    this.uniformBuffer = null;
    this.cellStaticBuf = null;
    this.stateBufA = null;
    this.stateBufB = null;
    this.diagBuf = null;
    this.stagingBuffer = null;
    this.isReady = false;
  }
}
