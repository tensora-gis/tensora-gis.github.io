/**
 * Global River Search, OSM Overpass Stitching & Origin-to-Disposure Verification Suite
 */

import {
  searchGlobalRivers,
  buildRealWorldRiverReach,
  detectFullRiverFromOriginToDisposure,
  stitchOsmSegmentsToMainstem,
  FAMOUS_GLOBAL_RIVERS,
} from '../src/river/data/globalRiverSearchService';

console.log('--- RUNNING GLOBAL RIVER SEARCH & ORIGIN-TO-DISPOSURE SELF-TEST ---');

async function run() {
  // 1. All 30 Curated Global Rivers Indexed
  console.log(`✓ Loaded ${FAMOUS_GLOBAL_RIVERS.length} curated major world rivers`);
  if (FAMOUS_GLOBAL_RIVERS.length !== 30) {
    throw new Error(`Expected 30 curated global rivers, got ${FAMOUS_GLOBAL_RIVERS.length}`);
  }

  // 2. Unit test unordered OSM segment stitching into a continuous mainstem
  const unorderedSegments = [
    [{ lat: 47.02, lng: 8.02 }, { lat: 47.03, lng: 8.03 }],
    [{ lat: 47.01, lng: 8.01 }, { lat: 47.00, lng: 8.00 }], // reversed upstream piece!
    [{ lat: 47.01, lng: 8.01 }, { lat: 47.02, lng: 8.02 }],
  ];
  const stitched = stitchOsmSegmentsToMainstem(unorderedSegments, 47.015, 8.015);
  if (stitched.length < 4 || stitched[0].lat !== 47.00 || stitched[stitched.length - 1].lat !== 47.03) {
    throw new Error(`OSM mainstem stitching failed: endpoints ${JSON.stringify(stitched[0])} -> ${JSON.stringify(stitched[stitched.length - 1])}`);
  }
  console.log(`✓ OSM mainstem segment stitcher reconstructed continuous ${stitched.length}-node chain`);

  // 3. Search local query
  const amazonResults = await searchGlobalRivers('Amazon');
  console.log(`✓ Searched "Amazon" -> Found ${amazonResults.length} matches. Top: ${amazonResults[0].name} (${amazonResults[0].country})`);
  if (amazonResults.length === 0 || !amazonResults[0].name.includes('Amazon')) {
    throw new Error('Amazon river search failed');
  }

  // 4. Full curated detection near river mouth (Hook of Holland -> Full Rhine Alps to North Sea)
  const mouthDetection = await detectFullRiverFromOriginToDisposure(51.97, 4.13);
  if (!mouthDetection.reach.name.includes('Rhine') || mouthDetection.sourceType !== 'curated-full' || mouthDetection.reach.reachLengthM < 900000) {
    throw new Error(`Mouth detection failed to resolve full Rhine: ${mouthDetection.reach.name} (${mouthDetection.reach.reachLengthM}m)`);
  }
  console.log(`✓ Full Origin-to-Disposure match from Rhine Disposure: "${mouthDetection.reach.name}" (${(mouthDetection.reach.reachLengthM / 1000).toFixed(0)} km, ${mouthDetection.originName} -> ${mouthDetection.disposureName})`);

  // 5. Real-World Reach Building with Copernicus DEM (Danube near Vienna)
  console.log('✓ Testing live Copernicus GLO-30 DEM terrain orientation for Danube River (Vienna)...');
  const realReach = await buildRealWorldRiverReach(
    'danube-live-vienna',
    'Danube River (Vienna Reach)',
    48.2082,
    16.3738,
    {
      reachLengthM: 4000,
      meanWidthM: 295,
      dischargeM3s: 1900,
    }
  );

  console.log(`✓ Built Live DEM Reach: "${realReach.name}", Stations: ${realReach.centerline.length}, Mean Width: ${realReach.meanWidthM} m`);
  console.log(`  - Upstream Bed Elev: ${realReach.centerline[0].bedElevationM?.toFixed(1)} m`);
  console.log(`  - Downstream Bed Elev: ${realReach.centerline[realReach.centerline.length - 1].bedElevationM?.toFixed(1)} m`);

  const upElev = realReach.centerline[0].bedElevationM!;
  const dnElev = realReach.centerline[realReach.centerline.length - 1].bedElevationM!;
  if (!Number.isFinite(upElev) || !Number.isFinite(dnElev) || upElev < dnElev) {
    throw new Error(`Invalid river bed profile: upstream (${upElev}) < downstream (${dnElev})`);
  }

  // 6. Live OpenStreetMap Overpass + Copernicus DEM Origin-to-Disposure detection for non-catalog river (Sabarmati River)
  console.log('✓ Testing live Overpass + Copernicus DEM full-course detection for Sabarmati River (23.0225, 72.5714)...');
  const sabarmati = await detectFullRiverFromOriginToDisposure(23.0225, 72.5714, {
    nameHint: 'Sabarmati River',
    preferLiveOsm: true,
  });
  const sUp = sabarmati.reach.centerline[0].bedElevationM!;
  const sDn = sabarmati.reach.centerline[sabarmati.reach.centerline.length - 1].bedElevationM!;
  if (
    sabarmati.sourceType !== 'osm-overpass-full' ||
    sabarmati.reach.reachLengthM < 200000 ||
    sabarmati.reach.centerline.length < 10 ||
    !Number.isFinite(sUp) ||
    !Number.isFinite(sDn) ||
    sUp <= sDn
  ) {
    throw new Error(`Sabarmati live Origin-to-Disposure detection invalid: source=${sabarmati.sourceType}, len=${sabarmati.reach.reachLengthM}m, elev=${sUp} -> ${sDn}`);
  }
  console.log(
    `✓ Live Overpass+DEM Detected: "${sabarmati.reach.name}" [${sabarmati.sourceType}], Length ${(sabarmati.reach.reachLengthM / 1000).toFixed(1)} km, Pts=${sabarmati.reach.centerline.length}, Elev=${sUp.toFixed(1)}m -> ${sDn.toFixed(1)}m`
  );

  console.log('✓ ALL GLOBAL RIVER ORIGIN-TO-DISPOSURE INGESTION TESTS PASSED!\n');
}

run().catch((err) => {
  console.error('Self-test error:', err);
  process.exit(1);
});
