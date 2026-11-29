/**
 * Wastewater Terrain & Real Earth DEM Elevation Service
 *
 * Connects manholes, wet wells, conduits, and outfalls to the real global
 * Copernicus GLO-30 / SRTM DEM dataset via Open-Meteo API.
 */

import { fetchRealEarthElevations, sampleGroundElevation } from './waterTerrainService';
import { WastewaterNetwork } from '../types/wastewater';

export interface WastewaterTerrainProfilePoint {
  lat: number;
  lng: number;
  distanceFromStartM: number;
  groundElevationM: number;
}

/**
 * Samples real ground elevation for a coordinate point and returns height above MSL.
 */
export const sampleWastewaterGroundElevation = sampleGroundElevation;

/**
 * Samples real ground elevations in batch for all wastewater nodes (manholes, wet wells, outfalls).
 * Updates rim elevations from the DEM, and preserves user depth to update inverts.
 */
export async function sampleAllWastewaterElevations(
  network: WastewaterNetwork
): Promise<{
  updatedNetwork: WastewaterNetwork;
  sampledCount: number;
  provider: string;
}> {
  const nodesToSample: { id: string; lat: number; lng: number; type: 'manhole' | 'wet-well' | 'outfall' }[] = [
    ...network.manholes.map((m) => ({ id: m.id, lat: m.lat, lng: m.lng, type: 'manhole' as const })),
    ...network.wetWells.map((w) => ({ id: w.id, lat: w.lat, lng: w.lng, type: 'wet-well' as const })),
    ...network.outfalls.map((o) => ({ id: o.id, lat: o.lat, lng: o.lng, type: 'outfall' as const })),
  ];

  if (nodesToSample.length === 0) {
    return { updatedNetwork: network, sampledCount: 0, provider: 'none' };
  }

  const queryPoints = nodesToSample.map((n) => ({ lat: n.lat, lng: n.lng }));
  const result = await fetchRealEarthElevations(queryPoints);

  const elevationById = new Map<string, number>();
  nodesToSample.forEach((node, idx) => {
    const elev = result.elevations[idx];
    if (elev !== null && isFinite(elev)) {
      elevationById.set(node.id, Math.round(elev * 10) / 10);
    }
  });

  const updatedManholes = network.manholes.map((m) => {
    const elev = elevationById.get(m.id);
    if (elev !== undefined) {
      const depth = Math.max(1.2, m.depth || m.rimElevation - m.invertElevation || 2.0);
      const invert = Math.round((elev - depth) * 10) / 10;
      return {
        ...m,
        rimElevation: elev,
        depth: Math.round(depth * 10) / 10,
        invertElevation: invert,
      };
    }
    return m;
  });

  const updatedWetWells = network.wetWells.map((w) => {
    const elev = elevationById.get(w.id);
    if (elev !== undefined) {
      const floorDrop = Math.max(2.5, (w.rimElevation - w.floorElevation) || 4.0);
      const floor = Math.round((elev - floorDrop) * 10) / 10;
      const minOffset = Math.max(0.3, w.minWaterLevelM - w.floorElevation);
      const maxOffset = Math.max(minOffset + 0.5, w.maxWaterLevelM - w.floorElevation);
      const alarmOffset = Math.max(maxOffset + 0.3, w.alarmLevelM - w.floorElevation);
      const safeMaxLevel = Math.min(elev - 0.5, floor + maxOffset);
      const safeMinLevel = Math.min(safeMaxLevel - 0.3, floor + minOffset);
      const safeAlarm = Math.min(elev - 0.2, Math.max(safeMaxLevel + 0.2, floor + alarmOffset));
      return {
        ...w,
        rimElevation: elev,
        floorElevation: floor,
        minWaterLevelM: Math.round(safeMinLevel * 10) / 10,
        maxWaterLevelM: Math.round(safeMaxLevel * 10) / 10,
        alarmLevelM: Math.round(safeAlarm * 10) / 10,
      };
    }
    return w;
  });

  const updatedOutfalls = network.outfalls.map((o) => {
    const elev = elevationById.get(o.id);
    if (elev !== undefined) {
      const invert = Math.round((elev - 1.0) * 10) / 10;
      const tailOffset = o.receivingWaterElevation - o.invertElevation;
      return {
        ...o,
        invertElevation: invert,
        receivingWaterElevation: Math.round((invert + tailOffset) * 10) / 10,
      };
    }
    return o;
  });

  // Preserve intentional drop offsets when adjusting conduit inverts to match sampled DEM nodes
  const oldNodeElevMap = new Map<string, number>();
  network.manholes.forEach((m) => oldNodeElevMap.set(m.id, m.invertElevation));
  network.wetWells.forEach((w) => oldNodeElevMap.set(w.id, w.floorElevation));
  network.outfalls.forEach((o) => oldNodeElevMap.set(o.id, o.invertElevation));

  const newNodeElevMap = new Map<string, number>();
  updatedManholes.forEach((m) => newNodeElevMap.set(m.id, m.invertElevation));
  updatedWetWells.forEach((w) => newNodeElevMap.set(w.id, w.floorElevation));
  updatedOutfalls.forEach((o) => newNodeElevMap.set(o.id, o.invertElevation));

  const updatedConduits = network.conduits.map((c) => {
    const oldUp = oldNodeElevMap.get(c.startNodeId);
    const oldDn = oldNodeElevMap.get(c.endNodeId);
    const newUpNode = newNodeElevMap.get(c.startNodeId);
    const newDnNode = newNodeElevMap.get(c.endNodeId);
    const upOffset = oldUp !== undefined ? c.upstreamInvertM - oldUp : 0;
    const dnOffset = oldDn !== undefined ? c.downstreamInvertM - oldDn : 0;
    const upInv = newUpNode !== undefined ? Math.round((newUpNode + upOffset) * 100) / 100 : c.upstreamInvertM;
    const dnInv = newDnNode !== undefined ? Math.round((newDnNode + dnOffset) * 100) / 100 : c.downstreamInvertM;
    const length = Math.max(1, c.lengthM);
    const slope = Math.round(((upInv - dnInv) / length) * 10000) / 10000;
    return {
      ...c,
      upstreamInvertM: upInv,
      downstreamInvertM: dnInv,
      slopeMPerM: slope,
    };
  });

  const provList = (result.provider || '').split('+').filter((p) => p && p !== 'none');
  return {
    updatedNetwork: {
      ...network,
      manholes: updatedManholes,
      wetWells: updatedWetWells,
      outfalls: updatedOutfalls,
      conduits: updatedConduits,
    },
    sampledCount: elevationById.size,
    provider: provList.join('+') || 'unavailable',
  };
}

export { calculateGeodesicDistanceM as calculateWastewaterDistanceM } from './geoUtils';
