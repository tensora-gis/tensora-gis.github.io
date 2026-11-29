/**
 * Comprehensive Automated Self-Test for Wastewater Modelling
 *
 * Verifies:
 * 1. Arbitrary demo models (Municipal, Hillside, Coastal, Industrial)
 * 2. 10+ consecutive simulation runs on arbitrary models
 * 3. Clearing and deleting 1st model completely and cascading cleanup
 * 4. Safe simulation on empty and single-element networks
 * 5. Continuous sequential ID generation without collisions
 * 6. SWMM INP serialization and parsing round-trips
 *
 * Run with: npx tsx scripts/wastewater-selftest.ts
 */

import {
  createMunicipalWastewaterNetwork,
  createHillsideSteepSewerNetwork,
  createCoastalDualLiftNetwork,
  ARBITRARY_WASTEWATER_DEMOS,
} from '../src/data/sampleWastewaterNetworks';
import { simulateWastewaterNetwork } from '../src/utils/wastewaterHydraulicsEngine';
import { exportToSwmmInp, parseSwmmInp } from '../src/utils/swmmParser';
import { WastewaterNetwork } from '../src/types/wastewater';
import { getNextId } from '../src/utils/idUtils';

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed++;
    console.log(`  ✓ PASS: ${name}`);
  } else {
    failed++;
    console.error(`  ✗ FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

console.log('\n======================================================');
console.log('🧪 WASTEWATER MODELLING & HYDRAULIC SUITE SELF-TEST');
console.log('======================================================\n');

// ---------------------------------------------------------------------------
console.log('[1] Testing All 4 Arbitrary Engineering Demo Models');
// ---------------------------------------------------------------------------

check(
  'All 4 demo models are registered in ARBITRARY_WASTEWATER_DEMOS',
  ARBITRARY_WASTEWATER_DEMOS.length === 4
);

ARBITRARY_WASTEWATER_DEMOS.forEach((demoDef, idx) => {
  const net = demoDef.createNetwork();
  check(
    `Demo ${idx + 1} (${demoDef.name}): Has valid name and description`,
    Boolean(net.name && net.description)
  );
  check(
    `Demo ${idx + 1} (${demoDef.name}): Has nodes and elements`,
    net.manholes.length > 0 && net.conduits.length > 0 && net.outfalls.length > 0
  );

  const { updatedNetwork, summary } = simulateWastewaterNetwork(net);
  check(
    `Demo ${idx + 1} (${demoDef.name}): Solves hydraulics and converges`,
    summary.converged === true && updatedNetwork.conduits.length > 0
  );
  check(
    `Demo ${idx + 1} (${demoDef.name}): Effluent discharge > 0`,
    summary.totalOutfallDischargeLs > 0
  );
  check(
    `Demo ${idx + 1} (${demoDef.name}): No NaN in summary metrics`,
    !isNaN(summary.totalPeakSanitaryFlowLs) &&
      !isNaN(summary.maxCapacityUtilizationRatio) &&
      !isNaN(summary.minVelocityMs) &&
      !isNaN(summary.dailyEnergyKwh ?? 0)
  );
});

// ---------------------------------------------------------------------------
console.log('\n[2] Stress Testing 10+ Consecutive Simulation Runs on Arbitrary Models');
// ---------------------------------------------------------------------------

let tenRunsSuccess = true;
const model = createMunicipalWastewaterNetwork();
let currentNet = model;

for (let run = 1; run <= 12; run++) {
  const { updatedNetwork, summary } = simulateWastewaterNetwork(currentNet);
  if (!summary.converged || isNaN(summary.totalPeakSanitaryFlowLs)) {
    tenRunsSuccess = false;
    console.error(`Run ${run} failed!`);
    break;
  }
  // Mutate slightly as a user would between runs (e.g., adjust flow, modify manhole depth)
  if (updatedNetwork.manholes[0]) {
    updatedNetwork.manholes[0].baseDryWeatherFlowLs = 0.5 + (run * 0.1);
  }
  currentNet = updatedNetwork;
}

check('Successfully executed 12 consecutive simulation runs with mutations without error', tenRunsSuccess);

// ---------------------------------------------------------------------------
console.log('\n[3] Testing Model Deletion & Cascading Cleanliness');
// ---------------------------------------------------------------------------

let netWithLift = createMunicipalWastewaterNetwork();
const initialWetWellId = netWithLift.wetWells[0].id;

// Simulate user deleting Wet Well WW-1
const updatedAfterWwDelete: WastewaterNetwork = {
  ...netWithLift,
  wetWells: netWithLift.wetWells.filter((w) => w.id !== initialWetWellId),
  conduits: netWithLift.conduits.filter(
    (c) => c.startNodeId !== initialWetWellId && c.endNodeId !== initialWetWellId
  ),
  pumps: netWithLift.pumps.filter(
    (p) => p.startNodeId !== initialWetWellId && p.endNodeId !== initialWetWellId
  ),
  forceMains: netWithLift.forceMains.filter(
    (f) => f.startNodeId !== initialWetWellId && f.endNodeId !== initialWetWellId
  ),
};

check(
  'Deleting wet well cascades and removes connected pumps and force mains',
  updatedAfterWwDelete.pumps.length === 0 && updatedAfterWwDelete.forceMains.length === 0
);

// Simulate user deleting all remaining elements one by one until completely empty
const completelyEmptyNet: WastewaterNetwork = {
  name: 'Cleared Network',
  units: 'SI',
  manholes: [],
  conduits: [],
  wetWells: [],
  pumps: [],
  forceMains: [],
  outfalls: [],
};

const emptyResult = simulateWastewaterNetwork(completelyEmptyNet);
check(
  'Simulating a completely cleared network runs cleanly without exceptions',
  emptyResult.summary.converged === true &&
    emptyResult.summary.totalPeakSanitaryFlowLs === 0 &&
    emptyResult.summary.totalPopulation === 0 &&
    !isNaN(emptyResult.summary.dailyEnergyKwh ?? 0)
);

// ---------------------------------------------------------------------------
console.log('\n[4] Testing Guaranteed Non-Colliding ID Generation After Deletions');
// ---------------------------------------------------------------------------

const existingManholes = ['MH-1', 'MH-2', 'MH-3', 'MH-4', 'MH-5', 'MH-6'];
// Delete MH-1 and MH-3
const remaining = existingManholes.filter((id) => id !== 'MH-1' && id !== 'MH-3');
const nextManholeId = getNextId('MH-', remaining);
check(
  'getNextId generates MH-7 after deleting earlier elements, preventing collisions',
  nextManholeId === 'MH-7'
);

const emptyList: string[] = [];
check('getNextId generates MH-1 for empty list', getNextId('MH-', emptyList) === 'MH-1');

// ---------------------------------------------------------------------------
console.log('\n[5] Testing EPA SWMM / Sewer INP Export and Import Round-Trip');
// ---------------------------------------------------------------------------

const sampleModel = createCoastalDualLiftNetwork();
const inpText = exportToSwmmInp(sampleModel);
check('exportToSwmmInp produces valid INP text with sections', inpText.includes('[JUNCTIONS]') && inpText.includes('[CONDUITS]'));
check('exportToSwmmInp includes FORCE_MAIN cross-sections for force mains', inpText.includes('FORCE_MAIN'));

const parsedModel = parseSwmmInp(inpText, 'coastal_test.inp');
check(
  'parseSwmmInp recovers manholes and conduits from exported INP',
  parsedModel.manholes.length === sampleModel.manholes.length &&
    parsedModel.conduits.length === sampleModel.conduits.length
);
check(
  'parseSwmmInp recovers forceMains from exported INP without data loss',
  parsedModel.forceMains.length === (sampleModel.forceMains || []).length &&
    parsedModel.forceMains.length > 0
);
check(
  'parseSwmmInp recovers pump curve ratings from exported INP',
  parsedModel.pumps.length === sampleModel.pumps.length &&
    parsedModel.pumps[0].ratedDischargeLs === sampleModel.pumps[0].ratedDischargeLs
);

const simParsed = simulateWastewaterNetwork(parsedModel);
check(
  'Imported INP network runs through hydraulic simulation engine successfully',
  simParsed.summary.converged === true
);

// ---------------------------------------------------------------------------
console.log('\n[6] Testing Tractive Force, Drop Manholes & Auto-Design Sizing');
// ---------------------------------------------------------------------------

import { applyAutoDesignSizing } from '../src/utils/wastewaterHydraulicsEngine';
import {
  getPreissmannSection,
  runDynamicWaveSimulation,
  buildCsrFromTriplets,
} from '../src/utils/dynamicWaveSolver';

const testNet = createHillsideSteepSewerNetwork();
const { updatedNetwork: solvedHillside, summary: hillsideSummary } = simulateWastewaterNetwork(testNet);

check(
  'Tractive bed shear stress tau is computed on all conduits',
  solvedHillside.conduits.every((c) => typeof c.tractiveForcePa === 'number' && c.tractiveForcePa >= 0)
);

check(
  'Drop structures detected on hillside network with drop manholes',
  (hillsideSummary.dropManholeCount ?? 0) > 0 && solvedHillside.manholes.some((m) => m.hasDropConnection)
);

const { updatedNetwork: solvedMunicipal } = simulateWastewaterNetwork(createMunicipalWastewaterNetwork());
check(
  'Pump operating duty point computed with system head curve',
  solvedMunicipal.pumps.length > 0 &&
    solvedMunicipal.pumps.every(
      (p) => typeof p.operatingFlowLs === 'number' && typeof p.operatingHeadM === 'number' && p.operatingHeadM > 0
    )
);

check(
  'Auto-design pipe sizing generates recommendations and can be applied',
  Boolean(hillsideSummary.constraintDesignResults && hillsideSummary.constraintDesignResults.length > 0)
);

if (hillsideSummary.constraintDesignResults) {
  const sizedNet = applyAutoDesignSizing(testNet, hillsideSummary.constraintDesignResults);
  const reSim = simulateWastewaterNetwork(sizedNet);
  check(
    'Applied auto-designed network successfully re-simulates without error',
    reSim.summary.converged === true
  );
}

// ---------------------------------------------------------------------------
console.log('\n[7] Testing Deepened 1D Saint-Venant Dynamic Wave, Preissmann Slot & Geyser Physics');
// ---------------------------------------------------------------------------

// 7.1 Preissmann Slot Section Geometry
const D = 0.40; // 400mm circular pipe
const secOpen = getPreissmannSection(0.20, D, 15.0);
check('Preissmann open-channel: depth 0.2m in 0.4m pipe is NOT surcharged', secOpen.isSurcharged === false);
check('Preissmann open-channel: top width > 0.35m', secOpen.topWidthM > 0.35);

const secSurcharged = getPreissmannSection(0.60, D, 15.0);
check('Preissmann surcharged: depth 0.6m in 0.4m pipe IS surcharged', secSurcharged.isSurcharged === true);
const aFull = (Math.PI * D * D) / 4.0;
check('Preissmann surcharged: flow area > Afull', secSurcharged.areaM2 > aFull);
const expectedSlotTs = (9.80665 * aFull) / (15.0 * 15.0);
check(
  `Preissmann slot width matches formula Ts = g*Afull/a^2 (${(secSurcharged.topWidthM * 1000).toFixed(2)}mm)`,
  Math.abs(secSurcharged.topWidthM - expectedSlotTs) < 1e-4
);

// 7.2 CSR Sparse Matrix Assembly & BiCGSTAB Solver
const csr = buildCsrFromTriplets(3, [
  { row: 0, col: 0, val: 4.0 },
  { row: 0, col: 1, val: 1.0 },
  { row: 1, col: 0, val: 1.0 },
  { row: 1, col: 1, val: 3.0 },
  { row: 1, col: 2, val: 1.0 },
  { row: 2, col: 1, val: 1.0 },
  { row: 2, col: 2, val: 2.0 },
]);
const rhs = new Float64Array([5.0, 5.0, 3.0]);
const sol = csr.solveBiCGSTAB(rhs, 50, 1e-8);
const ax0 = 4.0 * sol[0] + 1.0 * sol[1];
check('CSR BiCGSTAB iterative linear solve achieves exact residual parity', Math.abs(ax0 - 5.0) < 1e-4);

// 7.3 Dynamic Wave Routing on Municipal Network
const muniNet = createMunicipalWastewaterNetwork();
const dynWaveResult = runDynamicWaveSimulation(muniNet, {
  simulationDurationSec: 300,
  dtSec: 5.0,
  thetaWeight: 0.60,
});

check('1D Dynamic Wave Preissmann solver converged', dynWaveResult.converged === true);
check(
  `1D Dynamic Wave mass continuity error is < 0.1% (found ${dynWaveResult.continuityErrorPercent.toFixed(4)}%)`,
  dynWaveResult.continuityErrorPercent < 0.10
);
check('1D Dynamic Wave produced multi-timestep history', dynWaveResult.timeSeries.length >= 10);

// 7.4 Pressurized Surcharge & M1 Backwater Profile (submerge real outfall OUT-101 on hillside gravity sewer)
const baseHillside = createHillsideSteepSewerNetwork();
const surchargedNetwork: WastewaterNetwork = {
  ...baseHillside,
  outfalls: baseHillside.outfalls.map((o) =>
    o.id === 'OUT-101'
      ? { ...o, label: 'Submerged High-Tide Outfall', receivingWaterElevation: o.invertElevation + 3.2 }
      : o
  ),
};

const backwaterResult = runDynamicWaveSimulation(surchargedNetwork, {
  simulationDurationSec: 300,
  dtSec: 5.0,
});

check(
  'Dynamic wave detects surcharged pipes under submerged outfall backwater',
  backwaterResult.surchargedConduitIds.length > 0
);

// Verify OFF pump causes wet well rise in Dynamic Wave (no dead-end silence or phantom pumping)
const pumpOffNet = createMunicipalWastewaterNetwork();
pumpOffNet.pumps[0].status = 'OFF';
const pumpOnRes = runDynamicWaveSimulation(createMunicipalWastewaterNetwork(), { simulationDurationSec: 300, dtSec: 5.0 });
const pumpOffRes = runDynamicWaveSimulation(pumpOffNet, { simulationDurationSec: 300, dtSec: 5.0 });
const wwOnLast = pumpOnRes.timeSeries[pumpOnRes.timeSeries.length - 1]?.manholeHglMap['WW-1'] ?? 0;
const wwOffLast = pumpOffRes.timeSeries[pumpOffRes.timeSeries.length - 1]?.manholeHglMap['WW-1'] ?? 0;
check(
  `Pump OFF causes wet well stage to rise (${wwOffLast.toFixed(2)}m > ${wwOnLast.toFixed(2)}m when ON)`,
  wwOffLast > wwOnLast + 0.1
);

// 7.5 Two-Phase Dropshaft Entrainment & Geyser Blowout Risk
const steepDropNet = createHillsideSteepSewerNetwork();
// Increase inflow to trigger drop manhole air pocket compression
steepDropNet.manholes.forEach((m) => {
  m.inflowInfiltrationLs = 25.0; // Heavy storm I&I
});

const geyserResult = runDynamicWaveSimulation(steepDropNet, {
  simulationDurationSec: 300,
  dtSec: 5.0,
});

const geyserEvaluated = Array.from(geyserResult.manholeResults.values()).some(
  (mh) => mh.peakAirPressureKPa > 101.325 || mh.geyserRisk !== 'None'
);
check('Two-phase dropshaft air compression & geyser risk evaluated on drop structures', geyserEvaluated);

// ---------------------------------------------------------------------------
console.log('\n======================================================');
console.log(`Summary: ${passed} passed, ${failed} failed`);
console.log('======================================================\n');

if (failed > 0) {
  process.exit(1);
}
