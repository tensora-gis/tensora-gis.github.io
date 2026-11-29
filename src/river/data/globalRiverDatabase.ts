/**
 * Authoritative Global River Hydrodynamic & Geomorphological Database
 *
 * Comprehensive global catalog of 30 major world rivers across all six
 * inhabited continents, defined along their FULL COURSE from geographical
 * Origin (headwaters/spring/outlet) to Disposure (sea/ocean/delta mouth).
 *
 * Default meshing covers 100% of each full river course; users may shorten
 * or focus any sub-reach window via the Mesh Configuration modal.
 *
 * Synthesized from global hydrological & geodetic references:
 * - USGS / WWF HydroSHEDS & HydroRIVERS
 * - Copernicus GloFAS (Global Flood Awareness System)
 * - NASA SWOT (Surface Water and Ocean Topography) River Database
 * - GRDC (Global Runoff Data Centre - WMO)
 * - GRWL (Global River Width from Landsat - Allen & Pavelsky)
 * - Copernicus GLO-30 / SRTM 30m Global DEM
 */

import {
  RiverReachDefinition,
  RiverCenterlinePoint,
  CrossSectionStation,
  AccuracyTier,
  LicenseMetadata,
} from '../types/riverReach';
import { createDefaultEmpiricalStation, estimateBankfullDepthM } from '../geometry/empiricalSection';
import { SAMPLE_SWOT_OBSERVATIONS } from './swotRiverVolumeLoader';

export interface GlobalRiverEntry {
  id: string;
  name: string;
  reachName: string;
  originName?: string;
  disposureName?: string;
  continent: 'North America' | 'South America' | 'Europe' | 'Asia' | 'Africa' | 'Oceania';
  countries: string[];
  basin: string;
  strahlerOrder: number;
  catchmentAreaKm2: number;
  meanDischargeM3s: number;
  floodDischarge10yrM3s: number;
  floodDischarge100yrM3s: number;
  meanWidthM: number;
  averageSlope: number;
  manningN: number;
  d50Mm: number;
  swotWseM: number;
  swotSlopeMmPerKm: number;
  description: string;
  accuracyTier?: AccuracyTier;
  centerline: RiverCenterlinePoint[];
  bounds: [number, number, number, number]; // [minLat, minLng, maxLat, maxLng]
}

interface RawWaypoint {
  lat: number;
  lng: number;
  widthM: number;
  bedElevationM: number;
}

/**
 * Calculate Great-Circle distance in kilometers between two lat/lng points
 */
export function haversineDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371.0; // Earth radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180.0;
  const dLon = ((lon2 - lon1) * Math.PI) / 180.0;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180.0) *
      Math.cos((lat2 * Math.PI) / 180.0) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function buildFullCourseGeometry(
  pts: RawWaypoint[],
  padDeg = 0.08
): { centerline: RiverCenterlinePoint[]; bounds: [number, number, number, number] } {
  const centerline: RiverCenterlinePoint[] = [];
  let cumM = 0;
  let minLat = 90;
  let maxLat = -90;
  let minLng = 180;
  let maxLng = -180;

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (i > 0) {
      cumM += haversineDistanceKm(pts[i - 1].lat, pts[i - 1].lng, p.lat, p.lng) * 1000.0;
    }
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;

    centerline.push({
      lat: p.lat,
      lng: p.lng,
      stationM: Math.round(cumM),
      widthM: p.widthM,
      bedElevationM: p.bedElevationM,
    });
  }

  return {
    centerline,
    bounds: [minLat - padDeg, minLng - padDeg, maxLat + padDeg, maxLng + padDeg],
  };
}

/**
 * Minimum distance (km) from a point to a river centerline polyline (checks all segments).
 */
function distancePointToPolylineKm(
  lat: number,
  lng: number,
  polyline: RiverCenterlinePoint[]
): number {
  if (polyline.length === 0) return Infinity;
  if (polyline.length === 1) return haversineDistanceKm(lat, lng, polyline[0].lat, polyline[0].lng);

  let minDistKm = Infinity;
  const cosRef = Math.max(0.15, Math.cos((lat * Math.PI) / 180.0));

  for (let i = 0; i < polyline.length - 1; i++) {
    const a = polyline[i];
    const b = polyline[i + 1];

    // Project (lat, lng) onto segment [a, b] in scaled equirectangular degrees
    const ax = a.lng * cosRef;
    const ay = a.lat;
    const bx = b.lng * cosRef;
    const by = b.lat;
    const px = lng * cosRef;
    const py = lat;

    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    let t = 0;
    if (lenSq > 1e-12) {
      t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
    }

    const projLat = a.lat + t * (b.lat - a.lat);
    const projLng = a.lng + t * (b.lng - a.lng);
    const dKm = haversineDistanceKm(lat, lng, projLat, projLng);
    if (dKm < minDistKm) minDistKm = dKm;
  }

  return minDistKm;
}

/**
 * 30 Major Global Rivers — Full Origin-to-Disposure Courses
 */
export const GLOBAL_RIVER_DATABASE: GlobalRiverEntry[] = [
  // ==========================================
  // NORTH AMERICA
  // ==========================================
  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 47.239, lng: -95.207, widthM: 18, bedElevationM: 449.0 },  // Lake Itasca Origin, MN
      { lat: 47.473, lng: -94.880, widthM: 42, bedElevationM: 408.0 },  // Bemidji
      { lat: 47.237, lng: -93.530, widthM: 65, bedElevationM: 386.0 },  // Grand Rapids
      { lat: 46.358, lng: -94.201, widthM: 110, bedElevationM: 355.0 }, // Brainerd
      { lat: 45.560, lng: -94.155, widthM: 165, bedElevationM: 305.0 }, // St. Cloud
      { lat: 44.954, lng: -93.102, widthM: 280, bedElevationM: 212.0 }, // Minneapolis / St. Paul
      { lat: 43.813, lng: -91.262, widthM: 450, bedElevationM: 192.0 }, // La Crosse
      { lat: 42.501, lng: -90.665, widthM: 520, bedElevationM: 180.0 }, // Dubuque
      { lat: 41.523, lng: -90.578, widthM: 610, bedElevationM: 168.0 }, // Quad Cities
      { lat: 38.627, lng: -90.184, widthM: 760, bedElevationM: 120.0 }, // St. Louis
      { lat: 37.306, lng: -89.518, widthM: 820, bedElevationM: 95.0 },  // Cape Girardeau
      { lat: 36.982, lng: -89.142, widthM: 920, bedElevationM: 86.0 },  // Cairo (Ohio Confluence)
      { lat: 35.151, lng: -90.062, widthM: 880, bedElevationM: 51.5 },  // Memphis
      { lat: 34.529, lng: -90.583, widthM: 930, bedElevationM: 45.0 },  // Helena
      { lat: 33.409, lng: -91.139, widthM: 960, bedElevationM: 34.0 },  // Greenville
      { lat: 32.353, lng: -90.903, widthM: 990, bedElevationM: 21.0 },  // Vicksburg
      { lat: 31.560, lng: -91.410, widthM: 1020, bedElevationM: 13.0 }, // Natchez
      { lat: 30.451, lng: -91.192, widthM: 1050, bedElevationM: 4.0 },  // Baton Rouge
      { lat: 29.951, lng: -90.062, widthM: 1120, bedElevationM: 1.5 },  // New Orleans
      { lat: 29.152, lng: -89.253, widthM: 1500, bedElevationM: 0.0 },  // Head of Passes / Gulf of Mexico Disposure
    ]);
    return {
      id: 'reach-mississippi-memphis',
      name: 'Mississippi River',
      reachName: 'Lake Itasca to Gulf of Mexico (via Memphis)',
      originName: 'Lake Itasca, Minnesota',
      disposureName: 'Head of Passes, Gulf of Mexico',
      continent: 'North America' as const,
      countries: ['United States'],
      basin: 'Mississippi-Missouri River Basin',
      strahlerOrder: 10,
      catchmentAreaKm2: 2980000,
      meanDischargeM3s: 14500,
      floodDischarge10yrM3s: 38000,
      floodDischarge100yrM3s: 58000,
      meanWidthM: 880,
      averageSlope: 0.00014,
      manningN: 0.030,
      d50Mm: 0.35,
      swotWseM: 61.4,
      swotSlopeMmPerKm: 88,
      description: 'Full course of the Mississippi River from Lake Itasca headwaters through the Upper & Lower Alluvial Plains to the Gulf of Mexico Delta.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 40.470, lng: -105.822, widthM: 12, bedElevationM: 3090.0 }, // La Poudre Pass Origin, CO
      { lat: 40.105, lng: -105.940, widthM: 28, bedElevationM: 2440.0 }, // Granby
      { lat: 39.551, lng: -107.325, widthM: 48, bedElevationM: 1750.0 }, // Glenwood Springs
      { lat: 39.064, lng: -108.562, widthM: 75, bedElevationM: 1390.0 }, // Grand Junction
      { lat: 38.595, lng: -109.575, widthM: 95, bedElevationM: 1205.0 }, // Moab
      { lat: 36.937, lng: -111.484, widthM: 120, bedElevationM: 1100.0 }, // Glen Canyon / Page
      { lat: 36.865, lng: -111.586, widthM: 92, bedElevationM: 945.0 },   // Lees Ferry
      { lat: 36.098, lng: -112.095, widthM: 95, bedElevationM: 730.0 },   // Grand Canyon
      { lat: 36.016, lng: -114.738, widthM: 140, bedElevationM: 320.0 },  // Hoover Dam / Lake Mead
      { lat: 34.848, lng: -114.609, widthM: 155, bedElevationM: 140.0 },  // Needles
      { lat: 34.296, lng: -114.139, widthM: 150, bedElevationM: 110.0 },  // Parker Dam
      { lat: 32.725, lng: -114.624, widthM: 130, bedElevationM: 35.0 },   // Yuma
      { lat: 31.805, lng: -114.805, widthM: 320, bedElevationM: 0.0 },    // Gulf of California Delta Disposure
    ]);
    return {
      id: 'reach-colorado-canyon',
      name: 'Colorado River',
      reachName: 'La Poudre Pass to Gulf of California (via Grand Canyon)',
      originName: 'La Poudre Pass, Rocky Mountains, CO',
      disposureName: 'Colorado Delta, Gulf of California',
      continent: 'North America' as const,
      countries: ['United States', 'Mexico'],
      basin: 'Colorado River Basin',
      strahlerOrder: 8,
      catchmentAreaKm2: 640000,
      meanDischargeM3s: 450,
      floodDischarge10yrM3s: 1800,
      floodDischarge100yrM3s: 3200,
      meanWidthM: 95,
      averageSlope: 0.0014,
      manningN: 0.040,
      d50Mm: 45.0,
      swotWseM: 730.0,
      swotSlopeMmPerKm: 1480,
      description: 'Full course of the Colorado River from the Continental Divide through the Grand Canyon and Lower Basin to the Gulf of California.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 50.254, lng: -115.851, widthM: 40, bedElevationM: 808.0 },  // Columbia Lake Origin, BC
      { lat: 51.298, lng: -116.968, widthM: 110, bedElevationM: 780.0 }, // Golden, BC
      { lat: 50.998, lng: -118.210, widthM: 210, bedElevationM: 435.0 }, // Revelstoke
      { lat: 49.325, lng: -117.661, widthM: 280, bedElevationM: 415.0 }, // Castlegar
      { lat: 47.956, lng: -118.982, widthM: 420, bedElevationM: 290.0 }, // Grand Coulee
      { lat: 47.423, lng: -120.305, widthM: 460, bedElevationM: 185.0 }, // Wenatchee
      { lat: 46.224, lng: -119.105, widthM: 540, bedElevationM: 105.0 }, // Tri-Cities (Snake Conf)
      { lat: 45.601, lng: -121.178, widthM: 610, bedElevationM: 24.0 },  // The Dalles
      { lat: 45.662, lng: -121.901, widthM: 650, bedElevationM: 15.8 },  // Cascade Locks / Bonneville
      { lat: 45.620, lng: -122.680, widthM: 850, bedElevationM: 3.0 },   // Portland / Vancouver
      { lat: 46.120, lng: -122.960, widthM: 1100, bedElevationM: 1.5 },  // Longview
      { lat: 46.240, lng: -124.050, widthM: 3200, bedElevationM: 0.0 },  // Astoria / Pacific Ocean Disposure
    ]);
    return {
      id: 'reach-columbia-bonneville',
      name: 'Columbia River',
      reachName: 'Columbia Lake to Pacific Ocean (via Bonneville)',
      originName: 'Columbia Lake, British Columbia',
      disposureName: 'Astoria Estuary, Pacific Ocean',
      continent: 'North America' as const,
      countries: ['Canada', 'United States'],
      basin: 'Columbia River Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 668000,
      meanDischargeM3s: 7500,
      floodDischarge10yrM3s: 16500,
      floodDischarge100yrM3s: 24000,
      meanWidthM: 650,
      averageSlope: 0.00042,
      manningN: 0.032,
      d50Mm: 12.0,
      swotWseM: 22.8,
      swotSlopeMmPerKm: 240,
      description: 'Full course of the Columbia River from the Canadian Rockies through Grand Coulee and the Columbia Gorge to the Pacific Ocean.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 44.221, lng: -76.480, widthM: 950, bedElevationM: 74.0 },  // Lake Ontario Outlet / Kingston Origin
      { lat: 44.589, lng: -75.685, widthM: 1100, bedElevationM: 72.0 }, // Brockville
      { lat: 45.012, lng: -74.730, widthM: 1050, bedElevationM: 46.0 }, // Cornwall
      { lat: 45.509, lng: -73.538, widthM: 1200, bedElevationM: 12.2 }, // Montreal Seaway
      { lat: 46.042, lng: -73.116, widthM: 1450, bedElevationM: 6.0 },  // Sorel-Tracy
      { lat: 46.343, lng: -72.542, widthM: 1650, bedElevationM: 4.0 },  // Trois-Rivières
      { lat: 46.814, lng: -71.202, widthM: 1250, bedElevationM: 1.5 },  // Québec City Narrows
      { lat: 48.143, lng: -69.717, widthM: 5000, bedElevationM: 0.2 },  // Tadoussac (Saguenay)
      { lat: 49.205, lng: -68.140, widthM: 8000, bedElevationM: 0.0 },  // Baie-Comeau
      { lat: 49.900, lng: -64.500, widthM: 12000, bedElevationM: 0.0 }, // Gulf of St. Lawrence Disposure
    ]);
    return {
      id: 'reach-stlawrence-montreal',
      name: 'St. Lawrence River',
      reachName: 'Lake Ontario to Gulf of St. Lawrence (via Montreal)',
      originName: 'Kingston / Lake Ontario Outlet',
      disposureName: 'Gulf of St. Lawrence',
      continent: 'North America' as const,
      countries: ['Canada', 'United States'],
      basin: 'Great Lakes - St. Lawrence Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 1344000,
      meanDischargeM3s: 10200,
      floodDischarge10yrM3s: 13800,
      floodDischarge100yrM3s: 16200,
      meanWidthM: 1200,
      averageSlope: 0.00007,
      manningN: 0.026,
      d50Mm: 8.0,
      swotWseM: 18.2,
      swotSlopeMmPerKm: 110,
      description: 'Full course of the St. Lawrence Seaway connecting Lake Ontario through Montreal and Québec City to the Gulf of St. Lawrence.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 44.104, lng: -73.934, widthM: 12, bedElevationM: 1315.0 },  // Lake Tear of the Clouds Origin, Adirondacks
      { lat: 43.972, lng: -74.142, widthM: 32, bedElevationM: 470.0 },   // Newcomb
      { lat: 43.698, lng: -73.982, widthM: 55, bedElevationM: 300.0 },   // North Creek
      { lat: 43.309, lng: -73.644, widthM: 95, bedElevationM: 85.0 },    // Glens Falls
      { lat: 42.752, lng: -73.685, widthM: 210, bedElevationM: 4.5 },    // Troy Dam (Mohawk Conf)
      { lat: 42.651, lng: -73.748, widthM: 320, bedElevationM: 1.5 },    // Albany
      { lat: 41.706, lng: -73.939, widthM: 680, bedElevationM: 0.8 },    // Poughkeepsie
      { lat: 41.391, lng: -73.954, widthM: 580, bedElevationM: 0.4 },    // West Point Narrows
      { lat: 40.735, lng: -74.015, widthM: 1100, bedElevationM: -5.0 },  // New York Harbor
      { lat: 40.550, lng: -74.035, widthM: 2000, bedElevationM: -10.0 }, // Lower NY Bay / Atlantic Disposure
    ]);
    return {
      id: 'reach-hudson-nyc',
      name: 'Hudson River',
      reachName: 'Adirondacks to New York Bay (Full Course)',
      originName: 'Lake Tear of the Clouds, NY',
      disposureName: 'Upper/Lower New York Bay, Atlantic Ocean',
      continent: 'North America' as const,
      countries: ['United States'],
      basin: 'Hudson River Basin',
      strahlerOrder: 7,
      catchmentAreaKm2: 34600,
      meanDischargeM3s: 620,
      floodDischarge10yrM3s: 3100,
      floodDischarge100yrM3s: 5200,
      meanWidthM: 1100,
      averageSlope: 0.0026,
      manningN: 0.028,
      d50Mm: 0.4,
      swotWseM: 1.5,
      swotSlopeMmPerKm: 35,
      description: 'Full course of the Hudson River from its Adirondack high-peaks source to New York Harbor and the Atlantic Bight.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 59.830, lng: -134.180, widthM: 35, bedElevationM: 670.0 },  // Tagish / Atlin Origin
      { lat: 60.721, lng: -135.056, widthM: 90, bedElevationM: 640.0 },  // Whitehorse
      { lat: 62.089, lng: -136.283, widthM: 160, bedElevationM: 520.0 }, // Carmacks
      { lat: 64.060, lng: -139.438, widthM: 280, bedElevationM: 315.0 }, // Dawson City
      { lat: 64.788, lng: -141.200, widthM: 340, bedElevationM: 260.0 }, // Eagle, AK
      { lat: 66.565, lng: -145.274, widthM: 420, bedElevationM: 128.0 }, // Yukon Flats / Fort Yukon
      { lat: 66.005, lng: -149.102, widthM: 520, bedElevationM: 95.0 },  // Stevens Village
      { lat: 65.171, lng: -152.078, widthM: 640, bedElevationM: 65.0 },  // Tanana
      { lat: 64.733, lng: -156.925, widthM: 760, bedElevationM: 36.0 },  // Galena
      { lat: 62.199, lng: -159.772, widthM: 880, bedElevationM: 15.0 },  // Holy Cross
      { lat: 62.053, lng: -163.175, widthM: 1050, bedElevationM: 4.0 },  // St. Mary's
      { lat: 62.650, lng: -164.850, widthM: 2400, bedElevationM: 0.0 },  // Yukon-Kuskokwim Delta / Bering Sea Disposure
    ]);
    return {
      id: 'reach-yukon-flats',
      name: 'Yukon River',
      reachName: 'Tagish Headwaters to Bering Sea (via Yukon Flats)',
      originName: 'Tagish / Atlin Headwaters, BC/YT',
      disposureName: 'Yukon Delta, Bering Sea',
      continent: 'North America' as const,
      countries: ['Canada', 'United States'],
      basin: 'Yukon River Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 854000,
      meanDischargeM3s: 6430,
      floodDischarge10yrM3s: 18500,
      floodDischarge100yrM3s: 26000,
      meanWidthM: 420,
      averageSlope: 0.00023,
      manningN: 0.032,
      d50Mm: 1.8,
      swotWseM: 142.0,
      swotSlopeMmPerKm: 125,
      description: 'Full subarctic course of the Yukon River spanning Yukon Territory and Alaska from Tagish Lake to the Bering Sea.',
      ...geo,
    };
  })(),

  // ==========================================
  // SOUTH AMERICA
  // ==========================================
  (() => {
    const geo = buildFullCourseGeometry([
      { lat: -15.518, lng: -71.690, widthM: 15, bedElevationM: 5050.0 }, // Apurímac Headwaters Origin, Peruvian Andes
      { lat: -13.600, lng: -72.880, widthM: 65, bedElevationM: 2250.0 }, // Abancay Canyon
      { lat: -10.700, lng: -73.760, widthM: 240, bedElevationM: 260.0 }, // Atalaya (Ucayali)
      { lat: -3.743, lng: -73.242, widthM: 1100, bedElevationM: 102.0 }, // Iquitos (Marañón-Ucayali Conf)
      { lat: -4.220, lng: -69.942, widthM: 1650, bedElevationM: 72.0 },  // Tabatinga / Leticia
      { lat: -3.350, lng: -64.710, widthM: 2200, bedElevationM: 35.0 },  // Tefé
      { lat: -4.085, lng: -63.141, widthM: 2450, bedElevationM: 24.0 },  // Coari
      { lat: -3.132, lng: -59.982, widthM: 3200, bedElevationM: 12.0 },  // Manaus (Meeting of Waters)
      { lat: -2.628, lng: -56.736, widthM: 2800, bedElevationM: 4.5 },   // Parintins
      { lat: -1.916, lng: -55.518, widthM: 2300, bedElevationM: 2.8 },   // Óbidos Narrows
      { lat: -2.419, lng: -54.710, widthM: 3800, bedElevationM: 1.5 },   // Santarém
      { lat: 0.035, lng: -51.050, widthM: 8000, bedElevationM: 0.4 },    // Macapá
      { lat: 0.120, lng: -49.500, widthM: 15000, bedElevationM: 0.0 },   // Atlantic Ocean Delta Disposure
    ]);
    return {
      id: 'reach-amazon-obidos',
      name: 'Amazon River',
      reachName: 'Peruvian Andes to Atlantic Ocean (via Óbidos)',
      originName: 'Apurímac Headwaters, Nevado Mismi, Peru',
      disposureName: 'Amazon Estuary, Atlantic Ocean',
      continent: 'South America' as const,
      countries: ['Peru', 'Colombia', 'Brazil'],
      basin: 'Amazon Basin',
      strahlerOrder: 10,
      catchmentAreaKm2: 7050000,
      meanDischargeM3s: 210000,
      floodDischarge10yrM3s: 255000,
      floodDischarge100yrM3s: 295000,
      meanWidthM: 2300,
      averageSlope: 0.0008,
      manningN: 0.035,
      d50Mm: 0.25,
      swotWseM: 14.8,
      swotSlopeMmPerKm: 22,
      description: 'Full continental course of the Amazon River from the Peruvian Andes across Brazil to the Atlantic Ocean.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: -20.085, lng: -51.000, widthM: 450, bedElevationM: 325.0 }, // Paranaíba-Grande Confluence Origin, Brazil
      { lat: -20.425, lng: -51.350, widthM: 680, bedElevationM: 315.0 }, // Ilha Solteira
      { lat: -22.520, lng: -53.030, widthM: 920, bedElevationM: 235.0 }, // Porto Primavera
      { lat: -25.408, lng: -54.588, widthM: 720, bedElevationM: 105.0 }, // Itaipu / Triple Frontier
      { lat: -27.362, lng: -55.895, widthM: 1150, bedElevationM: 76.0 }, // Posadas
      { lat: -27.460, lng: -58.840, widthM: 1450, bedElevationM: 48.0 }, // Corrientes (Paraguay Conf)
      { lat: -31.653, lng: -60.690, widthM: 1380, bedElevationM: 14.0 }, // Santa Fe / Paraná
      { lat: -32.944, lng: -60.631, widthM: 1400, bedElevationM: 4.5 },  // Rosario
      { lat: -34.280, lng: -58.320, widthM: 2800, bedElevationM: 0.0 },  // Paraná Delta / Río de la Plata Disposure
    ]);
    return {
      id: 'reach-parana-rosario',
      name: 'Paraná River',
      reachName: 'Paranaíba-Grande Confluence to Río de la Plata',
      originName: 'Paranaíba-Grande Confluence, Brazil',
      disposureName: 'Paraná Delta, Río de la Plata',
      continent: 'South America' as const,
      countries: ['Brazil', 'Paraguay', 'Argentina'],
      basin: 'Río de la Plata Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 2582000,
      meanDischargeM3s: 17300,
      floodDischarge10yrM3s: 36000,
      floodDischarge100yrM3s: 52000,
      meanWidthM: 1400,
      averageSlope: 0.00014,
      manningN: 0.028,
      d50Mm: 0.3,
      swotWseM: 8.5,
      swotSlopeMmPerKm: 42,
      description: 'Full mainstem course of the Paraná River through Itaipu, Corrientes, and Rosario into the Río de la Plata.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 2.318, lng: -63.363, widthM: 20, bedElevationM: 1047.0 },  // Cerro Delgado Chalbaud Origin, Venezuela
      { lat: 3.172, lng: -65.545, widthM: 120, bedElevationM: 125.0 },  // La Esmeralda
      { lat: 4.045, lng: -67.702, widthM: 280, bedElevationM: 62.0 },   // San Fernando de Atabapo
      { lat: 5.663, lng: -67.624, widthM: 420, bedElevationM: 46.0 },   // Puerto Ayacucho
      { lat: 7.625, lng: -66.161, widthM: 760, bedElevationM: 22.0 },   // Caicara del Orinoco
      { lat: 8.148, lng: -63.545, widthM: 820, bedElevationM: 11.5 },   // Ciudad Bolívar Narrows
      { lat: 8.370, lng: -62.640, widthM: 1350, bedElevationM: 5.0 },   // Ciudad Guayana (Caroní Conf)
      { lat: 9.060, lng: -62.050, widthM: 1900, bedElevationM: 1.5 },   // Tucupita
      { lat: 8.650, lng: -60.580, widthM: 4500, bedElevationM: 0.0 },   // Boca Grande / Atlantic Ocean Disposure
    ]);
    return {
      id: 'reach-orinoco-bolivar',
      name: 'Orinoco River',
      reachName: 'Parima Mountains to Atlantic Ocean Delta',
      originName: 'Cerro Delgado Chalbaud, Venezuela',
      disposureName: 'Orinoco Delta, Atlantic Ocean',
      continent: 'South America' as const,
      countries: ['Venezuela', 'Colombia'],
      basin: 'Orinoco Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 989000,
      meanDischargeM3s: 36000,
      floodDischarge10yrM3s: 62000,
      floodDischarge100yrM3s: 78000,
      meanWidthM: 820,
      averageSlope: 0.0005,
      manningN: 0.032,
      d50Mm: 0.4,
      swotWseM: 18.0,
      swotSlopeMmPerKm: 55,
      description: 'Full arc of the Orinoco River from the Guiana Shield headwaters to the Atlantic Ocean.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 1.923, lng: -76.588, widthM: 18, bedElevationM: 3685.0 },  // Laguna de la Magdalena Origin, Andes
      { lat: 2.927, lng: -75.291, widthM: 120, bedElevationM: 435.0 },  // Neiva
      { lat: 4.302, lng: -74.808, widthM: 185, bedElevationM: 275.0 },  // Girardot
      { lat: 5.209, lng: -74.736, widthM: 240, bedElevationM: 215.0 },  // Honda
      { lat: 7.065, lng: -73.861, widthM: 480, bedElevationM: 68.0 },   // Barrancabermeja
      { lat: 9.242, lng: -74.754, widthM: 760, bedElevationM: 14.0 },   // Magangué
      { lat: 10.251, lng: -74.914, widthM: 880, bedElevationM: 4.5 },   // Calamar
      { lat: 11.105, lng: -74.852, widthM: 1050, bedElevationM: 0.0 },  // Bocas de Ceniza / Caribbean Sea Disposure
    ]);
    return {
      id: 'reach-magdalena-barranquilla',
      name: 'Magdalena River',
      reachName: 'Colombian Andes to Caribbean Sea (Full Course)',
      originName: 'Laguna de la Magdalena, Páramo de las Papas',
      disposureName: 'Bocas de Ceniza, Caribbean Sea',
      continent: 'South America' as const,
      countries: ['Colombia'],
      basin: 'Magdalena-Cauca Basin',
      strahlerOrder: 8,
      catchmentAreaKm2: 257438,
      meanDischargeM3s: 7200,
      floodDischarge10yrM3s: 13500,
      floodDischarge100yrM3s: 18200,
      meanWidthM: 1050,
      averageSlope: 0.0024,
      manningN: 0.031,
      d50Mm: 0.35,
      swotWseM: 4.2,
      swotSlopeMmPerKm: 80,
      description: 'Full northward course of the Magdalena River through Colombia from the high Andes to Bocas de Ceniza.',
      ...geo,
    };
  })(),

  // ==========================================
  // EUROPE
  // ==========================================
  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 46.632, lng: 8.672, widthM: 14, bedElevationM: 2345.0 }, // Tomasee (Vorderrhein Origin), Swiss Alps
      { lat: 46.773, lng: 9.205, widthM: 32, bedElevationM: 695.0 },  // Ilanz
      { lat: 46.856, lng: 9.520, widthM: 48, bedElevationM: 560.0 },  // Chur
      { lat: 47.498, lng: 9.720, widthM: 140, bedElevationM: 395.0 }, // Lake Constance Inlet / Bregenz
      { lat: 47.685, lng: 8.615, widthM: 160, bedElevationM: 360.0 }, // Schaffhausen (Rhine Falls)
      { lat: 47.561, lng: 7.591, widthM: 200, bedElevationM: 242.5 }, // Basel
      { lat: 48.580, lng: 7.800, widthM: 235, bedElevationM: 134.0 }, // Strasbourg / Kehl
      { lat: 49.020, lng: 8.308, widthM: 255, bedElevationM: 98.0 },  // Karlsruhe
      { lat: 50.002, lng: 8.280, widthM: 310, bedElevationM: 79.0 },  // Mainz
      { lat: 50.358, lng: 7.602, widthM: 340, bedElevationM: 58.0 },  // Koblenz (Moselle Conf)
      { lat: 50.938, lng: 6.968, widthM: 360, bedElevationM: 36.0 },  // Cologne
      { lat: 51.442, lng: 6.725, widthM: 380, bedElevationM: 22.0 },  // Duisburg (Ruhr)
      { lat: 51.855, lng: 5.862, widthM: 440, bedElevationM: 8.0 },   // Arnhem / Nijmegen
      { lat: 51.902, lng: 4.480, widthM: 600, bedElevationM: 0.5 },   // Rotterdam
      { lat: 51.978, lng: 4.105, widthM: 900, bedElevationM: 0.0 },   // Hook of Holland / North Sea Disposure
    ]);
    return {
      id: 'reach-rhine-basel',
      name: 'Rhine River',
      reachName: 'Swiss Alps to North Sea (via Basel)',
      originName: 'Tomasee, Swiss Alps',
      disposureName: 'Hook of Holland, North Sea',
      continent: 'Europe' as const,
      countries: ['Switzerland', 'Germany', 'France', 'Netherlands'],
      basin: 'Rhine River Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 185000,
      meanDischargeM3s: 1050,
      floodDischarge10yrM3s: 4200,
      floodDischarge100yrM3s: 5700,
      meanWidthM: 200,
      averageSlope: 0.0019,
      manningN: 0.028,
      d50Mm: 18.0,
      swotWseM: 247.0,
      swotSlopeMmPerKm: 820,
      description: 'Full Alpine-to-Delta course of the Rhine River from Lake Toma through Basel, the Rhine Gorge, and Rotterdam to the North Sea.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 47.952, lng: 8.504, widthM: 18, bedElevationM: 678.0 },  // Donaueschingen Origin, Black Forest
      { lat: 48.399, lng: 9.998, widthM: 75, bedElevationM: 465.0 },  // Ulm
      { lat: 49.019, lng: 12.102, widthM: 135, bedElevationM: 328.0 }, // Regensburg
      { lat: 48.574, lng: 13.471, widthM: 210, bedElevationM: 290.0 }, // Passau (Inn Conf)
      { lat: 48.308, lng: 14.286, widthM: 255, bedElevationM: 250.0 }, // Linz
      { lat: 48.402, lng: 15.535, widthM: 295, bedElevationM: 195.5 }, // Wachau Gorge (Krems)
      { lat: 48.232, lng: 16.410, widthM: 320, bedElevationM: 155.0 }, // Vienna
      { lat: 48.138, lng: 17.107, widthM: 350, bedElevationM: 132.0 }, // Bratislava
      { lat: 47.498, lng: 19.040, widthM: 420, bedElevationM: 96.0 },  // Budapest
      { lat: 45.350, lng: 19.010, widthM: 540, bedElevationM: 78.0 },  // Vukovar
      { lat: 44.821, lng: 20.449, widthM: 720, bedElevationM: 68.0 },  // Belgrade (Sava Conf)
      { lat: 44.671, lng: 22.521, widthM: 680, bedElevationM: 42.0 },  // Iron Gates Gorge
      { lat: 43.854, lng: 25.950, widthM: 820, bedElevationM: 15.0 },  // Ruse
      { lat: 45.272, lng: 27.981, widthM: 950, bedElevationM: 4.0 },   // Brăila
      { lat: 45.156, lng: 29.660, widthM: 1100, bedElevationM: 0.0 },  // Sulina / Black Sea Delta Disposure
    ]);
    return {
      id: 'reach-danube-wachau',
      name: 'Danube River',
      reachName: 'Black Forest to Black Sea Delta (via Wachau)',
      originName: 'Donaueschingen, Black Forest, Germany',
      disposureName: 'Danube Delta, Black Sea',
      continent: 'Europe' as const,
      countries: ['Germany', 'Austria', 'Slovakia', 'Hungary', 'Serbia', 'Romania', 'Ukraine'],
      basin: 'Danube River Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 801000,
      meanDischargeM3s: 1850,
      floodDischarge10yrM3s: 8200,
      floodDischarge100yrM3s: 11500,
      meanWidthM: 295,
      averageSlope: 0.00028,
      manningN: 0.030,
      d50Mm: 14.0,
      swotWseM: 200.5,
      swotSlopeMmPerKm: 410,
      description: 'Full trans-European course of the Danube River from Germany through Vienna, Budapest, and the Iron Gates to the Black Sea.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 51.694, lng: -2.030, widthM: 10, bedElevationM: 108.0 }, // Thames Head Origin, Gloucestershire
      { lat: 51.641, lng: -1.857, widthM: 18, bedElevationM: 80.0 },  // Cricklade
      { lat: 51.751, lng: -1.262, widthM: 38, bedElevationM: 54.0 },  // Oxford
      { lat: 51.460, lng: -0.972, widthM: 65, bedElevationM: 36.0 },  // Reading
      { lat: 51.483, lng: -0.606, widthM: 85, bedElevationM: 17.0 },  // Windsor
      { lat: 51.412, lng: -0.308, widthM: 110, bedElevationM: 5.0 },  // Kingston / Teddington Lock
      { lat: 51.505, lng: -0.075, widthM: 220, bedElevationM: -4.6 }, // London Bridge / Tideway
      { lat: 51.471, lng: 0.232, widthM: 580, bedElevationM: -5.5 },  // Dartford
      { lat: 51.495, lng: 0.720, widthM: 2200, bedElevationM: -6.5 }, // Thames Estuary / North Sea Disposure
    ]);
    return {
      id: 'reach-thames-london',
      name: 'Thames River',
      reachName: 'Cotswolds to North Sea Estuary (Full Course)',
      originName: 'Thames Head, Cotswolds, UK',
      disposureName: 'Nore Sand / North Sea Estuary',
      continent: 'Europe' as const,
      countries: ['United Kingdom'],
      basin: 'Thames Basin',
      strahlerOrder: 6,
      catchmentAreaKm2: 12935,
      meanDischargeM3s: 65,
      floodDischarge10yrM3s: 420,
      floodDischarge100yrM3s: 780,
      meanWidthM: 220,
      averageSlope: 0.0004,
      manningN: 0.026,
      d50Mm: 0.45,
      swotWseM: 4.8,
      swotSlopeMmPerKm: 55,
      description: 'Full course of the River Thames from Cotswold springs through Oxford and Central London to the North Sea estuary.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 47.486, lng: 4.717, widthM: 10, bedElevationM: 446.0 }, // Source-Seine Origin, Burgundy
      { lat: 48.297, lng: 4.078, widthM: 35, bedElevationM: 104.0 }, // Troyes
      { lat: 48.388, lng: 2.956, widthM: 75, bedElevationM: 46.0 },  // Montereau (Yonne Conf)
      { lat: 48.538, lng: 2.660, widthM: 105, bedElevationM: 36.0 }, // Melun
      { lat: 48.856, lng: 2.348, widthM: 145, bedElevationM: 25.0 }, // Paris
      { lat: 48.991, lng: 1.720, widthM: 185, bedElevationM: 16.0 }, // Mantes-la-Jolie
      { lat: 49.439, lng: 1.084, widthM: 260, bedElevationM: 4.0 },  // Rouen
      { lat: 49.440, lng: 0.105, widthM: 1800, bedElevationM: 0.0 }, // Le Havre / English Channel Disposure
    ]);
    return {
      id: 'reach-seine-paris',
      name: 'Seine River',
      reachName: 'Burgundy to English Channel (via Paris)',
      originName: 'Source-Seine, Plateau de Langres',
      disposureName: 'Baie de Seine, English Channel',
      continent: 'Europe' as const,
      countries: ['France'],
      basin: 'Seine-Normandy Basin',
      strahlerOrder: 7,
      catchmentAreaKm2: 78650,
      meanDischargeM3s: 280,
      floodDischarge10yrM3s: 1550,
      floodDischarge100yrM3s: 2450,
      meanWidthM: 145,
      averageSlope: 0.00075,
      manningN: 0.027,
      d50Mm: 0.8,
      swotWseM: 26.5,
      swotSlopeMmPerKm: 90,
      description: 'Full course of the Seine River from Burgundy through Troyes, Paris, and Rouen to the English Channel at Le Havre.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 44.701, lng: 7.095, widthM: 12, bedElevationM: 2020.0 }, // Pian del Re Origin, Monviso
      { lat: 45.060, lng: 7.700, widthM: 95, bedElevationM: 215.0 },  // Turin
      { lat: 45.061, lng: 9.698, widthM: 240, bedElevationM: 42.0 },  // Piacenza
      { lat: 45.125, lng: 10.015, widthM: 310, bedElevationM: 32.0 }, // Cremona
      { lat: 45.052, lng: 10.751, widthM: 350, bedElevationM: 18.0 }, // Borgoforte
      { lat: 44.918, lng: 11.615, widthM: 380, bedElevationM: 7.0 },  // Ferrara
      { lat: 44.960, lng: 12.545, widthM: 750, bedElevationM: 0.0 },  // Po Delta / Adriatic Sea Disposure
    ]);
    return {
      id: 'reach-po-ferrara',
      name: 'Po River',
      reachName: 'Cottian Alps to Adriatic Sea Delta (Full Course)',
      originName: 'Pian del Re, Monviso, Alps',
      disposureName: 'Po Delta, Adriatic Sea',
      continent: 'Europe' as const,
      countries: ['Italy'],
      basin: 'Po River Basin',
      strahlerOrder: 8,
      catchmentAreaKm2: 74000,
      meanDischargeM3s: 1540,
      floodDischarge10yrM3s: 7800,
      floodDischarge100yrM3s: 11500,
      meanWidthM: 380,
      averageSlope: 0.0038,
      manningN: 0.029,
      d50Mm: 0.35,
      swotWseM: 9.8,
      swotSlopeMmPerKm: 130,
      description: 'Full eastward course of the Po River across Northern Italy from Monviso to the Adriatic Sea.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 57.251, lng: 32.468, widthM: 15, bedElevationM: 228.0 }, // Volgoverkhovye Origin, Valdai Hills
      { lat: 56.262, lng: 34.328, widthM: 95, bedElevationM: 158.0 }, // Rzhev
      { lat: 56.858, lng: 35.910, widthM: 185, bedElevationM: 124.0 }, // Tver
      { lat: 58.048, lng: 38.842, widthM: 420, bedElevationM: 98.0 },  // Rybinsk
      { lat: 57.626, lng: 39.893, widthM: 580, bedElevationM: 82.0 },  // Yaroslavl
      { lat: 56.327, lng: 44.002, widthM: 780, bedElevationM: 62.0 },  // Nizhny Novgorod (Oka Conf)
      { lat: 55.792, lng: 49.062, widthM: 1150, bedElevationM: 48.0 }, // Kazan (Kama Conf)
      { lat: 53.200, lng: 50.080, widthM: 1250, bedElevationM: 25.0 }, // Samara Bend
      { lat: 51.533, lng: 46.058, widthM: 1350, bedElevationM: 12.0 }, // Saratov
      { lat: 48.708, lng: 44.525, widthM: 1450, bedElevationM: -12.0 }, // Volgograd
      { lat: 46.349, lng: 48.030, widthM: 1100, bedElevationM: -24.0 }, // Astrakhan
      { lat: 45.650, lng: 48.100, widthM: 2200, bedElevationM: -28.0 }, // Caspian Sea Delta Disposure
    ]);
    return {
      id: 'reach-volga-samara',
      name: 'Volga River',
      reachName: 'Valdai Hills to Caspian Sea Delta (Full Course)',
      originName: 'Volgoverkhovye, Valdai Hills',
      disposureName: 'Volga Delta, Caspian Sea (-28 m MSL)',
      continent: 'Europe' as const,
      countries: ['Russia'],
      basin: 'Volga-Caspian Basin',
      strahlerOrder: 10,
      catchmentAreaKm2: 1380000,
      meanDischargeM3s: 8060,
      floodDischarge10yrM3s: 28000,
      floodDischarge100yrM3s: 39000,
      meanWidthM: 1250,
      averageSlope: 0.00010,
      manningN: 0.025,
      d50Mm: 0.3,
      swotWseM: 28.0,
      swotSlopeMmPerKm: 45,
      description: 'Europe’s longest river, spanning its full course from the Valdai Hills through Nizhny Novgorod, Samara, and Volgograd to the Caspian Sea.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 50.771, lng: 15.539, widthM: 12, bedElevationM: 1386.0 }, // Krkonoše Mountains Origin, Czechia
      { lat: 50.041, lng: 15.776, widthM: 65, bedElevationM: 215.0 },  // Pardubice
      { lat: 50.351, lng: 14.474, widthM: 120, bedElevationM: 152.0 }, // Mělník (Vltava Conf)
      { lat: 50.661, lng: 14.041, widthM: 135, bedElevationM: 130.0 }, // Ústí nad Labem
      { lat: 51.055, lng: 13.745, widthM: 165, bedElevationM: 102.0 }, // Dresden
      { lat: 52.129, lng: 11.648, widthM: 220, bedElevationM: 42.0 },  // Magdeburg
      { lat: 52.992, lng: 11.751, widthM: 280, bedElevationM: 18.0 },  // Wittenberge
      { lat: 53.541, lng: 9.952, widthM: 480, bedElevationM: 2.5 },   // Hamburg
      { lat: 53.880, lng: 8.690, widthM: 2500, bedElevationM: 0.0 },  // Cuxhaven / North Sea Disposure
    ]);
    return {
      id: 'reach-elba-dresden',
      name: 'Elbe River',
      reachName: 'Krkonoše Mountains to North Sea (via Dresden)',
      originName: 'Krkonoše (Giant Mountains), Czechia',
      disposureName: 'Cuxhaven Estuary, North Sea',
      continent: 'Europe' as const,
      countries: ['Czechia', 'Germany'],
      basin: 'Elbe River Basin',
      strahlerOrder: 8,
      catchmentAreaKm2: 148268,
      meanDischargeM3s: 711,
      floodDischarge10yrM3s: 2800,
      floodDischarge100yrM3s: 4500,
      meanWidthM: 165,
      averageSlope: 0.0014,
      manningN: 0.030,
      d50Mm: 3.5,
      swotWseM: 104.5,
      swotSlopeMmPerKm: 280,
      description: 'Full course of the Elbe River from northern Czechia through Dresden, Magdeburg, and Hamburg to Cuxhaven on the North Sea.',
      ...geo,
    };
  })(),

  // ==========================================
  // ASIA
  // ==========================================
  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 33.430, lng: 91.170, widthM: 25, bedElevationM: 5040.0 },  // Jianggendiru Glacier Origin, Tanggula Mtns
      { lat: 32.990, lng: 97.230, widthM: 110, bedElevationM: 3550.0 }, // Yushu
      { lat: 26.870, lng: 99.960, widthM: 210, bedElevationM: 1820.0 }, // Shigu (First Bend)
      { lat: 26.582, lng: 101.715, widthM: 320, bedElevationM: 980.0 }, // Panzhihua
      { lat: 28.765, lng: 104.643, widthM: 540, bedElevationM: 260.0 }, // Yibin (Min Conf)
      { lat: 29.563, lng: 106.582, widthM: 760, bedElevationM: 165.0 }, // Chongqing
      { lat: 30.760, lng: 111.180, widthM: 1100, bedElevationM: 45.0 }, // Three Gorges / Yichang
      { lat: 30.584, lng: 114.298, widthM: 1450, bedElevationM: 18.0 }, // Wuhan (Han Conf)
      { lat: 29.718, lng: 115.992, widthM: 1650, bedElevationM: 11.0 }, // Jiujiang
      { lat: 32.090, lng: 118.730, widthM: 2100, bedElevationM: 4.0 },  // Nanjing
      { lat: 31.380, lng: 121.950, widthM: 8000, bedElevationM: 0.0 },  // Shanghai / East China Sea Disposure
    ]);
    return {
      id: 'reach-yangtze-threegorges',
      name: 'Yangtze River (Chang Jiang)',
      reachName: 'Tibetan Plateau to East China Sea (Full Course)',
      originName: 'Tanggula Mountains, Qinghai',
      disposureName: 'Shanghai Estuary, East China Sea',
      continent: 'Asia' as const,
      countries: ['China'],
      basin: 'Yangtze Basin',
      strahlerOrder: 10,
      catchmentAreaKm2: 1808500,
      meanDischargeM3s: 30140,
      floodDischarge10yrM3s: 58000,
      floodDischarge100yrM3s: 76000,
      meanWidthM: 1100,
      averageSlope: 0.0009,
      manningN: 0.032,
      d50Mm: 0.5,
      swotWseM: 68.4,
      swotSlopeMmPerKm: 110,
      description: 'Full course of Asia’s longest river from the Tanggula glaciers through Chongqing, the Three Gorges, Wuhan, and Nanjing to the East China Sea.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 35.020, lng: 96.330, widthM: 20, bedElevationM: 4500.0 },  // Bayan Har Mountains Origin, Qinghai
      { lat: 36.062, lng: 103.834, widthM: 190, bedElevationM: 1510.0 }, // Lanzhou
      { lat: 38.485, lng: 106.380, widthM: 340, bedElevationM: 1105.0 }, // Yinchuan
      { lat: 40.580, lng: 109.840, widthM: 410, bedElevationM: 990.0 },  // Baotou (Ordos Loop)
      { lat: 34.614, lng: 110.292, widthM: 480, bedElevationM: 320.0 },  // Tongguan (Wei Conf)
      { lat: 34.920, lng: 113.640, widthM: 750, bedElevationM: 88.0 },   // Zhengzhou / Huayuankou
      { lat: 36.731, lng: 117.002, widthM: 520, bedElevationM: 22.0 },   // Jinan
      { lat: 37.760, lng: 119.220, widthM: 1200, bedElevationM: 0.0 },   // Bohai Sea Delta Disposure
    ]);
    return {
      id: 'reach-yellow-zhengzhou',
      name: 'Yellow River (Huang He)',
      reachName: 'Bayan Har Mountains to Bohai Sea (Full Course)',
      originName: 'Bayan Har Mountains, Qinghai',
      disposureName: 'Yellow River Delta, Bohai Sea',
      continent: 'Asia' as const,
      countries: ['China'],
      basin: 'Yellow River Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 752000,
      meanDischargeM3s: 2571,
      floodDischarge10yrM3s: 11000,
      floodDischarge100yrM3s: 22000,
      meanWidthM: 750,
      averageSlope: 0.0010,
      manningN: 0.025,
      d50Mm: 0.06,
      swotWseM: 94.2,
      swotSlopeMmPerKm: 195,
      description: 'Full course of the Yellow River from the Qinghai-Tibet Plateau around the Ordos Loop and North China Plain to the Bohai Sea.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 30.928, lng: 79.080, widthM: 25, bedElevationM: 3890.0 },  // Gaumukh / Gangotri Origin, Uttarakhand
      { lat: 30.145, lng: 78.598, widthM: 85, bedElevationM: 465.0 },   // Devprayag
      { lat: 29.946, lng: 78.170, widthM: 210, bedElevationM: 290.0 },  // Haridwar
      { lat: 26.472, lng: 80.365, widthM: 620, bedElevationM: 118.0 },  // Kanpur
      { lat: 25.430, lng: 81.884, widthM: 840, bedElevationM: 74.0 },   // Prayagraj (Yamuna Sangam)
      { lat: 25.311, lng: 83.020, widthM: 780, bedElevationM: 62.0 },   // Varanasi
      { lat: 25.615, lng: 85.178, widthM: 1100, bedElevationM: 47.0 },  // Patna (Gandak / Son)
      { lat: 24.802, lng: 87.921, widthM: 1450, bedElevationM: 21.0 },  // Farakka Barrage
      { lat: 24.362, lng: 88.602, widthM: 1600, bedElevationM: 14.0 },  // Rajshahi (Padma)
      { lat: 23.225, lng: 90.645, widthM: 2400, bedElevationM: 3.0 },   // Chandpur (Meghna Conf)
      { lat: 21.850, lng: 90.450, widthM: 6500, bedElevationM: 0.0 },   // Sunderbans / Bay of Bengal Disposure
    ]);
    return {
      id: 'reach-ganges-patna',
      name: 'Ganges River',
      reachName: 'Gangotri Himalayas to Bay of Bengal (via Patna)',
      originName: 'Gaumukh (Gangotri Glacier), Himalayas',
      disposureName: 'Sunderbans Estuary, Bay of Bengal',
      continent: 'Asia' as const,
      countries: ['India', 'Bangladesh'],
      basin: 'Ganges-Brahmaputra-Meghna Basin',
      strahlerOrder: 10,
      catchmentAreaKm2: 1080000,
      meanDischargeM3s: 12000,
      floodDischarge10yrM3s: 45000,
      floodDischarge100yrM3s: 68000,
      meanWidthM: 1100,
      averageSlope: 0.0015,
      manningN: 0.033,
      d50Mm: 0.22,
      swotWseM: 52.8,
      swotSlopeMmPerKm: 92,
      description: 'Full Himalayan-to-Delta course of the Ganges River from Gangotri through Haridwar, Varanasi, Patna, and Padma to the Bay of Bengal.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 30.295, lng: 82.095, widthM: 20, bedElevationM: 4860.0 },  // Angsi Glacier Origin, Tibet
      { lat: 29.310, lng: 88.880, widthM: 320, bedElevationM: 3830.0 }, // Shigatse (Yarlung Tsangpo)
      { lat: 29.620, lng: 95.030, widthM: 180, bedElevationM: 1550.0 }, // Namcha Barwa Great Bend
      { lat: 28.070, lng: 95.330, widthM: 650, bedElevationM: 152.0 },  // Pasighat (Siang Entry)
      { lat: 27.480, lng: 94.900, widthM: 1850, bedElevationM: 98.0 },  // Dibrugarh
      { lat: 26.620, lng: 92.800, widthM: 2100, bedElevationM: 68.0 },  // Tezpur
      { lat: 26.190, lng: 91.730, widthM: 1650, bedElevationM: 45.0 },  // Guwahati Narrows
      { lat: 26.020, lng: 89.990, widthM: 2600, bedElevationM: 26.0 },  // Dhubri (Jamuna Entry)
      { lat: 24.450, lng: 89.720, widthM: 3100, bedElevationM: 10.0 },  // Sirajganj
      { lat: 22.780, lng: 90.750, widthM: 6500, bedElevationM: 0.0 },   // Meghna Mouth / Bay of Bengal Disposure
    ]);
    return {
      id: 'reach-brahmaputra-guwahati',
      name: 'Brahmaputra River',
      reachName: 'Angsi Glacier Tibet to Bay of Bengal (via Guwahati)',
      originName: 'Angsi Glacier, Tibetan Plateau',
      disposureName: 'Meghna Estuary, Bay of Bengal',
      continent: 'Asia' as const,
      countries: ['China', 'India', 'Bangladesh'],
      basin: 'Ganges-Brahmaputra-Meghna Basin',
      strahlerOrder: 10,
      catchmentAreaKm2: 651335,
      meanDischargeM3s: 19800,
      floodDischarge10yrM3s: 62000,
      floodDischarge100yrM3s: 92000,
      meanWidthM: 1650,
      averageSlope: 0.0017,
      manningN: 0.032,
      d50Mm: 0.25,
      swotWseM: 49.5,
      swotSlopeMmPerKm: 130,
      description: 'Full trans-Himalayan course from Yarlung Tsangpo across Assam and the Jamuna plain into the Bay of Bengal.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 31.300, lng: 81.800, widthM: 22, bedElevationM: 5160.0 },  // Sengge Zangbo Origin, Mount Kailash
      { lat: 34.125, lng: 77.560, widthM: 75, bedElevationM: 3240.0 },  // Leh, Ladakh
      { lat: 35.300, lng: 75.630, widthM: 140, bedElevationM: 2220.0 }, // Skardu
      { lat: 34.090, lng: 72.700, widthM: 420, bedElevationM: 340.0 },  // Tarbela Dam
      { lat: 32.960, lng: 71.550, widthM: 780, bedElevationM: 200.0 },  // Kalabagh
      { lat: 28.410, lng: 69.710, widthM: 1120, bedElevationM: 68.0 },  // Guddu Barrage
      { lat: 27.690, lng: 68.870, widthM: 1180, bedElevationM: 52.0 },  // Sukkur Barrage
      { lat: 25.370, lng: 68.320, widthM: 880, bedElevationM: 14.0 },   // Kotri / Hyderabad
      { lat: 23.980, lng: 67.450, widthM: 1800, bedElevationM: 0.0 },   // Keti Bandar / Arabian Sea Disposure
    ]);
    return {
      id: 'reach-indus-sukkur',
      name: 'Indus River',
      reachName: 'Tibetan Plateau to Arabian Sea (via Sukkur)',
      originName: 'Sengge Zangbo, Mount Kailash, Tibet',
      disposureName: 'Indus Delta, Arabian Sea',
      continent: 'Asia' as const,
      countries: ['China', 'India', 'Pakistan'],
      basin: 'Indus River Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 1165000,
      meanDischargeM3s: 6600,
      floodDischarge10yrM3s: 28000,
      floodDischarge100yrM3s: 42000,
      meanWidthM: 1180,
      averageSlope: 0.0018,
      manningN: 0.029,
      d50Mm: 0.18,
      swotWseM: 58.2,
      swotSlopeMmPerKm: 115,
      description: 'Full course of the Indus River descending from the Karakoram/Tibet ranges through Punjab and Sindh to the Arabian Sea.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 33.750, lng: 94.680, widthM: 20, bedElevationM: 5220.0 },  // Lasagongma Spring Origin, Qinghai
      { lat: 31.140, lng: 97.170, widthM: 95, bedElevationM: 3230.0 },  // Qamdo (Lancang)
      { lat: 22.010, lng: 100.790, widthM: 310, bedElevationM: 535.0 }, // Jinghong
      { lat: 20.275, lng: 100.090, widthM: 480, bedElevationM: 360.0 }, // Chiang Saen (Golden Triangle)
      { lat: 19.890, lng: 102.140, widthM: 540, bedElevationM: 275.0 }, // Luang Prabang
      { lat: 17.920, lng: 102.630, widthM: 890, bedElevationM: 158.0 }, // Vientiane
      { lat: 15.115, lng: 105.800, widthM: 1250, bedElevationM: 88.0 }, // Pakse
      { lat: 13.530, lng: 105.960, widthM: 1450, bedElevationM: 38.0 }, // Stung Treng
      { lat: 11.560, lng: 104.930, widthM: 1350, bedElevationM: 7.0 },  // Phnom Penh (Tonlé Sap Conf)
      { lat: 10.040, lng: 105.790, widthM: 1850, bedElevationM: 1.5 },  // Can Tho
      { lat: 9.750, lng: 106.550, widthM: 3500, bedElevationM: 0.0 },   // South China Sea Delta Disposure
    ]);
    return {
      id: 'reach-mekong-vientiane',
      name: 'Mekong River',
      reachName: 'Tibetan Plateau to South China Sea Delta',
      originName: 'Lasagongma Spring, Tibetan Plateau',
      disposureName: 'Mekong Delta, South China Sea',
      continent: 'Asia' as const,
      countries: ['China', 'Myanmar', 'Laos', 'Thailand', 'Cambodia', 'Vietnam'],
      basin: 'Mekong Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 795000,
      meanDischargeM3s: 14800,
      floodDischarge10yrM3s: 36000,
      floodDischarge100yrM3s: 48000,
      meanWidthM: 890,
      averageSlope: 0.0012,
      manningN: 0.031,
      d50Mm: 0.4,
      swotWseM: 168.0,
      swotSlopeMmPerKm: 185,
      description: 'Full six-nation course of the Mekong River from Qinghai through Laos, Thailand, and Cambodia to the Vietnam Delta.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 38.430, lng: 39.420, widthM: 18, bedElevationM: 1150.0 }, // Lake Hazar Origin, Taurus Mtns, Turkey
      { lat: 37.905, lng: 40.240, widthM: 75, bedElevationM: 585.0 },  // Diyarbakır
      { lat: 37.330, lng: 42.190, widthM: 130, bedElevationM: 360.0 }, // Cizre
      { lat: 36.350, lng: 43.130, widthM: 220, bedElevationM: 212.0 }, // Mosul
      { lat: 34.200, lng: 43.860, widthM: 260, bedElevationM: 56.0 },  // Samarra
      { lat: 33.330, lng: 44.380, widthM: 245, bedElevationM: 30.0 },  // Baghdad
      { lat: 32.500, lng: 45.820, widthM: 230, bedElevationM: 13.0 },  // Kut Barrage
      { lat: 31.010, lng: 47.440, widthM: 380, bedElevationM: 3.0 },   // Al-Qurnah (Euphrates Conf / Shatt al-Arab)
      { lat: 30.520, lng: 47.840, widthM: 620, bedElevationM: 1.5 },   // Basra
      { lat: 29.930, lng: 48.610, widthM: 1400, bedElevationM: 0.0 },  // Al-Faw / Persian Gulf Disposure
    ]);
    return {
      id: 'reach-tigris-baghdad',
      name: 'Tigris River',
      reachName: 'Taurus Mountains to Persian Gulf (via Baghdad)',
      originName: 'Lake Hazar, Taurus Mountains, Turkey',
      disposureName: 'Shatt al-Arab Estuary, Persian Gulf',
      continent: 'Asia' as const,
      countries: ['Turkey', 'Syria', 'Iraq'],
      basin: 'Tigris-Euphrates Basin',
      strahlerOrder: 8,
      catchmentAreaKm2: 375000,
      meanDischargeM3s: 1014,
      floodDischarge10yrM3s: 4500,
      floodDischarge100yrM3s: 7800,
      meanWidthM: 245,
      averageSlope: 0.00065,
      manningN: 0.029,
      d50Mm: 0.35,
      swotWseM: 34.0,
      swotSlopeMmPerKm: 95,
      description: 'Full Mesopotamian course of the Tigris River from eastern Turkey through Mosul, Baghdad, and Shatt al-Arab to the Persian Gulf.',
      ...geo,
    };
  })(),

  // ==========================================
  // AFRICA
  // ==========================================
  (() => {
    const geo = buildFullCourseGeometry([
      { lat: -2.280, lng: 29.330, widthM: 15, bedElevationM: 2250.0 },  // Kagera Origin, Nyungwe, Rwanda
      { lat: 0.420, lng: 33.200, widthM: 260, bedElevationM: 1134.0 },  // Jinja / Lake Victoria Ripon Falls Outlet
      { lat: 4.850, lng: 31.600, widthM: 340, bedElevationM: 452.0 },   // Juba
      { lat: 9.530, lng: 31.650, widthM: 410, bedElevationM: 385.0 },   // Malakal
      { lat: 15.610, lng: 32.520, widthM: 760, bedElevationM: 376.0 },  // Khartoum (Blue Nile Conf)
      { lat: 19.170, lng: 30.480, widthM: 680, bedElevationM: 225.0 },  // Dongola
      { lat: 24.088, lng: 32.899, widthM: 550, bedElevationM: 87.5 },   // Aswan
      { lat: 25.700, lng: 32.630, widthM: 520, bedElevationM: 73.0 },   // Luxor
      { lat: 27.190, lng: 31.190, widthM: 500, bedElevationM: 46.0 },   // Asyut
      { lat: 30.050, lng: 31.230, widthM: 540, bedElevationM: 15.0 },   // Cairo (Delta Apex)
      { lat: 31.460, lng: 30.360, widthM: 850, bedElevationM: 0.5 },    // Rosetta Mouth
      { lat: 31.500, lng: 30.360, widthM: 1400, bedElevationM: 0.0 },   // Mediterranean Sea Disposure
    ]);
    return {
      id: 'reach-nile-aswan',
      name: 'Nile River',
      reachName: 'Kagera-Victoria Headwaters to Mediterranean Sea',
      originName: 'Kagera Source, Rwanda / Jinja Outlet',
      disposureName: 'Nile Delta, Mediterranean Sea',
      continent: 'Africa' as const,
      countries: ['Rwanda', 'Tanzania', 'Uganda', 'South Sudan', 'Sudan', 'Egypt'],
      basin: 'Nile Basin',
      strahlerOrder: 10,
      catchmentAreaKm2: 3349000,
      meanDischargeM3s: 2800,
      floodDischarge10yrM3s: 6200,
      floodDischarge100yrM3s: 8800,
      meanWidthM: 550,
      averageSlope: 0.00038,
      manningN: 0.029,
      d50Mm: 0.35,
      swotWseM: 92.5,
      swotSlopeMmPerKm: 80,
      description: 'Full transcontinental course of the Nile River from the East African Kagera-Victoria headwaters through Khartoum, Aswan, and Cairo to the Mediterranean Sea.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: -11.750, lng: 26.500, widthM: 25, bedElevationM: 1420.0 }, // Lualaba Headwaters Origin, Katanga
      { lat: -9.200, lng: 25.850, widthM: 280, bedElevationM: 565.0 },  // Bukama
      { lat: -2.940, lng: 25.920, widthM: 560, bedElevationM: 452.0 },  // Kindu
      { lat: 0.510, lng: 25.190, widthM: 920, bedElevationM: 376.0 },   // Kisangani (Boyoma Falls)
      { lat: 0.050, lng: 18.250, widthM: 3200, bedElevationM: 305.0 },  // Mbandaka (Ubangi Conf)
      { lat: -4.290, lng: 15.350, widthM: 4200, bedElevationM: 272.0 }, // Malebo Pool (Kinshasa / Brazzaville)
      { lat: -5.820, lng: 13.450, widthM: 1200, bedElevationM: 24.0 },  // Matadi (Livingstone Rapids Tailwater)
      { lat: -6.020, lng: 12.390, widthM: 3500, bedElevationM: 0.0 },   // Atlantic Ocean Disposure
    ]);
    return {
      id: 'reach-congo-malebo',
      name: 'Congo River',
      reachName: 'Katanga Headwaters to Atlantic Ocean (Full Course)',
      originName: 'Lualaba Headwaters, Katanga Plateau',
      disposureName: 'Banana Estuary, Atlantic Ocean',
      continent: 'Africa' as const,
      countries: ['DR Congo', 'Republic of the Congo', 'Angola'],
      basin: 'Congo Basin',
      strahlerOrder: 10,
      catchmentAreaKm2: 4014500,
      meanDischargeM3s: 41200,
      floodDischarge10yrM3s: 62000,
      floodDischarge100yrM3s: 78000,
      meanWidthM: 4200,
      averageSlope: 0.00032,
      manningN: 0.032,
      d50Mm: 0.4,
      swotWseM: 278.0,
      swotSlopeMmPerKm: 50,
      description: 'Full equatorial arc of the Congo River descending from Katanga through Kisangani, Malebo Pool, and the Lower Rapids to the Atlantic Ocean.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: 9.095, lng: -10.750, widthM: 18, bedElevationM: 800.0 }, // Guinea Highlands Origin
      { lat: 10.650, lng: -9.880, widthM: 140, bedElevationM: 360.0 }, // Kouroussa
      { lat: 12.630, lng: -7.990, widthM: 420, bedElevationM: 318.0 }, // Bamako
      { lat: 14.490, lng: -4.200, widthM: 880, bedElevationM: 262.0 }, // Mopti (Inner Niger Delta)
      { lat: 16.680, lng: -3.000, widthM: 580, bedElevationM: 252.0 }, // Timbuktu
      { lat: 16.270, lng: -0.050, widthM: 640, bedElevationM: 240.0 }, // Gao
      { lat: 13.510, lng: 2.110, widthM: 580, bedElevationM: 178.0 },  // Niamey
      { lat: 7.800, lng: 6.750, widthM: 1200, bedElevationM: 42.0 },   // Lokoja (Benue Conf)
      { lat: 6.150, lng: 6.770, widthM: 1350, bedElevationM: 18.0 },   // Onitsha
      { lat: 4.300, lng: 6.080, widthM: 2200, bedElevationM: 0.0 },    // Niger Delta / Gulf of Guinea Disposure
    ]);
    return {
      id: 'reach-niger-niamey',
      name: 'Niger River',
      reachName: 'Guinea Highlands to Gulf of Guinea (Full Course)',
      originName: 'Guinea Highlands, Fouta Djallon Edge',
      disposureName: 'Niger Delta, Gulf of Guinea',
      continent: 'Africa' as const,
      countries: ['Guinea', 'Mali', 'Niger', 'Benin', 'Nigeria'],
      basin: 'Niger Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 2117700,
      meanDischargeM3s: 5589,
      floodDischarge10yrM3s: 14000,
      floodDischarge100yrM3s: 21000,
      meanWidthM: 580,
      averageSlope: 0.00020,
      manningN: 0.030,
      d50Mm: 0.3,
      swotWseM: 184.0,
      swotSlopeMmPerKm: 95,
      description: 'Full West African boomerang arc of the Niger River from Guinea through the Inner Delta, Niamey, and Lokoja to the Gulf of Guinea.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: -11.370, lng: 24.310, widthM: 20, bedElevationM: 1450.0 }, // Kalene Hills Origin, Zambia
      { lat: -13.550, lng: 23.110, widthM: 220, bedElevationM: 1020.0 }, // Zambezi Town
      { lat: -16.120, lng: 23.260, widthM: 480, bedElevationM: 985.0 },  // Senanga / Barotse Floodplain
      { lat: -17.910, lng: 25.840, widthM: 1650, bedElevationM: 882.0 }, // Victoria Falls
      { lat: -16.520, lng: 28.760, widthM: 680, bedElevationM: 480.0 },  // Kariba Gorge
      { lat: -15.580, lng: 32.700, widthM: 760, bedElevationM: 310.0 },  // Cahora Bassa
      { lat: -16.160, lng: 33.590, widthM: 920, bedElevationM: 118.0 },  // Tete
      { lat: -17.820, lng: 35.350, widthM: 1350, bedElevationM: 26.0 },  // Caia
      { lat: -18.850, lng: 36.280, widthM: 2400, bedElevationM: 0.0 },   // Chinde Delta / Indian Ocean Disposure
    ]);
    return {
      id: 'reach-zambezi-victoria',
      name: 'Zambezi River',
      reachName: 'Kalene Hills to Indian Ocean (via Victoria Falls)',
      originName: 'Kalene Hills, NW Zambia',
      disposureName: 'Chinde Delta, Indian Ocean',
      continent: 'Africa' as const,
      countries: ['Zambia', 'Angola', 'Namibia', 'Botswana', 'Zimbabwe', 'Mozambique'],
      basin: 'Zambezi Basin',
      strahlerOrder: 9,
      catchmentAreaKm2: 1390000,
      meanDischargeM3s: 4134,
      floodDischarge10yrM3s: 12000,
      floodDischarge100yrM3s: 19000,
      meanWidthM: 1650,
      averageSlope: 0.00058,
      manningN: 0.036,
      d50Mm: 35.0,
      swotWseM: 885.0,
      swotSlopeMmPerKm: 350,
      description: 'Full eastward course of the Zambezi River across southern Africa over Victoria Falls and Cahora Bassa into the Indian Ocean.',
      ...geo,
    };
  })(),

  // ==========================================
  // OCEANIA
  // ==========================================
  (() => {
    const geo = buildFullCourseGeometry([
      { lat: -36.800, lng: 148.190, widthM: 12, bedElevationM: 1430.0 }, // Cowombat Flat Origin, Australian Alps
      { lat: -36.080, lng: 146.920, widthM: 95, bedElevationM: 152.0 },  // Albury-Wodonga
      { lat: -36.120, lng: 144.750, widthM: 125, bedElevationM: 92.0 },  // Echuca
      { lat: -35.340, lng: 143.560, widthM: 140, bedElevationM: 62.0 },  // Swan Hill
      { lat: -34.170, lng: 142.160, widthM: 195, bedElevationM: 32.0 },  // Mildura
      { lat: -34.170, lng: 140.750, widthM: 210, bedElevationM: 16.0 },  // Renmark
      { lat: -35.120, lng: 139.280, widthM: 280, bedElevationM: 2.0 },   // Murray Bridge
      { lat: -35.558, lng: 138.880, widthM: 450, bedElevationM: 0.0 },   // Murray Mouth / Southern Ocean Disposure
    ]);
    return {
      id: 'reach-murray-mildura',
      name: 'Murray River',
      reachName: 'Australian Alps to Southern Ocean (Full Course)',
      originName: 'Cowombat Flat, Australian Alps',
      disposureName: 'Murray Mouth, Southern Ocean',
      continent: 'Oceania' as const,
      countries: ['Australia'],
      basin: 'Murray-Darling Basin',
      strahlerOrder: 8,
      catchmentAreaKm2: 1061469,
      meanDischargeM3s: 767,
      floodDischarge10yrM3s: 3200,
      floodDischarge100yrM3s: 5800,
      meanWidthM: 195,
      averageSlope: 0.00058,
      manningN: 0.032,
      d50Mm: 0.25,
      swotWseM: 36.5,
      swotSlopeMmPerKm: 65,
      description: 'Australia’s longest river from the Snowy Mountains through Albury, Echuca, and Mildura to the Southern Ocean.',
      ...geo,
    };
  })(),

  (() => {
    const geo = buildFullCourseGeometry([
      { lat: -39.200, lng: 175.600, widthM: 14, bedElevationM: 1520.0 }, // Mount Ruapehu Origin (Upper Waikato/Tongariro)
      { lat: -38.985, lng: 175.810, widthM: 55, bedElevationM: 357.0 },  // Turangi / Lake Taupō
      { lat: -38.685, lng: 176.080, widthM: 75, bedElevationM: 354.0 },  // Taupō Control Gates / Huka Falls
      { lat: -38.370, lng: 175.770, widthM: 88, bedElevationM: 155.0 },  // Mangakino
      { lat: -37.900, lng: 175.470, widthM: 92, bedElevationM: 36.0 },   // Cambridge
      { lat: -37.780, lng: 175.280, widthM: 95, bedElevationM: 10.0 },   // Hamilton City
      { lat: -37.555, lng: 175.155, widthM: 145, bedElevationM: 5.0 },   // Huntly
      { lat: -37.280, lng: 175.040, widthM: 190, bedElevationM: 2.0 },   // Mercer
      { lat: -37.376, lng: 174.714, widthM: 450, bedElevationM: 0.0 },   // Port Waikato / Tasman Sea Disposure
    ]);
    return {
      id: 'reach-waikato-hamilton',
      name: 'Waikato River',
      reachName: 'Mount Ruapehu to Tasman Sea (Full Course)',
      originName: 'Mount Ruapehu / Lake Taupō Headwaters',
      disposureName: 'Port Waikato, Tasman Sea',
      continent: 'Oceania' as const,
      countries: ['New Zealand'],
      basin: 'Waikato River Basin',
      strahlerOrder: 7,
      catchmentAreaKm2: 14258,
      meanDischargeM3s: 340,
      floodDischarge10yrM3s: 1100,
      floodDischarge100yrM3s: 1650,
      meanWidthM: 95,
      averageSlope: 0.0036,
      manningN: 0.029,
      d50Mm: 1.5,
      swotWseM: 14.2,
      swotSlopeMmPerKm: 320,
      description: 'New Zealand’s longest river from the central volcanic plateau through Lake Taupō and Hamilton to Port Waikato on the Tasman Sea.',
      ...geo,
    };
  })(),
];

/**
 * Convert a GlobalRiverEntry into a full Origin-to-Disposure RiverReachDefinition ready for 2D CFD
 */
export function convertEntryToReachDefinition(entry: GlobalRiverEntry): RiverReachDefinition {
  const { centerline, bounds } = buildFullCourseGeometry(
    entry.centerline.map((pt) => ({
      lat: pt.lat,
      lng: pt.lng,
      widthM: pt.widthM ?? entry.meanWidthM,
      bedElevationM: pt.bedElevationM ?? 100.0,
    }))
  );
  const reachLengthM = centerline[centerline.length - 1]?.stationM || 3000;
  const hasRealSwot = Boolean(SAMPLE_SWOT_OBSERVATIONS[entry.id]);
  const tier: AccuracyTier =
    entry.accuracyTier || (hasRealSwot ? 'Calibrated (SWOT)' : 'Estimated (Global)');

  const licenseMetadata: LicenseMetadata = {
    source: 'SWORD / HydroRIVERS / SWOT-River-Volume / Copernicus GLO-30 / GRADES-hydroDL',
    license: 'CC BY-NC 4.0 (Non-commercial modeled discharge) / CC BY 4.0',
    tier,
    nonCommercial: true,
    citation: 'SWORD v16, SWOT-River-Volume (NASA/Zenodo), GRADES-hydroDL',
  };

  // Build progressive cross-sections along the full river from Origin (0%) to Disposure (100%)
  const crossSections: CrossSectionStation[] = centerline.map((pt, idx) => {
    const frac = idx / Math.max(1, centerline.length - 1);
    const localQ = Math.max(5.0, entry.meanDischargeM3s * (0.08 + 0.92 * Math.pow(frac, 0.85)));
    const width = pt.widthM ?? entry.meanWidthM;
    const depth = estimateBankfullDepthM(localQ);
    return createDefaultEmpiricalStation(
      pt.stationM,
      pt.bedElevationM ?? 100.0,
      localQ,
      entry.manningN,
      width,
      depth
    );
  });

  const courseTag =
    entry.originName && entry.disposureName
      ? `Course: ${entry.originName} -> ${entry.disposureName}. `
      : '';

  return {
    id: entry.id,
    name: `${entry.name} (${entry.reachName})`,
    description: `${courseTag}${entry.description} Basin: ${entry.basin}. Catchment: ${entry.catchmentAreaKm2.toLocaleString()} km². Strahler Order: ${entry.strahlerOrder}.`,
    source: 'hydrorivers',
    accuracyTier: tier,
    licenseMetadata,
    centerline,
    crossSections,
    bounds,
    reachLengthM,
    meanWidthM: entry.meanWidthM,
    defaultManningN: entry.manningN,
    upstreamDischargeEstimateM3s: entry.meanDischargeM3s,
  };
}

/**
 * Find the nearest global river in our database to a given latitude and longitude.
 * Checks distance against EVERY polyline segment of every river from Origin to Disposure.
 */
export function findNearestGlobalRiver(
  lat: number,
  lng: number,
  maxDistanceKm: number = 3000
): { river: GlobalRiverEntry; distanceKm: number } | null {
  let bestRiver: GlobalRiverEntry | null = null;
  let minDistance = Infinity;

  for (const entry of GLOBAL_RIVER_DATABASE) {
    const dist = distancePointToPolylineKm(lat, lng, entry.centerline);
    if (dist < minDistance && dist <= maxDistanceKm) {
      minDistance = dist;
      bestRiver = entry;
    }
  }

  if (!bestRiver) return null;
  return { river: bestRiver, distanceKm: minDistance };
}

/**
 * Live Copernicus GloFAS / Open-Meteo Flood API Query
 * Fetches actual daily river discharge (m³/s) for any location on Earth without any API key.
 */
export async function fetchLiveCopernicusDischarge(
  lat: number,
  lng: number
): Promise<{ dischargeM3s: number; timestamp: string } | null> {
  try {
    const url = `https://flood-api.open-meteo.com/v1/flood?latitude=${lat.toFixed(4)}&longitude=${lng.toFixed(
      4
    )}&daily=river_discharge&forecast_days=1`;

    const res = await fetch(url);
    if (!res.ok) return null;

    const data = await res.json();
    if (data.daily && data.daily.river_discharge && data.daily.river_discharge.length > 0) {
      const qVal = data.daily.river_discharge[0];
      if (typeof qVal === 'number' && isFinite(qVal) && qVal > 0) {
        return {
          dischargeM3s: Math.round(qVal * 10) / 10,
          timestamp: data.daily.time?.[0] || new Date().toISOString().split('T')[0],
        };
      }
    }
  } catch (err) {
    console.warn('Live Copernicus GloFAS query failed:', err);
  }
  return null;
}
