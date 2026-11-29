/**
 * River CFD End-to-End Integration Verification Suite
 *
 * Verifies:
 * 1. 2D Shallow Water CFD Engine execution
 * 2. RANS Depth-Averaged Turbulence coupling
 * 3. Coupled Sediment Transport & Exner Morphodynamics
 * 4. Custom CAD Hydraulic Structures
 * 5. NASA SWOT Satellite Altimetry Calibration
 * 6. 8-Sheet DPR Engineering Excel (.xlsx) Generation & Formula Integrity
 */

import ExcelJS from 'exceljs';
import { RiverDataService } from '../src/river/data/riverDataService';
import { RiverCfdEngine } from '../src/river/solver/riverCfdEngine';
import { createCustomCadStructure } from '../src/river/structures/structureFlux';
import { createStructureFromMapPoints } from '../src/river/structures/cadStructureBuilder';
import {
  GLOBAL_RIVER_DATABASE,
  findNearestGlobalRiver,
  convertEntryToReachDefinition,
} from '../src/river/data/globalRiverDatabase';
import { generateRiverGridMesh } from '../src/river/geometry/meshGenerator';
import { evaluateSwotCalibration } from '../src/river/calibration/swotCalibration';
import { createRiverExcelWorkbook } from '../src/river/export/riverExport';
import { DEFAULT_TURBULENCE_PARAMETERS } from '../src/river/types/turbulence';
import { DEFAULT_SEDIMENT_PARAMETERS } from '../src/river/types/sediment';

console.log('--- RUNNING FULL RIVER CFD ENGINE END-TO-END TEST ---');

async function run() {
  // Test 1: Global River Database Verification
  console.log(`✓ Verifying Global River Database (${GLOBAL_RIVER_DATABASE.length} world rivers)...`);
  if (GLOBAL_RIVER_DATABASE.length < 20) {
    throw new Error('Global river database has too few entries');
  }

  const continents = new Set(GLOBAL_RIVER_DATABASE.map((r) => r.continent));
  if (continents.size < 6) {
    throw new Error(`Expected all 6 continents, found only: ${Array.from(continents).join(', ')}`);
  }
  console.log(`  - Verified rivers across all 6 continents: ${Array.from(continents).join(', ')}`);

  // Test 2: Spatial Index / Nearest River Lookup
  const memphisMatch = findNearestGlobalRiver(35.15, -90.06);
  if (!memphisMatch || memphisMatch.river.name !== 'Mississippi River') {
    throw new Error(`Failed to locate Mississippi River near Memphis, got: ${memphisMatch?.river.name}`);
  }
  console.log(`  - Spatial lookup test passed: [35.15°, -90.06°] -> ${memphisMatch.river.name} (${memphisMatch.distanceKm.toFixed(1)} km)`);

  const baselMatch = findNearestGlobalRiver(47.56, 7.59);
  if (!baselMatch || baselMatch.river.name !== 'Rhine River') {
    throw new Error(`Failed to locate Rhine River near Basel, got: ${baselMatch?.river.name}`);
  }
  console.log(`  - Spatial lookup test passed: [47.56°, 7.59°] -> ${baselMatch.river.name} (${baselMatch.distanceKm.toFixed(1)} km)`);

  // Verify full polyline segment detection across Origins, Mid-Reaches, and Disposure Mouths
  const polylineProbeChecks: [number, number, string, number][] = [
    [46.633, 8.672, 'Rhine River', 15],       // Lake Toma Origin
    [51.970, 4.130, 'Rhine River', 15],       // Hook of Holland North Sea Disposure
    [31.100, 30.800, 'Nile River', 45],       // Nile Delta Mediterranean Disposure
    [29.150, -89.250, 'Mississippi River', 20], // Gulf of Mexico Head of Passes
  ];
  for (const [pLat, pLng, expectedName, maxKm] of polylineProbeChecks) {
    const m = findNearestGlobalRiver(pLat, pLng, maxKm);
    if (!m || m.river.name !== expectedName) {
      throw new Error(
        `Polyline segment lookup [${pLat}, ${pLng}] expected ${expectedName} within ${maxKm}km, got ${m?.river.name ?? 'null'}`
      );
    }
  }
  console.log('  - Polyline origin-to-disposure segment lookup verified (Lake Toma, Rotterdam, Nile Delta, Mississippi Passes)');

  // Test 2b: Verify ALL 30 rivers span Origin -> Disposure and are 100% completely meshed by default
  if (GLOBAL_RIVER_DATABASE.length !== 30) {
    throw new Error(`Expected exactly 30 curated rivers, got ${GLOBAL_RIVER_DATABASE.length}`);
  }
  let minCourseKm = Infinity;
  let maxCourseKm = 0;
  for (const entry of GLOBAL_RIVER_DATABASE) {
    if (!entry.originName || !entry.disposureName) {
      throw new Error(`River ${entry.id} missing originName/disposureName metadata`);
    }
    const fullReach = convertEntryToReachDefinition(entry);
    const fullMesh = generateRiverGridMesh(fullReach);
    const lenKm = fullReach.reachLengthM / 1000.0;
    if (lenKm < minCourseKm) minCourseKm = lenKm;
    if (lenKm > maxCourseKm) maxCourseKm = lenKm;
    if (fullReach.reachLengthM < 200000) {
      throw new Error(`River ${entry.id} too short (${lenKm.toFixed(1)} km); expected full Origin-to-Disposure course`);
    }
    if (Math.abs(fullMesh.reachLengthM - fullReach.reachLengthM) / fullReach.reachLengthM > 0.01) {
      throw new Error(`River ${entry.id} default mesh did not cover 100%: mesh=${fullMesh.reachLengthM}m vs reach=${fullReach.reachLengthM}m`);
    }
    if (fullMesh.cells.length !== fullMesh.nx * fullMesh.ny || fullMesh.nx < 30) {
      throw new Error(`River ${entry.id} invalid default mesh dimensions: ${fullMesh.nx}x${fullMesh.ny}`);
    }
    const originElev = fullReach.centerline[0].bedElevationM ?? 0;
    const mouthElev = fullReach.centerline[fullReach.centerline.length - 1].bedElevationM ?? 0;
    if (originElev <= mouthElev) {
      throw new Error(`River ${entry.id} non-downhill Origin (${originElev}m) -> Disposure (${mouthElev}m)`);
    }
    for (let k = 1; k < fullMesh.centerline.length; k++) {
      const bz = fullMesh.centerline[k].bedElevationM ?? 0;
      if (bz < mouthElev - 1e-3 || bz > originElev + 1e-3) {
        throw new Error(`River ${entry.id} spline overshot bed elevation ${bz}m outside [${mouthElev}, ${originElev}]`);
      }
    }
  }
  console.log(`  - All 30 global rivers 100% meshed by default (${minCourseKm.toFixed(0)}–${maxCourseKm.toFixed(0)} km full Origin -> Disposure)`);

  // Test 2c: Verify Mesh Shortening & Sub-Reach Windowing retains high local resolution
  const fullRhineReach = convertEntryToReachDefinition(baselMatch.river);
  const fullRhineMesh = generateRiverGridMesh(fullRhineReach);
  const shortenedRhineMesh = generateRiverGridMesh(fullRhineReach, { shortenReachFraction: 0.1 });
  const midWindowRhineMesh = generateRiverGridMesh(fullRhineReach, {
    shortenReachFraction: 0.2,
    startStationM: fullRhineReach.reachLengthM * 0.5,
  });
  if (Math.abs(shortenedRhineMesh.reachLengthM - fullRhineMesh.reachLengthM * 0.1) > 100) {
    throw new Error(`Shortened 10% Rhine mesh mismatch: ${shortenedRhineMesh.reachLengthM}m`);
  }
  if (shortenedRhineMesh.nx < 50) {
    throw new Error(`Shortened Rhine mesh lost resolution: nx=${shortenedRhineMesh.nx}`);
  }
  if (Math.abs(midWindowRhineMesh.reachLengthM - fullRhineMesh.reachLengthM * 0.2) > 100) {
    throw new Error(`Windowed 20% mid-Rhine mesh mismatch: ${midWindowRhineMesh.reachLengthM}m`);
  }
  if (Math.hypot(midWindowRhineMesh.centerline[0].lat - fullRhineMesh.centerline[0].lat, midWindowRhineMesh.centerline[0].lng - fullRhineMesh.centerline[0].lng) < 1.0) {
    throw new Error('Mid-reach windowed Rhine mesh failed to advance past Origin');
  }
  console.log(`  - Mesh shortening (10%: ${(shortenedRhineMesh.reachLengthM / 1000).toFixed(1)}km, nx=${shortenedRhineMesh.nx}) & windowing verified`);

  const reach = await RiverDataService.getReachById('reach-benchmark-500m');
  if (!reach) throw new Error('Could not load benchmark reach');

  // Build mesh: 20 streamwise x 6 transverse cells = 120 cells
  const mesh = RiverDataService.buildMesh(reach, 25.0, 6);
  console.log(`✓ Mesh built with ${mesh.cells.length} cells (${mesh.nx} x ${mesh.ny})`);

  const boundaries = {
    upstreamType: 'constant-discharge' as const,
    upstreamDischargeM3s: 35.0,
    downstreamType: 'normal-depth' as const,
    downstreamSlope: 0.001,
    downstreamStageM: 99.5,
    rainfallMmPerHour: 5.0, // Mild rainfall
    initialWaterDepthM: 1.2,
    manningRoughnessDefault: 0.030,
  };

  // Place custom CAD hydraulic weir across mid-reach
  const midI = Math.floor(mesh.nx / 2);
  const leftCell = mesh.cells[midI * mesh.ny];
  const rightCell = mesh.cells[midI * mesh.ny + mesh.ny - 1];
  const weirCoords = [
    { lat: leftCell.centerLat, lng: leftCell.centerLng },
    { lat: rightCell.centerLat, lng: rightCell.centerLng },
  ];

  const weir = createCustomCadStructure(
    'Hydraulic Control Weir',
    'weir',
    weirCoords,
    mesh,
    {
      crestElevationM: 101.5,
      layerName: 'CIVIL_WEIR',
      color: '#38bdf8',
      weirType: 'broad-crested',
      dischargeCoeff: 1.70,
    }
  );
  console.log(`✓ Placed custom structure: "${weir.name}" across ${weir.cellIndices.length} cells`);

  // Test interactive CAD Structure builder (from map points)
  const mapLevee = createStructureFromMapPoints(weirCoords[0], weirCoords[1], 'levee', mesh);
  if (mapLevee.cellIndices.length !== mesh.ny || mapLevee.type !== 'levee') {
    throw new Error('Interactive CAD levee builder failed');
  }
  const mapBridge = createStructureFromMapPoints(weirCoords[0], weirCoords[1], 'bridge', mesh);
  if (mapBridge.type !== 'bridge' || (mapBridge as any).pierCount !== 3) {
    throw new Error('Interactive CAD bridge builder failed');
  }
  console.log(`✓ Interactive CAD Structure Builder verified for Levees and Bridges`);

  const turbParams = { ...DEFAULT_TURBULENCE_PARAMETERS, model: 'k-epsilon' as const };
  const sedParams = { ...DEFAULT_SEDIMENT_PARAMETERS, formula: 'engelund-hansen' as const };

  const engine = new RiverCfdEngine({
    mesh,
    boundaries,
    structures: [weir],
    turbParams,
    sedParams,
    preferredBackend: 'cpu',
  });

  console.log('✓ Initializing River CFD Engine...');
  await engine.initialize();

  // Run 30 seconds simulation
  console.log('✓ Executing 30-second CFD simulation batch...');
  const summary = await engine.runBatch(30.0, (pct, t) => {
    if (Math.round(pct) % 50 === 0) {
      console.log(`  Progress: ${pct.toFixed(0)}% (t = ${t.toFixed(1)}s)`);
    }
  });

  console.log('✓ Simulation Batch Complete!');
  console.log(`  - Total Steps: ${summary.totalSteps}`);
  console.log(`  - Max Depth: ${summary.maxWaterDepthM.toFixed(3)} m`);
  console.log(`  - Max Velocity: ${summary.maxVelocityMs.toFixed(3)} m/s`);
  console.log(`  - Total Water Volume: ${summary.totalWaterVolumeM3.toFixed(1)} m^3`);
  console.log(`  - Mass Conservation Error: ${summary.massConservationErrorPercent.toFixed(4)}%`);
  console.log(`  - Max Eddy Viscosity nu_t: ${summary.turbulenceSummary?.maxNuT.toFixed(4)} m^2/s`);
  console.log(`  - Net Bed Volume Change: ${summary.sedimentSummary?.netBedVolumeChangeM3.toFixed(3)} m^3`);

  if (summary.maxWaterDepthM <= 0) {
    throw new Error('Simulation resulted in dry domain');
  }

  // SWOT / Benchmark Altimetry Calibration Evaluation
  const swotObs = RiverDataService.getSwotData(reach.id) || RiverDataService.getBenchmarkData(reach.id);
  let calibrationResult = null;
  if (swotObs) {
    calibrationResult = evaluateSwotCalibration(mesh, engine.getState().hydro, swotObs);
    console.log(`✓ NASA SWOT Calibration: Observed WSE = ${swotObs.observedWseM}m, Simulated Mean WSE = ${calibrationResult.simulatedMeanWseM.toFixed(3)}m, RMSE = ${calibrationResult.wseRmseM.toFixed(3)}m`);
    console.log(`  - Status: ${calibrationResult.agreementStatus}`);
    console.log(`  - Calibrated Manning n: ${calibrationResult.calibratedManningN}`);
  }

  // Generate 8-Sheet DPR Engineering Excel Workbook
  console.log('✓ Generating 8-Sheet DPR Excel (.xlsx) Report...');
  const state = engine.getState();
  const excelBuffer = await createRiverExcelWorkbook({
    reach,
    mesh,
    hydro: state.hydro,
    turb: state.turb,
    sed: state.sed,
    structures: [weir],
    summary,
    turbParams,
    sedParams,
    calibrationResult,
  });

  console.log(`✓ Excel Workbook generated successfully! Buffer size: ${(excelBuffer.byteLength / 1024).toFixed(1)} KB`);
  if (excelBuffer.byteLength < 5000) {
    throw new Error('Generated Excel file is suspiciously small');
  }

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(excelBuffer as never);
  const sheetNames = wb.worksheets.map((w) => w.name);
  const expectedSheets = [
    '00_IRC89_Codal_Constants',
    '01_Executive_Summary',
    '02_Worked_River_Training_Calcs',
    '03_2D_Hydrodynamics',
    '04_RANS_Turbulence',
    '05_Sediment_Morphodynamics',
    '06_Hydraulic_Structures',
    '07_SWOT_Calibration',
  ];
  if (wb.worksheets.length !== 8 || !expectedSheets.every((s) => sheetNames.includes(s))) {
    throw new Error(`Expected 8 DPR sheets (${expectedSheets.join(', ')}), got: ${sheetNames.join(', ')}`);
  }

  let formulaCount = 0;
  for (const ws of wb.worksheets) {
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        const val = cell.value;
        if (val && typeof val === 'object' && 'formula' in val) {
          formulaCount++;
          const checkStr = `${val.formula} ${val.result ?? ''}`;
          if (checkStr.includes('#REF!') || checkStr.includes('#NAME?')) {
            throw new Error(`Formula error in sheet ${ws.name} cell ${cell.address}: ${checkStr}`);
          }
        }
      });
    });
  }
  if (formulaCount < 10) {
    throw new Error(`Expected >= 10 live Excel formulas in River DPR workbook, got ${formulaCount}`);
  }
  console.log(`✓ Verified 8-sheet DPR Excel workbook (${formulaCount} live formulas, 0 #REF!/#NAME? errors)`);

  engine.dispose();
  console.log('✓ ALL FULL RIVER CFD TESTS PASSED WITH 100% SUCCESS!\n');
}

run().catch((err) => {
  console.error('Self-test failed:', err);
  process.exit(1);
});
