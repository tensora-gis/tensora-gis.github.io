import React, { useEffect, useRef, useState, useCallback } from 'react';
import L from 'leaflet';
import {
  ActiveWastewaterTool,
  WastewaterThematicDisplay,
  WastewaterNetworkElement,
  WastewaterNetwork,
  WastewaterSimulationSummary,
  WastewaterManhole,
  WastewaterWetWell,
  WastewaterOutfall,
} from '../../types/wastewater';
import { sampleWastewaterGroundElevation } from '../../utils/wastewaterTerrainService';
import { Crosshair } from 'lucide-react';

interface WastewaterMapViewportProps {
  network: WastewaterNetwork;
  summary?: WastewaterSimulationSummary | null;
  activeTool: ActiveWastewaterTool;
  thematicDisplay: WastewaterThematicDisplay;
  selectedElement: WastewaterNetworkElement | null;
  fitBoundsTrigger?: number;
  onSelectElement: (elem: WastewaterNetworkElement | null) => void;
  onUpdateElement?: (updated: WastewaterNetworkElement) => void;
  onUpdateElementsBatch?: (updates: WastewaterNetworkElement[]) => void;
  onAddManhole: (lat: number, lng: number) => void;
  onAddConduit: (startNodeId: string, endNodeId: string) => void;
  onAddWetWell: (lat: number, lng: number) => void;
  onAddPump: (startNodeId: string, endNodeId: string) => void;
  onAddPumpOnGround?: (lat: number, lng: number) => void;
  onAddForceMain: (startNodeId: string, endNodeId: string) => void;
  onAddOutfall: (lat: number, lng: number) => void;
  onDeleteElement: (id: string, type: WastewaterNetworkElement['type']) => void;
  onProfileRouteSelected: (nodeIds: string[]) => void;
}

/** Shortest-path search over sewer links (preferring downstream direction, falling back to undirected) */
function findShortestProfilePath(
  network: WastewaterNetwork,
  startId: string,
  endId: string
): string[] {
  const directedAdj = new Map<string, string[]>();
  const undirectedAdj = new Map<string, string[]>();

  const pushEdge = (adj: Map<string, string[]>, u: string, v: string) => {
    if (!adj.has(u)) adj.set(u, []);
    adj.get(u)!.push(v);
  };

  [...network.conduits, ...network.forceMains, ...network.pumps].forEach((link) => {
    pushEdge(directedAdj, link.startNodeId, link.endNodeId);
    pushEdge(undirectedAdj, link.startNodeId, link.endNodeId);
    pushEdge(undirectedAdj, link.endNodeId, link.startNodeId);
  });

  const bfs = (adj: Map<string, string[]>): string[] | null => {
    const queue: string[] = [startId];
    const visited = new Set<string>([startId]);
    const parent = new Map<string, string>();
    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (curr === endId) {
        const path: string[] = [endId];
        let step = endId;
        while (parent.has(step)) {
          step = parent.get(step)!;
          path.unshift(step);
        }
        return path;
      }
      for (const nxt of adj.get(curr) || []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          parent.set(nxt, curr);
          queue.push(nxt);
        }
      }
    }
    return null;
  };

  return bfs(directedAdj) ?? bfs(undirectedAdj) ?? [startId, endId];
}

export const WastewaterMapViewport: React.FC<WastewaterMapViewportProps> = ({
  network,
  summary,
  activeTool,
  thematicDisplay,
  selectedElement,
  fitBoundsTrigger,
  onSelectElement,
  onUpdateElement,
  onUpdateElementsBatch,
  onAddManhole,
  onAddConduit,
  onAddWetWell,
  onAddPump,
  onAddPumpOnGround,
  onAddForceMain,
  onAddOutfall,
  onDeleteElement,
  onProfileRouteSelected,
}) => {
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);

  const conduitsLayerRef = useRef<L.LayerGroup | null>(null);
  const forceMainsLayerRef = useRef<L.LayerGroup | null>(null);
  const nodesLayerRef = useRef<L.LayerGroup | null>(null);
  const arrowsLayerRef = useRef<L.LayerGroup | null>(null);
  const hasAutoFittedRef = useRef(false);

  // Connection state for two-click tools (Conduit, Pump, Force Main, Profile)
  const [pendingStartNode, setPendingStartNode] = useState<string | null>(null);
  const [mouseCoords, setMouseCoords] = useState<{ lat: number; lng: number } | null>(null);

  // Clear any pending connection node whenever active tool changes
  useEffect(() => {
    setPendingStartNode(null);
  }, [activeTool]);

  // ResizeObserver to ensure Leaflet handles container resizing
  useEffect(() => {
    if (!mapContainerRef.current) return;
    const observer = new ResizeObserver(() => {
      mapInstanceRef.current?.invalidateSize();
    });
    observer.observe(mapContainerRef.current);
    return () => observer.disconnect();
  }, []);

  // Initialize Map with Offline CAD Canvas Grid Fallback
  useEffect(() => {
    if (!mapContainerRef.current || mapInstanceRef.current) return;

    const map = L.map(mapContainerRef.current, {
      center: [27.247, 77.825],
      zoom: 15,
      zoomControl: false,
      attributionControl: true,
    });

    // Dark offline engineering grid layer underneath imagery
    const OfflineGridLayer = L.GridLayer.extend({
      createTile: function (coords: L.Coords) {
        const tile = document.createElement('canvas');
        const size = this.getTileSize();
        tile.width = size.x;
        tile.height = size.y;
        const ctx = tile.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#0b0c10';
          ctx.fillRect(0, 0, size.x, size.y);
          ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
          ctx.lineWidth = 1;
          for (let g = 0; g <= size.x; g += 64) {
            ctx.beginPath();
            ctx.moveTo(g, 0);
            ctx.lineTo(g, size.y);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(0, g);
            ctx.lineTo(size.x, g);
            ctx.stroke();
          }
          ctx.fillStyle = 'rgba(148, 163, 184, 0.18)';
          ctx.font = '10px monospace';
          ctx.fillText(`z${coords.z}/${coords.x}/${coords.y}`, 8, 16);
        }
        return tile;
      },
    });
    new (OfflineGridLayer as unknown as new (opts?: L.GridLayerOptions) => L.GridLayer)({
      zIndex: 0,
    }).addTo(map);

    const blankTile =
      'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

    // Base Imagery: Esri World Imagery (Satellite)
    L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 19, maxNativeZoom: 18, crossOrigin: 'anonymous', errorTileUrl: blankTile }
    ).addTo(map);

    // Place labels overlay
    L.tileLayer(
      'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 19, opacity: 0.8, crossOrigin: 'anonymous', errorTileUrl: blankTile }
    ).addTo(map);

    L.control.zoom({ position: 'topright' }).addTo(map);
    L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);

    conduitsLayerRef.current = L.layerGroup().addTo(map);
    forceMainsLayerRef.current = L.layerGroup().addTo(map);
    arrowsLayerRef.current = L.layerGroup().addTo(map);
    nodesLayerRef.current = L.layerGroup().addTo(map);

    map.on('mousemove', (e) => {
      setMouseCoords({ lat: e.latlng.lat, lng: e.latlng.lng });
    });

    mapInstanceRef.current = map;

    return () => {
      map.remove();
      mapInstanceRef.current = null;
    };
  }, []);

  const handleZoomToFit = useCallback(() => {
    const map = mapInstanceRef.current;
    if (!map) return;

    const allPts: [number, number][] = [
      ...network.manholes.map((m): [number, number] => [m.lat, m.lng]),
      ...network.wetWells.map((w): [number, number] => [w.lat, w.lng]),
      ...network.outfalls.map((o): [number, number] => [o.lat, o.lng]),
    ];

    if (allPts.length > 0) {
      const bounds = L.latLngBounds(allPts);
      map.fitBounds(bounds, { padding: [45, 45], maxZoom: 17 });
    }
  }, [network.manholes, network.wetWells, network.outfalls]);

  // Initial auto-fit & fit on explicit trigger (demo switch / SWMM INP import)
  useEffect(() => {
    const hasNodes =
      network.manholes.length + network.wetWells.length + network.outfalls.length > 0;
    if (!hasNodes) return;
    if (!hasAutoFittedRef.current) {
      hasAutoFittedRef.current = true;
      handleZoomToFit();
    }
  }, [network.manholes.length, network.wetWells.length, network.outfalls.length, handleZoomToFit]);

  useEffect(() => {
    if (fitBoundsTrigger && fitBoundsTrigger > 0) {
      handleZoomToFit();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitBoundsTrigger]);

  // Map Click Handler for Adding Ground Elements
  useEffect(() => {
    const map = mapInstanceRef.current;
    if (!map) return;

    const handleMapClick = (e: L.LeafletMouseEvent) => {
      const { lat, lng } = e.latlng;

      if (activeTool === 'add-manhole') {
        onAddManhole(lat, lng);
      } else if (activeTool === 'add-wetwell') {
        onAddWetWell(lat, lng);
      } else if (activeTool === 'add-outfall') {
        onAddOutfall(lat, lng);
      } else if (activeTool === 'add-pump' && onAddPumpOnGround && !pendingStartNode) {
        onAddPumpOnGround(lat, lng);
      } else if (activeTool === 'select') {
        onSelectElement(null);
      }
    };

    map.on('click', handleMapClick);
    return () => {
      map.off('click', handleMapClick);
    };
  }, [activeTool, onAddManhole, onAddWetWell, onAddOutfall, onAddPumpOnGround, onSelectElement, pendingStartNode]);

  // Handle Node Clicks (connecting conduits, shortest-path profile tracing, selecting, deleting)
  const handleNodeClick = useCallback(
    (nodeId: string, nodeType: WastewaterNetworkElement['type']) => {
      if (activeTool === 'delete') {
        onDeleteElement(nodeId, nodeType);
        return;
      }

      if (activeTool === 'add-conduit') {
        if (!pendingStartNode) {
          setPendingStartNode(nodeId);
        } else if (pendingStartNode !== nodeId) {
          onAddConduit(pendingStartNode, nodeId);
          setPendingStartNode(null);
        }
        return;
      }

      if (activeTool === 'add-pump') {
        if (!pendingStartNode) {
          setPendingStartNode(nodeId);
        } else if (pendingStartNode !== nodeId) {
          onAddPump(pendingStartNode, nodeId);
          setPendingStartNode(null);
        }
        return;
      }

      if (activeTool === 'add-forcemain') {
        if (!pendingStartNode) {
          setPendingStartNode(nodeId);
        } else if (pendingStartNode !== nodeId) {
          onAddForceMain(pendingStartNode, nodeId);
          setPendingStartNode(null);
        }
        return;
      }

      if (activeTool === 'profile-select') {
        if (!pendingStartNode) {
          setPendingStartNode(nodeId);
        } else if (pendingStartNode !== nodeId) {
          const route = findShortestProfilePath(network, pendingStartNode, nodeId);
          onProfileRouteSelected(route);
          setPendingStartNode(null);
        }
        return;
      }

      // Default: Select Element
      const m = network.manholes.find((item) => item.id === nodeId);
      if (m) {
        onSelectElement(m);
        return;
      }
      const w = network.wetWells.find((item) => item.id === nodeId);
      if (w) {
        onSelectElement(w);
        return;
      }
      const o = network.outfalls.find((item) => item.id === nodeId);
      if (o) {
        onSelectElement(o);
        return;
      }
    },
    [
      activeTool,
      pendingStartNode,
      network,
      onAddConduit,
      onAddPump,
      onAddForceMain,
      onDeleteElement,
      onProfileRouteSelected,
      onSelectElement,
    ]
  );

  // Render Network on Map
  useEffect(() => {
    const map = mapInstanceRef.current;
    const conduitsLayer = conduitsLayerRef.current;
    const forceMainsLayer = forceMainsLayerRef.current;
    const nodesLayer = nodesLayerRef.current;
    const arrowsLayer = arrowsLayerRef.current;

    if (!map || !conduitsLayer || !forceMainsLayer || !nodesLayer || !arrowsLayer) return;

    conduitsLayer.clearLayers();
    forceMainsLayer.clearLayers();
    arrowsLayer.clearLayers();
    nodesLayer.clearLayers();

    const nodeCoords = new Map<string, [number, number]>();
    network.manholes.forEach((m) => nodeCoords.set(m.id, [m.lat, m.lng]));
    network.wetWells.forEach((w) => nodeCoords.set(w.id, [w.lat, w.lng]));
    network.outfalls.forEach((o) => nodeCoords.set(o.id, [o.lat, o.lng]));

    const applyUpdates = (updates: WastewaterNetworkElement[]) => {
      if (onUpdateElementsBatch) {
        onUpdateElementsBatch(updates);
      } else if (onUpdateElement) {
        updates.forEach((u) => onUpdateElement(u));
      }
    };

    // 1. Draw Gravity Conduits
    network.conduits.forEach((c) => {
      const c1 = nodeCoords.get(c.startNodeId);
      const c2 = nodeCoords.get(c.endNodeId);
      if (!c1 || !c2) return;

      const isSelected = selectedElement?.id === c.id;

      let color = '#38bdf8';
      let weight = Math.max(3, Math.min(8, (c.diameterMm || 250) / 70));

      if (thematicDisplay === 'capacity') {
        const ratio = c.flowDepthRatio ?? 0;
        if (ratio > 1.0) color = '#ef4444';
        else if (ratio > 0.75) color = '#f59e0b';
        else if (ratio > 0.5) color = '#84cc16';
        else color = '#10b981';
      } else if (thematicDisplay === 'velocity') {
        const v = c.actualVelocityMs ?? 0;
        if (v < 0.6 && (c.designFlowLs || 0) > 0.5) color = '#f59e0b';
        else if (v > 3.0) color = '#ef4444';
        else color = '#10b981';
      } else if (thematicDisplay === 'slope') {
        if (c.isReverseSlope) color = '#ef4444';
        else if (c.slopeMPerM < 0.002) color = '#f59e0b';
        else color = '#10b981';
      } else if (thematicDisplay === 'surcharge') {
        color = c.isSurcharged ? '#ef4444' : '#10b981';
      } else if (thematicDisplay === 'h2s-risk') {
        const h2s = (summary?.h2sCorrosionResults || []).find((h) => h.conduitId === c.id);
        if (h2s?.corrosionPotential === 'Severe') color = '#ef4444';
        else if (h2s?.corrosionPotential === 'Moderate') color = '#f59e0b';
        else color = '#10b981';
      } else if (thematicDisplay === 'sizing-status') {
        const opt = (summary?.constraintDesignResults || []).find((o) => o.conduitId === c.id);
        if (opt?.designStatus.includes('Upsize')) color = '#ef4444';
        else if (opt?.designStatus.includes('Steepen')) color = '#f59e0b';
        else if (opt?.designStatus.includes('Flatten') || opt?.designStatus.includes('Cover')) color = '#a855f7';
        else color = '#10b981';
      }

      if (isSelected) {
        color = '#fbbf24';
        weight = Math.max(weight + 2, 5);
      }

      const polyline = L.polyline([c1, c2], {
        color,
        weight,
        opacity: 0.95,
        lineCap: 'round',
      }).addTo(conduitsLayer);

      polyline.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        if (activeTool === 'delete') {
          onDeleteElement(c.id, 'conduit');
        } else {
          onSelectElement(c);
        }
      });

      const conduitH2s = (summary?.h2sCorrosionResults || []).find((h) => h.conduitId === c.id);
      const conduitOpt = (summary?.constraintDesignResults || []).find((o) => o.conduitId === c.id);

      polyline.bindTooltip(
        `<div style="font-family: monospace; font-size: 11px;">
          <strong>${c.label || c.id}</strong><br/>
          Diameter: <strong>${c.diameterMm} mm</strong> (${c.material})<br/>
          Length: ${c.lengthM.toFixed(1)} m | Slope: ${(c.slopeMPerM * 100).toFixed(3)}%<br/>
          ${c.designFlowLs !== undefined ? `Flow Q: <strong>${c.designFlowLs.toFixed(2)} L/s</strong><br/>` : ''}
          ${c.actualVelocityMs !== undefined ? `Velocity: <strong>${c.actualVelocityMs.toFixed(2)} m/s</strong><br/>` : ''}
          ${c.flowDepthRatio !== undefined ? `Fullness d/D: <strong>${c.flowDepthRatio.toFixed(2)}</strong><br/>` : ''}
          ${conduitH2s ? `H2S Risk: <strong>${conduitH2s.corrosionPotential} (Z=${conduitH2s.zFactor})</strong><br/>` : ''}
          ${conduitOpt ? `Sizing: <strong>${conduitOpt.designStatus}</strong>` : ''}
        </div>`,
        { sticky: true }
      );

      // Metric-scaled flow direction arrow in middle of conduit
      const midLat = (c1[0] + c2[0]) / 2;
      const midLng = (c1[1] + c2[1]) / 2;
      const cosLat = Math.max(0.1, Math.cos((midLat * Math.PI) / 180));
      const angle = (Math.atan2(c2[0] - c1[0], (c2[1] - c1[1]) * cosLat) * 180) / Math.PI;

      const arrowIcon = L.divIcon({
        className: 'custom-flow-arrow',
        html: `
          <div style="transform: rotate(${-angle + 90}deg); width: 14px; height: 14px; display: flex; align-items: center; justify-content: center;">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="${color}" stroke="#0a0a0a" stroke-width="2">
              <polygon points="12,2 22,22 12,17 2,22"/>
            </svg>
          </div>
        `,
        iconSize: [14, 14],
        iconAnchor: [7, 7],
      });

      L.marker([midLat, midLng], { icon: arrowIcon, interactive: false }).addTo(arrowsLayer);
    });

    // 2. Draw Force Mains
    network.forceMains.forEach((fm) => {
      const c1 = nodeCoords.get(fm.startNodeId);
      const c2 = nodeCoords.get(fm.endNodeId);
      if (!c1 || !c2) return;

      const isSelected = selectedElement?.id === fm.id;
      const polyline = L.polyline([c1, c2], {
        color: isSelected ? '#fbbf24' : '#a855f7',
        weight: isSelected ? 6 : 4,
        dashArray: '6, 6',
        opacity: 0.95,
      }).addTo(forceMainsLayer);

      polyline.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        if (activeTool === 'delete') {
          onDeleteElement(fm.id, 'force-main');
        } else {
          onSelectElement(fm);
        }
      });

      polyline.bindTooltip(
        `<div style="font-family: monospace; font-size: 11px;">
          <strong>Force Main: ${fm.label || fm.id}</strong><br/>
          Diameter: ${fm.diameterMm} mm (${fm.material})<br/>
          Length: ${fm.lengthM.toFixed(1)} m (C=${fm.cFactor})<br/>
          ${fm.velocityMs !== undefined ? `Velocity: <strong>${fm.velocityMs.toFixed(2)} m/s</strong><br/>` : ''}
          ${fm.frictionHeadlossM !== undefined ? `Friction Loss: <strong>${fm.frictionHeadlossM.toFixed(2)} m</strong>` : ''}
        </div>`,
        { sticky: true }
      );

      const fmLat = c1[0] + (c2[0] - c1[0]) * 0.65;
      const fmLng = c1[1] + (c2[1] - c1[1]) * 0.65;
      const cosLat = Math.max(0.1, Math.cos((fmLat * Math.PI) / 180));
      const angle = (Math.atan2(c2[0] - c1[0], (c2[1] - c1[1]) * cosLat) * 180) / Math.PI;

      const fmArrowIcon = L.divIcon({
        className: 'fm-flow-arrow',
        html: `
          <div style="transform: rotate(${-angle + 90}deg); width: 14px; height: 14px; display: flex; align-items: center; justify-content: center;">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="#a855f7" stroke="#0a0a0a" stroke-width="2">
              <polygon points="12,2 22,22 12,17 2,22"/>
            </svg>
          </div>
        `,
        iconSize: [14, 14],
        iconAnchor: [7, 7],
      });

      L.marker([fmLat, fmLng], { icon: fmArrowIcon, interactive: false }).addTo(arrowsLayer);
    });

    // 3. Draw Pumps
    network.pumps.forEach((pmp) => {
      const c1 = nodeCoords.get(pmp.startNodeId);
      const c2 = nodeCoords.get(pmp.endNodeId);
      if (!c1 || !c2) return;

      const pumpLat = c1[0] + (c2[0] - c1[0]) * 0.25;
      const pumpLng = c1[1] + (c2[1] - c1[1]) * 0.25;
      const isSelected = selectedElement?.id === pmp.id;
      const isRunning = pmp.status === 'ON';
      const isDraggablePump = isSelected && activeTool === 'select';

      const pumpLine = L.polyline([c1, c2], {
        color: isRunning ? '#f59e0b' : '#525252',
        weight: 4,
        dashArray: isRunning ? '3, 4' : '2, 6',
      }).addTo(conduitsLayer);

      pumpLine.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        if (activeTool === 'delete') onDeleteElement(pmp.id, 'pump');
        else onSelectElement(pmp);
      });

      const pumpIcon = L.divIcon({
        className: 'pump-marker-icon',
        html: `
          <div style="
            width: 30px; height: 30px; border-radius: 50%;
            background: #111; border: 2.5px solid ${isSelected ? '#fbbf24' : isRunning ? '#10b981' : '#ef4444'};
            display: flex; align-items: center; justify-content: center;
            box-shadow: ${isSelected ? '0 0 14px rgba(251, 191, 36, 0.8)' : isRunning ? '0 0 12px rgba(16,185,129,0.45)' : '0 2px 6px rgba(0,0,0,0.8)'};
            cursor: ${isDraggablePump ? 'grab' : 'pointer'}; color: ${isRunning ? '#10b981' : '#ef4444'};
            position: relative;
          ">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="12" cy="12" r="8" fill="#1e1e1e" />
              <polygon points="9,8 16,12 9,16" fill="currentColor" stroke="none"/>
            </svg>
            <div style="
              position: absolute; bottom: -8px; left: 50%; transform: translateX(-50%);
              background: #0a0a0a; border: 1px solid ${isRunning ? '#10b981' : '#ef4444'};
              color: ${isRunning ? '#34d399' : '#f87171'}; font-size: 8px; font-weight: bold;
              padding: 0 3px; border-radius: 3px; line-height: 11px; font-family: monospace;
              white-space: nowrap; pointer-events: none;
            ">PUMP</div>
          </div>
        `,
        iconSize: [30, 30],
        iconAnchor: [15, 15],
      });

      const pumpMarker = L.marker([pumpLat, pumpLng], {
        icon: pumpIcon,
        draggable: isDraggablePump,
        zIndexOffset: isSelected ? 1500 : 500,
      }).addTo(nodesLayer);

      if (isDraggablePump) {
        pumpMarker.on('dragend', async (e) => {
          const newPos = (e.target as L.Marker).getLatLng();
          const dLat = newPos.lat - pumpLat;
          const dLng = newPos.lng - pumpLng;
          const n1 =
            network.wetWells.find((w) => w.id === pmp.startNodeId) ||
            network.manholes.find((m) => m.id === pmp.startNodeId);
          const n2 =
            network.outfalls.find((o) => o.id === pmp.endNodeId) ||
            network.manholes.find((m) => m.id === pmp.endNodeId) ||
            network.wetWells.find((w) => w.id === pmp.endNodeId);

          if (!n1 || !n2) return;
          const n1Lat = Math.round((n1.lat + dLat) * 1000000) / 1000000;
          const n1Lng = Math.round((n1.lng + dLng) * 1000000) / 1000000;
          const n2Lat = Math.round((n2.lat + dLat) * 1000000) / 1000000;
          const n2Lng = Math.round((n2.lng + dLng) * 1000000) / 1000000;

          const shiftNodeWithElev = (
            node: WastewaterManhole | WastewaterWetWell | WastewaterOutfall,
            lat: number,
            lng: number,
            elev: number | null
          ): WastewaterNetworkElement => {
            if (elev === null) return { ...node, lat, lng };
            const rounded = Math.round(elev * 10) / 10;
            if (node.type === 'wet-well') {
              const depth = node.rimElevation - node.floorElevation;
              const minOff = node.minWaterLevelM - node.floorElevation;
              const maxOff = node.maxWaterLevelM - node.floorElevation;
              const alarmOff = node.alarmLevelM - node.floorElevation;
              const floor = Math.round((rounded - depth) * 10) / 10;
              return {
                ...node,
                lat,
                lng,
                rimElevation: rounded,
                floorElevation: floor,
                minWaterLevelM: Math.round((floor + minOff) * 10) / 10,
                maxWaterLevelM: Math.round((floor + maxOff) * 10) / 10,
                alarmLevelM: Math.round((floor + alarmOff) * 10) / 10,
              };
            }
            if (node.type === 'manhole') {
              return {
                ...node,
                lat,
                lng,
                rimElevation: rounded,
                invertElevation: Math.round((rounded - node.depth) * 10) / 10,
              };
            }
            const twlOff = node.receivingWaterElevation - node.invertElevation;
            const newInv = Math.round((rounded - 1.0) * 10) / 10;
            return {
              ...node,
              lat,
              lng,
              invertElevation: newInv,
              receivingWaterElevation: Math.round((newInv + twlOff) * 10) / 10,
            };
          };

          applyUpdates([
            { ...n1, lat: n1Lat, lng: n1Lng },
            { ...n2, lat: n2Lat, lng: n2Lng },
          ]);

          const [e1, e2] = await Promise.all([
            sampleWastewaterGroundElevation(n1Lat, n1Lng),
            sampleWastewaterGroundElevation(n2Lat, n2Lng),
          ]);
          if (e1 !== null || e2 !== null) {
            applyUpdates([
              shiftNodeWithElev(n1, n1Lat, n1Lng, e1),
              shiftNodeWithElev(n2, n2Lat, n2Lng, e2),
            ]);
          }
        });
      }

      pumpMarker.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        if (activeTool === 'delete') onDeleteElement(pmp.id, 'pump');
        else onSelectElement(pmp);
      });

      const opQ = isRunning ? (pmp.operatingFlowLs ?? pmp.ratedDischargeLs) : 0;
      const opH = isRunning ? (pmp.operatingHeadM ?? pmp.dynamicHeadM) : 0;

      pumpMarker.bindTooltip(
        `<div style="font-family: monospace; font-size: 11px;">
          <strong>Pump: ${pmp.label || pmp.id}</strong><br/>
          Status: <strong style="color: ${isRunning ? '#10b981' : '#ef4444'};">${isRunning ? 'RUNNING (ONLINE)' : 'STOPPED (OFFLINE)'}</strong><br/>
          Operating Q: <strong>${opQ.toFixed(1)} L/s</strong> (Rated ${pmp.ratedDischargeLs})<br/>
          Operating Head: <strong>${opH.toFixed(1)} m</strong> (Rated ${pmp.dynamicHeadM})<br/>
          Power: ${pmp.powerKw ?? 0} kW
        </div>`,
        { sticky: true }
      );
    });

    // 4. Draw Wet Wells
    network.wetWells.forEach((w) => {
      const isSelected = selectedElement?.id === w.id;
      const isPending = pendingStartNode === w.id;
      const isDraggableWW = isSelected && activeTool === 'select';

      const wetWellIcon = L.divIcon({
        className: 'wetwell-marker',
        html: `
          <div style="
            width: 28px; height: 28px; border-radius: 4px;
            background: #0ea5e9; border: ${isSelected ? '3px solid #fbbf24' : isPending ? '2px solid #fbbf24' : '2px solid #ffffff'};
            display: flex; align-items: center; justify-content: center;
            box-shadow: ${isSelected ? '0 0 14px rgba(251, 191, 36, 0.8)' : '0 2px 8px rgba(0,0,0,0.6)'};
            cursor: ${isDraggableWW ? 'grab' : 'pointer'}; color: white;
            font-size: 10px; font-weight: bold;
          ">
            W
          </div>
        `,
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });

      const marker = L.marker([w.lat, w.lng], {
        icon: wetWellIcon,
        draggable: isDraggableWW,
        zIndexOffset: isSelected ? 1500 : 400,
      }).addTo(nodesLayer);

      if (isDraggableWW) {
        marker.on('dragend', async (e) => {
          const newPos = (e.target as L.Marker).getLatLng();
          const newLat = Math.round(newPos.lat * 1000000) / 1000000;
          const newLng = Math.round(newPos.lng * 1000000) / 1000000;
          if (onUpdateElement) {
            onUpdateElement({ ...w, lat: newLat, lng: newLng });
            const newElev = await sampleWastewaterGroundElevation(newLat, newLng);
            if (newElev !== null) {
              const roundedRim = Math.round(newElev * 10) / 10;
              const depth = Math.max(2, w.rimElevation - w.floorElevation);
              const minOff = w.minWaterLevelM - w.floorElevation;
              const maxOff = w.maxWaterLevelM - w.floorElevation;
              const alarmOff = w.alarmLevelM - w.floorElevation;
              const floor = Math.round((roundedRim - depth) * 10) / 10;
              onUpdateElement({
                ...w,
                lat: newLat,
                lng: newLng,
                rimElevation: roundedRim,
                floorElevation: floor,
                minWaterLevelM: Math.round((floor + minOff) * 10) / 10,
                maxWaterLevelM: Math.round((floor + maxOff) * 10) / 10,
                alarmLevelM: Math.round((floor + alarmOff) * 10) / 10,
              });
            }
          }
        });
      }

      marker.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        handleNodeClick(w.id, 'wet-well');
      });

      marker.bindTooltip(
        `<div style="font-family: monospace; font-size: 11px;">
          <strong>Wet Well: ${w.label || w.id}</strong><br/>
          Rim Elev: <strong>${w.rimElevation.toFixed(2)} m MSL</strong><br/>
          Floor Elev: <strong>${w.floorElevation.toFixed(2)} m MSL</strong><br/>
          Active Storage: ${w.storageVolumeM3} m³ (${w.diameterM}m Dia)
        </div>`,
        { sticky: true }
      );
    });

    // 5. Draw Outfalls
    network.outfalls.forEach((o) => {
      const isSelected = selectedElement?.id === o.id;
      const isPending = pendingStartNode === o.id;
      const isDraggableOut = isSelected && activeTool === 'select';

      const outfallIcon = L.divIcon({
        className: 'outfall-marker',
        html: `
          <div style="
            width: 28px; height: 28px; border-radius: 6px;
            background: #10b981; border: ${isSelected ? '3px solid #fbbf24' : isPending ? '2px solid #fbbf24' : '2px solid #ffffff'};
            display: flex; align-items: center; justify-content: center;
            box-shadow: ${isSelected ? '0 0 14px rgba(251, 191, 36, 0.8)' : '0 2px 8px rgba(0,0,0,0.6)'};
            cursor: ${isDraggableOut ? 'grab' : 'pointer'}; color: #0a0a0a;
            font-size: 9px; font-weight: bold;
          ">
            OUT
          </div>
        `,
        iconSize: [28, 28],
        iconAnchor: [14, 14],
      });

      const marker = L.marker([o.lat, o.lng], {
        icon: outfallIcon,
        draggable: isDraggableOut,
        zIndexOffset: isSelected ? 1500 : 400,
      }).addTo(nodesLayer);

      if (isDraggableOut) {
        marker.on('dragend', async (e) => {
          const newPos = (e.target as L.Marker).getLatLng();
          const newLat = Math.round(newPos.lat * 1000000) / 1000000;
          const newLng = Math.round(newPos.lng * 1000000) / 1000000;
          if (onUpdateElement) {
            onUpdateElement({ ...o, lat: newLat, lng: newLng });
            const newElev = await sampleWastewaterGroundElevation(newLat, newLng);
            if (newElev !== null) {
              const twlOffset = o.receivingWaterElevation - o.invertElevation;
              const inv = Math.round((newElev - 1.0) * 10) / 10;
              onUpdateElement({
                ...o,
                lat: newLat,
                lng: newLng,
                invertElevation: inv,
                receivingWaterElevation: Math.round((inv + twlOffset) * 10) / 10,
              });
            }
          }
        });
      }

      marker.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        handleNodeClick(o.id, 'outfall');
      });

      marker.bindTooltip(
        `<div style="font-family: monospace; font-size: 11px;">
          <strong>Outfall: ${o.label || o.id}</strong><br/>
          Invert Elev: <strong>${o.invertElevation.toFixed(2)} m MSL</strong><br/>
          Receiving Water: ${o.receivingWaterElevation.toFixed(2)} m MSL<br/>
          ${o.totalDischargeLs !== undefined ? `Total Flow: <strong>${o.totalDischargeLs.toFixed(2)} L/s</strong>` : ''}
        </div>`,
        { sticky: true }
      );
    });

    // 6. Draw Manholes
    network.manholes.forEach((m) => {
      const isSelected = selectedElement?.id === m.id;
      const isPending = pendingStartNode === m.id;
      const isDraggableMH = isSelected && activeTool === 'select';

      const isGeyserRisk = m.geyserRisk === 'Critical' || m.geyserRisk === 'Severe';

      let nodeColor = '#f59e0b';
      if (isGeyserRisk) {
        nodeColor = '#ec4899';
      } else if (m.isFlooding) {
        nodeColor = '#ef4444';
      } else if (m.isSurcharged) {
        nodeColor = '#f97316';
      } else if (thematicDisplay === 'depth') {
        nodeColor = m.depth > 5.0 ? '#8b5cf6' : m.depth > 3.0 ? '#3b82f6' : '#10b981';
      }

      const size = isSelected || isPending ? 18 : isGeyserRisk ? 17 : 14;

      const haloStyle = isGeyserRisk
        ? 'box-shadow: 0 0 16px rgba(236, 72, 153, 0.95); border: 2.5px solid #f472b6;'
        : m.isFlooding
        ? 'box-shadow: 0 0 14px rgba(239, 68, 68, 0.9); border: 2.5px solid #f87171;'
        : m.isSurcharged
        ? 'box-shadow: 0 0 12px rgba(249, 115, 22, 0.85); border: 2.5px solid #fb923c;'
        : isSelected
        ? 'box-shadow: 0 0 14px rgba(251, 191, 36, 0.8); border: 3px solid #fbbf24;'
        : isPending
        ? 'box-shadow: 0 2px 6px rgba(0,0,0,0.8); border: 2px solid #fbbf24;'
        : 'box-shadow: 0 2px 6px rgba(0,0,0,0.8); border: 2px solid #ffffff;';

      const manholeIcon = L.divIcon({
        className: 'manhole-marker',
        html: `
          <div style="
            width: ${size}px; height: ${size}px; border-radius: 50%;
            background: ${nodeColor};
            ${haloStyle}
            cursor: ${isDraggableMH ? 'grab' : 'pointer'};
            transition: transform 0.1s ease;
          "></div>
        `,
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
      });

      const marker = L.marker([m.lat, m.lng], {
        icon: manholeIcon,
        draggable: isDraggableMH,
        zIndexOffset: isSelected ? 1500 : 300,
      }).addTo(nodesLayer);

      if (isDraggableMH) {
        marker.on('dragend', async (e) => {
          const newPos = (e.target as L.Marker).getLatLng();
          const newLat = Math.round(newPos.lat * 1000000) / 1000000;
          const newLng = Math.round(newPos.lng * 1000000) / 1000000;
          if (onUpdateElement) {
            onUpdateElement({ ...m, lat: newLat, lng: newLng });
            const newElev = await sampleWastewaterGroundElevation(newLat, newLng);
            if (newElev !== null) {
              const roundedRim = Math.round(newElev * 10) / 10;
              const depth = m.depth ?? 2.5;
              onUpdateElement({
                ...m,
                lat: newLat,
                lng: newLng,
                rimElevation: roundedRim,
                invertElevation: Math.round((roundedRim - depth) * 10) / 10,
              });
            }
          }
        });
      }

      marker.on('click', (e) => {
        L.DomEvent.stopPropagation(e);
        handleNodeClick(m.id, 'manhole');
      });

      const airPressHtml =
        typeof m.peakAirPressureKPa === 'number'
          ? ` · P_air = ${m.peakAirPressureKPa.toFixed(1)} kPa`
          : '';

      marker.bindTooltip(
        `<div style="font-family: monospace; font-size: 11px;">
          <strong>Manhole: ${m.label || m.id}</strong><br/>
          ${isGeyserRisk ? `<span style="color:#ec4899; font-weight: bold;">TWO-PHASE AIR GEYSER RISK (${(m.geyserRisk || 'severe').toUpperCase()})${airPressHtml}</span><br/>` : ''}
          ${m.isSurcharged && !m.isFlooding ? '<span style="color:#f97316; font-weight: bold;">PRESSURIZED SURCHARGE (d &gt; D)</span><br/>' : ''}
          Rim Elev: <strong>${m.rimElevation.toFixed(2)} m MSL</strong><br/>
          Invert Elev: <strong>${m.invertElevation.toFixed(2)} m MSL</strong><br/>
          Depth: ${m.depth.toFixed(2)} m<br/>
          Contributing Pop: ${m.population.toLocaleString()} Capita<br/>
          ${m.peakSanitaryFlowLs !== undefined ? `Peak Flow: <strong>${m.peakSanitaryFlowLs.toFixed(2)} L/s</strong><br/>` : ''}
          ${m.waterElevationM !== undefined ? `HGL: <strong>${m.waterElevationM.toFixed(2)} m</strong>` : ''}
          ${m.isFlooding ? '<br/><strong style="color: #ef4444;">SURFACE FLOODING</strong>' : ''}
        </div>`,
        { sticky: true }
      );
    });
  }, [
    network,
    summary,
    thematicDisplay,
    selectedElement,
    pendingStartNode,
    activeTool,
    handleNodeClick,
    onDeleteElement,
    onSelectElement,
    onUpdateElement,
    onUpdateElementsBatch,
  ]);

  return (
    <div className="flex-1 h-full relative overflow-hidden bg-[#0a0a0a]">
      <div ref={mapContainerRef} className="w-full h-full" />

      {activeTool === 'add-pump' && !pendingStartNode && (
        <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 bg-[#171717] border border-amber-500/60 px-4 py-1.5 rounded-full shadow-2xl flex items-center gap-2 text-xs font-mono text-white backdrop-blur">
          <span className="w-2 h-2 rounded-full bg-amber-400" />
          <span>Pump Tool Active: Click wet well then discharge node, or click ground to place lift station.</span>
        </div>
      )}

      {pendingStartNode && (
        <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 bg-[#171717] border border-amber-500/60 px-4 py-1.5 rounded-full shadow-2xl flex items-center gap-2 text-xs font-mono text-white backdrop-blur">
          <span className="w-2 h-2 rounded-full bg-amber-400" />
          <span>
            {activeTool === 'profile-select' ? 'Profile Route' : 'Connecting'} from{' '}
            <strong>{pendingStartNode}</strong>: click target node to finish
          </span>
          <button
            onClick={() => setPendingStartNode(null)}
            className="ml-2 text-xs text-[#737373] hover:text-white cursor-pointer"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Map Controls Float */}
      <div className="absolute bottom-4 right-4 z-20 flex flex-col items-end gap-2">
        <button
          onClick={handleZoomToFit}
          className="p-2 rounded-lg bg-[#111]/90 hover:bg-[#1c1c1c] border border-[#222] text-[#d1d5db] hover:text-white shadow-xl transition-colors cursor-pointer"
          title="Zoom to Fit Network Extents"
        >
          <Crosshair className="w-4 h-4 text-amber-500" />
        </button>

        {mouseCoords && (
          <div className="px-2.5 py-1 rounded bg-[#0a0a0a]/90 border border-[#222] text-[10px] font-mono text-[#737373] shadow-md backdrop-blur">
            {mouseCoords.lat.toFixed(5)}° N, {mouseCoords.lng.toFixed(5)}° E
          </div>
        )}
      </div>

      {/* Thematic Legends */}
      {thematicDisplay === 'capacity' && (
        <div className="absolute bottom-4 left-4 z-20 bg-[#111]/95 border border-[#222] rounded-lg p-2.5 text-[11px] font-mono shadow-xl backdrop-blur flex flex-col gap-1">
          <span className="text-[10px] uppercase font-tech text-[#737373] font-bold">
            Fullness Legend (d/D)
          </span>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#10b981]" /><span>&lt; 0.50 (Low)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#84cc16]" /><span>0.50 – 0.75 (Optimal)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#f59e0b]" /><span>0.75 – 1.00 (High)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#ef4444]" /><span>&gt; 1.00 (Surcharged)</span></div>
        </div>
      )}

      {thematicDisplay === 'velocity' && (
        <div className="absolute bottom-4 left-4 z-20 bg-[#111]/95 border border-[#222] rounded-lg p-2.5 text-[11px] font-mono shadow-xl backdrop-blur flex flex-col gap-1">
          <span className="text-[10px] uppercase font-tech text-[#737373] font-bold">
            Velocity Legend (m/s)
          </span>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#f59e0b]" /><span>&lt; 0.6 m/s (Sub-cleansing)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#10b981]" /><span>0.6 – 3.0 m/s (Optimal)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#ef4444]" /><span>&gt; 3.0 m/s (High Scour)</span></div>
        </div>
      )}

      {thematicDisplay === 'depth' && (
        <div className="absolute bottom-4 left-4 z-20 bg-[#111]/95 border border-[#222] rounded-lg p-2.5 text-[11px] font-mono shadow-xl backdrop-blur flex flex-col gap-1">
          <span className="text-[10px] uppercase font-tech text-[#737373] font-bold">
            Manhole Depth Legend (m)
          </span>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-3 h-3 rounded-full bg-[#10b981] inline-block" /><span>&le; 3.0 m (Shallow)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-3 h-3 rounded-full bg-[#3b82f6] inline-block" /><span>3.0 – 5.0 m (Medium)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-3 h-3 rounded-full bg-[#8b5cf6] inline-block" /><span>&gt; 5.0 m (Deep Excavation)</span></div>
        </div>
      )}

      {thematicDisplay === 'slope' && (
        <div className="absolute bottom-4 left-4 z-20 bg-[#111]/95 border border-[#222] rounded-lg p-2.5 text-[11px] font-mono shadow-xl backdrop-blur flex flex-col gap-1">
          <span className="text-[10px] uppercase font-tech text-[#737373] font-bold">
            Conduit Slope Legend (%)
          </span>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#10b981]" /><span>&ge; 0.20% (Adequate)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#f59e0b]" /><span>0 – 0.20% (Mild / Flat)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#ef4444]" /><span>&le; 0% (Reverse Slope)</span></div>
        </div>
      )}

      {thematicDisplay === 'surcharge' && (
        <div className="absolute bottom-4 left-4 z-20 bg-[#111]/95 border border-[#222] rounded-lg p-2.5 text-[11px] font-mono shadow-xl backdrop-blur flex flex-col gap-1">
          <span className="text-[10px] uppercase font-tech text-[#737373] font-bold">
            Surcharge &amp; Flooding Legend
          </span>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#10b981]" /><span>Free-Flow Gravity Pipe</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#ef4444]" /><span>Surcharged Pipe / Flooded Node</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-3 h-3 rounded-full bg-[#f97316] inline-block" /><span>Surcharged Manhole</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-3 h-3 rounded-full bg-[#ec4899] inline-block" /><span>Geyser Air Risk</span></div>
        </div>
      )}

      {thematicDisplay === 'h2s-risk' && (
        <div className="absolute bottom-4 left-4 z-20 bg-[#111]/95 border border-[#222] rounded-lg p-2.5 text-[11px] font-mono shadow-xl backdrop-blur flex flex-col gap-1">
          <span className="text-[10px] uppercase font-tech text-[#737373] font-bold">
            H2S Corrosion Risk Legend (Pomeroy Z)
          </span>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#10b981]" /><span>Z &lt; 5000 (Low Risk)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#f59e0b]" /><span>5000 - 10000 (Moderate Risk)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#ef4444]" /><span>Z &gt; 10000 (Severe Corrosion)</span></div>
        </div>
      )}

      {thematicDisplay === 'sizing-status' && (
        <div className="absolute bottom-4 left-4 z-20 bg-[#111]/95 border border-[#222] rounded-lg p-2.5 text-[11px] font-mono shadow-xl backdrop-blur flex flex-col gap-1">
          <span className="text-[10px] uppercase font-tech text-[#737373] font-bold">
            Sizing Optimization Legend
          </span>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#10b981]" /><span>Optimal (Capacity &amp; Velocity OK)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#ef4444]" /><span>Upsize Required (d/D Exceeded)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#f59e0b]" /><span>Steepen Slope (V &lt; 0.60 m/s)</span></div>
          <div className="flex items-center gap-1.5 text-xs"><span className="w-4 h-1 bg-[#a855f7]" /><span>Flatten Slope / Cover Check</span></div>
        </div>
      )}
    </div>
  );
};
