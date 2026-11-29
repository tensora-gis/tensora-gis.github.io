/**
 * River CFD Engine - Simulation Coordinator
 *
 * Orchestrates timestepping, numerical stability, monitoring gauge tracking,
 * mass conservation auditing, and post-simulation diagnostic reporting.
 */

import {
  RiverGridMesh,
  RiverBoundaryConditions,
  RiverMonitoringGauge,
  RiverCfdSummary,
  GaugeTimePoint,
} from '../types/riverReach';
import {
  TurbulenceParameters,
  DEFAULT_TURBULENCE_PARAMETERS,
} from '../types/turbulence';
import {
  SedimentParameters,
  DEFAULT_SEDIMENT_PARAMETERS,
} from '../types/sediment';
import { RiverHydraulicStructure } from '../structures/structureTypes';
import { IRiverSolver, createRiverSolver } from '../gpu/solverFactory';
import { computeStableTimeStep, interpolateUpstreamDischarge } from '../gpu/cpuSolver';

export interface RiverCfdEngineOptions {
  mesh: RiverGridMesh;
  boundaries: RiverBoundaryConditions;
  structures?: RiverHydraulicStructure[];
  gauges?: RiverMonitoringGauge[];
  turbParams?: TurbulenceParameters;
  sedParams?: SedimentParameters;
  preferredBackend?: 'webgpu' | 'webgl2' | 'cpu';
}

export class RiverCfdEngine {
  private solver: IRiverSolver | null = null;
  private mesh: RiverGridMesh;
  private boundaries: RiverBoundaryConditions;
  private structures: RiverHydraulicStructure[];
  private gauges: RiverMonitoringGauge[];
  private turbParams: TurbulenceParameters;
  private sedParams: SedimentParameters;
  private backendType: 'webgpu' | 'webgl2' | 'cpu' = 'cpu';

  private initialWaterVolumeM3: number = 0;
  private cumulativeInflowVolumeM3: number = 0;
  private cumulativeOutflowVolumeM3: number = 0;

  private gaugeHistories: Map<string, GaugeTimePoint[]> = new Map();

  constructor(options: RiverCfdEngineOptions) {
    this.mesh = options.mesh;
    this.boundaries = options.boundaries;
    this.structures = options.structures || [];
    this.gauges = options.gauges || [];
    this.turbParams = options.turbParams || { ...DEFAULT_TURBULENCE_PARAMETERS };
    this.sedParams = options.sedParams || { ...DEFAULT_SEDIMENT_PARAMETERS };
    this.backendType = options.preferredBackend || 'cpu';

    for (const g of this.gauges) {
      this.gaugeHistories.set(g.id, []);
    }
  }

  public async initialize(): Promise<void> {
    const candidateBackends: Array<'webgpu' | 'webgl2' | 'cpu'> = [];
    if (this.backendType === 'webgpu') {
      candidateBackends.push('webgpu', 'webgl2', 'cpu');
    } else if (this.backendType === 'webgl2') {
      candidateBackends.push('webgl2', 'cpu');
    } else {
      candidateBackends.push('cpu');
    }

    let initSuccess = false;
    let lastError: any = null;

    for (const backend of candidateBackends) {
      try {
        const candidateSolver = await createRiverSolver(backend);
        await candidateSolver.init(
          this.mesh,
          this.boundaries,
          this.structures,
          this.turbParams,
          this.sedParams
        );
        this.solver = candidateSolver;
        this.backendType = candidateSolver.getBackendType();
        initSuccess = true;
        break;
      } catch (err) {
        lastError = err;
        console.warn(`River CFD solver init failed on ${backend}, falling back:`, err);
      }
    }

    if (!initSuccess || !this.solver) {
      throw lastError || new Error('Failed to initialize any river solver backend (WebGPU, WebGL2, CPU)');
    }

    // Calculate initial volume
    const state = this.solver.getState();
    let vol = 0;
    for (let c = 0; c < this.mesh.cells.length; c++) {
      vol += state.hydro.depth[c] * this.mesh.cells[c].areaM2;
    }
    this.initialWaterVolumeM3 = vol;
    this.recordGaugeReadings();
  }

  public step(dtSec?: number): void {
    if (!this.solver) return;
    const state = this.solver.getState();
    const preTimeSec = state.hydro.timeSec;
    const actualDt = dtSec || computeStableTimeStep(this.mesh, state.hydro, 0.45, 0.5);

    this.solver.step(actualDt);

    if (typeof this.solver.getLastStepFluxes === 'function') {
      const fluxes = this.solver.getLastStepFluxes();
      this.cumulativeInflowVolumeM3 += fluxes.inflowVolM3 + fluxes.sourceVolM3;
      this.cumulativeOutflowVolumeM3 += fluxes.outflowVolM3;
    } else {
      const qIn = interpolateUpstreamDischarge(this.boundaries, preTimeSec);
      const rainfallRateMs = (this.boundaries.rainfallMmPerHour || 0) / (3600.0 * 1000.0);
      let totalAreaM2 = 0.0;
      for (let c = 0; c < this.mesh.cells.length; c++) {
        totalAreaM2 += this.mesh.cells[c].areaM2;
      }
      let qTrib = 0.0;
      if (this.boundaries.tributaryInflows) {
        for (const t of this.boundaries.tributaryInflows) {
          qTrib += t.dischargeM3s || 0;
        }
      }
      this.cumulativeInflowVolumeM3 += (qIn + rainfallRateMs * totalAreaM2 + qTrib) * actualDt;

      // Track downstream boundary outflow from active state
      let qOut = 0.0;
      const nx = this.mesh.nx;
      const ny = this.mesh.ny;
      const postState = this.solver.getState();
      for (let j = 0; j < ny; j++) {
        const c = (nx - 1) * ny + j;
        if (c < this.mesh.cells.length) {
          const cell = this.mesh.cells[c];
          const h = postState.hydro.depth[c];
          if (h > 0.001) {
            const u = postState.hydro.u[c];
            const v = postState.hydro.v[c];
            // Downstream face is face index 1
            const [nxF, nyF] = cell.faceNormals[1] || [1, 0];
            const lenF = cell.faceLengths[1] || Math.sqrt(cell.areaM2);
            const vnOut = Math.max(0.0, u * nxF + v * nyF);
            qOut += h * vnOut * lenF;
          }
        }
      }
      this.cumulativeOutflowVolumeM3 += qOut * actualDt;
    }

    this.recordGaugeReadings();
  }

  public async runBatch(
    totalDurationSec: number,
    onProgress?: (progressPct: number, currentSimTimeSec: number) => void
  ): Promise<RiverCfdSummary> {
    if (!this.solver) {
      await this.initialize();
    }

    let elapsed = 0;
    let stepCount = 0;

    while (elapsed < totalDurationSec) {
      const state = this.solver!.getState();
      const dt = computeStableTimeStep(this.mesh, state.hydro, 0.45, 0.4);
      const stepDt = Math.min(dt, totalDurationSec - elapsed);

      this.step(stepDt);
      elapsed += stepDt;
      stepCount++;

      // Sync asynchronous GPU backends periodically so CFL & gauge histories evolve cleanly
      if (this.backendType !== 'cpu' && stepCount % 10 === 0 && typeof this.solver!.readback === 'function') {
        await this.solver!.readback();
      }

      if (stepCount % 20 === 0 && onProgress) {
        onProgress(Math.min(100, (elapsed / totalDurationSec) * 100), elapsed);
      }
    }

    if (onProgress) {
      onProgress(100, elapsed);
    }

    if (this.solver && typeof this.solver.readback === 'function') {
      await this.solver.readback();
    }

    return this.generateSummary();
  }

  private recordGaugeReadings(): void {
    if (!this.solver) return;
    const state = this.solver.getState();
    const t = state.hydro.timeSec;

    for (const g of this.gauges) {
      const c = g.cellIndex;
      if (c >= 0 && c < this.mesh.cells.length) {
        const h = state.hydro.depth[c];
        const wse = state.hydro.wse[c];
        const vel = state.hydro.velocityMag[c];
        const cell = this.mesh.cells[c];
        const widthApprox =
          cell.faceLengths[1] && cell.faceLengths[3]
            ? 0.5 * (cell.faceLengths[1] + cell.faceLengths[3])
            : Math.sqrt(cell.areaM2);
        const qLocal = vel * h * widthApprox;

        const point: GaugeTimePoint = {
          timeSec: t,
          wseM: wse,
          depthM: h,
          velocityMs: vel,
          dischargeM3s: qLocal,
          nuT: state.turb.nuT[c],
          concentrationKgM3: state.sed.concentrationKgM3[c],
          bedChangeM: state.sed.bedElevationChangeM[c],
        };

        const hist = this.gaugeHistories.get(g.id);
        if (hist) {
          hist.push(point);
          // Keep history capped at 1000 points to preserve memory
          if (hist.length > 1000) hist.shift();
        }
      }
    }
  }

  public getState() {
    if (!this.solver) throw new Error('Solver not initialized');
    return this.solver.getState();
  }

  public getMesh(): RiverGridMesh {
    return this.mesh;
  }

  public generateSummary(): RiverCfdSummary {
    if (!this.solver) throw new Error('Solver not initialized');
    const state = this.solver.getState();
    const numCells = this.mesh.cells.length;

    let maxDepth = 0;
    let maxVel = 0;
    let maxWse = -Infinity;
    let maxDryBed = numCells > 0 ? this.mesh.cells[0].bedElevation : 0;
    let sumVel = 0;
    let wetCount = 0;
    let inundatedAreaM2 = 0;
    let currentVolM3 = 0;
    let critFroudeCount = 0;
    let allFinite = numCells > 0;

    let maxNuT = 0;
    let sumNuT = 0;
    let maxK = 0;

    let maxScour = 0;
    let maxDepo = 0;

    for (let c = 0; c < numCells; c++) {
      const h = state.hydro.depth[c];
      const vel = state.hydro.velocityMag[c];
      const wse = state.hydro.wse[c];
      const bed = this.mesh.cells[c].bedElevation;
      const area = this.mesh.cells[c].areaM2;

      if (!Number.isFinite(h) || !Number.isFinite(vel) || !Number.isFinite(wse) || h < 0) {
        allFinite = false;
      }

      if (bed > maxDryBed) maxDryBed = bed;
      if (h > maxDepth) maxDepth = h;
      if (vel > maxVel) maxVel = vel;

      if (h > 0.01) {
        if (wse > maxWse) maxWse = wse;
        sumVel += vel;
        wetCount++;
        inundatedAreaM2 += area;
        currentVolM3 += h * area;
        if (state.hydro.froude[c] >= 1.0) {
          critFroudeCount++;
        }
      }

      if (state.turb.nuT[c] > maxNuT) maxNuT = state.turb.nuT[c];
      sumNuT += state.turb.nuT[c];
      if (state.turb.k[c] > maxK) maxK = state.turb.k[c];

      const bedChange = state.sed.bedElevationChangeM[c];
      if (bedChange < maxScour) maxScour = bedChange;
      if (bedChange > maxDepo) maxDepo = bedChange;
    }

    const meanVel = wetCount > 0 ? sumVel / wetCount : 0;
    const meanNuT = numCells > 0 ? sumNuT / numCells : 0;
    const resolvedMaxWse = Number.isFinite(maxWse) ? maxWse : maxDryBed;

    // Unclamped Reynolds Transport Theorem volume conservation audit
    const expectedVol =
      this.initialWaterVolumeM3 + this.cumulativeInflowVolumeM3 - this.cumulativeOutflowVolumeM3;
    const denom = this.initialWaterVolumeM3 + this.cumulativeInflowVolumeM3;
    const massError = denom > 1e-6 ? Math.abs((currentVolM3 - expectedVol) / denom) * 100.0 : 0.0;
    const converged =
      allFinite &&
      state.hydro.stepCount > 0 &&
      maxVel < 100.0 &&
      Number.isFinite(massError);

    const historiesObj: Record<string, GaugeTimePoint[]> = {};
    for (const [id, hist] of this.gaugeHistories.entries()) {
      historiesObj[id] = [...hist];
    }

    return {
      converged,
      totalTimeSimulatedSec: state.hydro.timeSec,
      totalSteps: state.hydro.stepCount,
      backendUsed: this.backendType,
      maxWaterDepthM: maxDepth,
      maxVelocityMs: maxVel,
      maxWseM: resolvedMaxWse,
      meanVelocityMs: meanVel,
      totalInundationAreaHa: inundatedAreaM2 / 10000.0,
      totalWaterVolumeM3: currentVolM3,
      massConservationErrorPercent: massError,
      criticalFroudeCellsCount: critFroudeCount,
      turbulenceSummary: {
        model: this.turbParams.model,
        maxNuT,
        meanNuT,
        maxK,
      },
      sedimentSummary: {
        formula: this.sedParams.formula,
        d50Mm: this.sedParams.d50Mm,
        totalScourVolumeM3: state.sed.cumulativeScourVolumeM3,
        totalDepositionVolumeM3: state.sed.cumulativeDepositionVolumeM3,
        netBedVolumeChangeM3:
          state.sed.cumulativeDepositionVolumeM3 - state.sed.cumulativeScourVolumeM3,
        maxScourDepthM: Math.abs(maxScour),
        maxDepositionHeightM: maxDepo,
      },
      gaugeHydrographs: historiesObj,
    };
  }

  public getBackendType(): 'webgpu' | 'webgl2' | 'cpu' {
    return this.solver ? this.solver.getBackendType() : this.backendType;
  }

  public getGpuDeviceName(): string {
    return this.solver ? this.solver.getGpuDeviceName() : 'Host CPU Reference (FVM)';
  }

  public dispose(): void {
    if (this.solver) {
      this.solver.dispose();
      this.solver = null;
    }
  }
}
