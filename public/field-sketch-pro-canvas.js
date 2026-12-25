/**
 * RankHub Sketch Pro Canvas, Blueprint Calibration, Photo Pins, Scope Assemblies & Print Export (v2.1)
 * Isomorphic UMD (Browser + Node) — Zero external dependencies, CSP-clean.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./field-sketch-pro-engine.js'));
  } else {
    root.RankHubSketchProCanvas = factory(root.RankHubSketchPro);
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function (Engine) {
  'use strict';

  function escHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function round2(n) {
    return Engine ? Engine.round2(n) : Math.round((Number(n) || 0) * 100) / 100;
  }

  // --- 1. Wall-to-Wall Room Snapping (Zero Gaps / Zero Overlaps) ---

  function snapRoomToAdjacentWall(movingRoom, existingRooms, toleranceIn) {
    const tol = Number(toleranceIn) || 12;
    let x = Number(movingRoom.x) || 0;
    let y = Number(movingRoom.y) || 0;
    const w = Number(movingRoom.wIn) || 120;
    const h = Number(movingRoom.hIn) || 120;
    let snappedTo = null;

    for (const other of existingRooms || []) {
      if (other.id === movingRoom.id || other.levelId !== movingRoom.levelId) continue;
      const ox = Number(other.x) || 0;
      const oy = Number(other.y) || 0;
      const ow = Number(other.wIn) || 120;
      const oh = Number(other.hIn) || 120;

      // Snap left edge of movingRoom to right edge of other
      if (Math.abs(x - (ox + ow)) <= tol) {
        x = ox + ow;
        snappedTo = { roomId: other.id, edge: 'east' };
      } else if (Math.abs((x + w) - ox) <= tol) {
        x = ox - w;
        snappedTo = { roomId: other.id, edge: 'west' };
      }

      // Snap top edge of movingRoom to bottom edge of other
      if (Math.abs(y - (oy + oh)) <= tol) {
        y = oy + oh;
        snappedTo = { roomId: other.id, edge: 'south' };
      } else if (Math.abs((y + h) - oy) <= tol) {
        y = oy - h;
        snappedTo = { roomId: other.id, edge: 'north' };
      }

      // Align top/left flush when snapping adjacent
      if (snappedTo && Math.abs(y - oy) <= tol) y = oy;
      if (snappedTo && Math.abs(x - ox) <= tol) x = ox;
    }

    return { x: round2(x), y: round2(y), snapped: Boolean(snappedTo), snappedTo };
  }

  // --- 2. Fixture Drag, Rotate & Snap-to-Nearest-Wall ---

  function snapFixtureToWall(fixture, room, marginIn) {
    if (!room) return { x: fixture.x, y: fixture.y, rotationDeg: fixture.rotationDeg || 0, wall: null };
    const m = Number(marginIn) || 0;
    const rw = Number(room.wIn) || 120;
    const rh = Number(room.hIn) || 120;
    const fw = Number(fixture.wIn) || 24;
    const fd = Number(fixture.dIn) || 24;
    const fx = Number(fixture.x) || 0;
    const fy = Number(fixture.y) || 0;

    const dists = [
      { wall: 'north', d: Math.abs(fy), x: Math.max(m, Math.min(rw - fw - m, fx)), y: m, rot: 0 },
      { wall: 'south', d: Math.abs(rh - (fy + fd)), x: Math.max(m, Math.min(rw - fw - m, fx)), y: Math.max(m, rh - fd - m), rot: 180 },
      { wall: 'west', d: Math.abs(fx), x: m, y: Math.max(m, Math.min(rh - fd - m, fy)), rot: 90 },
      { wall: 'east', d: Math.abs(rw - (fx + fw)), x: Math.max(m, rw - fw - m), y: Math.max(m, Math.min(rh - fd - m, fy)), rot: 270 }
    ];
    dists.sort((a, b) => a.d - b.d);
    const best = dists[0];
    return { x: round2(best.x), y: round2(best.y), rotationDeg: best.rot, wall: best.wall };
  }

  function rotateFixture(fixture, deltaDeg) {
    const step = Number(deltaDeg) || 90;
    const next = (((Number(fixture.rotationDeg) || 0) + step) % 360 + 360) % 360;
    return Object.assign({}, fixture, { rotationDeg: next });
  }

  // --- 3. Blueprint / PDF 2-Point Scale Calibration ---

  function calibrateBlueprintScale(p1, p2, realDistanceInput) {
    const dx = (Number(p2.x) || 0) - (Number(p1.x) || 0);
    const dy = (Number(p2.y) || 0) - (Number(p1.y) || 0);
    const pixelDistance = Math.hypot(dx, dy);
    const realInches = Engine ? Engine.parseFtIn(realDistanceInput) : Number(realDistanceInput) || 0;
    if (pixelDistance <= 0 || realInches <= 0) {
      throw new Error('Calibration requires two distinct points and a positive real-world distance.');
    }
    const pixelsPerInch = pixelDistance / realInches;
    return {
      pixelDistance: round2(pixelDistance),
      realInches: round2(realInches),
      pixelsPerInch: Math.round(pixelsPerInch * 10000) / 10000,
      pixelsPerFoot: round2(pixelsPerInch * 12)
    };
  }

  function pixelsToInches(pixels, calibration) {
    if (!calibration || !calibration.pixelsPerInch) throw new Error('Missing blueprint calibration.');
    return round2((Number(pixels) || 0) / calibration.pixelsPerInch);
  }

  // --- 4. Photo Pins on Floor Plan ---

  function createPhotoPinStore() {
    let seq = 1;
    const pins = [];
    return {
      addPin(spec) {
        if (!spec || !spec.roomId) throw new Error('Photo pin requires a roomId.');
        const pin = {
          id: `pin_${seq++}`,
          roomId: spec.roomId,
          levelId: spec.levelId || 'lvl_1',
          x: round2(Number(spec.x) || 24),
          y: round2(Number(spec.y) || 24),
          tag: spec.tag || 'General', // 'Mold' | 'Water' | 'Structural' | 'Before' | 'After' | 'General'
          caption: String(spec.caption || 'Jobsite photo').trim(),
          photoId: spec.photoId || null,
          recordedAt: spec.recordedAt || new Date().toISOString()
        };
        pins.push(pin);
        return pin;
      },
      removePin(pinId) {
        const idx = pins.findIndex((p) => p.id === pinId);
        if (idx === -1) return false;
        pins.splice(idx, 1);
        return true;
      },
      listPins(roomId) {
        return roomId ? pins.filter((p) => p.roomId === roomId) : pins.slice();
      }
    };
  }

  // --- 5. 1-Tap Scope Assemblies / Macros (Zero Invented Prices) ---

  const SCOPE_ASSEMBLIES = Object.freeze({
    flood_cut_2ft_pkg: {
      key: 'flood_cut_2ft_pkg',
      label: 'Standard 2\' Flood Cut & Dry-Out Package',
      trade: 'Mold & Mitigation',
      buildLines(room, geom, extras) {
        const wallLF = (extras && Number(extras.affectedWallLF)) || geom.baseboardLF;
        const cutSF = round2(wallLF * 2);
        return [
          { trade: 'Mold & Mitigation', description: `${room.name} — Remove wet drywall (2' flood cut)`, qty: cutSF, unit: 'SF', unit_price_cents: null },
          { trade: 'Mold & Mitigation', description: `${room.name} — Remove & bag wet insulation (2' height)`, qty: cutSF, unit: 'SF', unit_price_cents: null },
          { trade: 'Mold & Mitigation', description: `${room.name} — Detach / dispose affected baseboard`, qty: wallLF, unit: 'LF', unit_price_cents: null },
          { trade: 'Mold & Mitigation', description: `${room.name} — Apply antimicrobial to framing & floor`, qty: round2(cutSF + geom.floorSF), unit: 'SF', unit_price_cents: null },
          { trade: 'Drywall & Paint', description: `${room.name} — Hang, tape & finish replacement drywall (2' patch)`, qty: round2(cutSF * 1.12), unit: 'SF', unit_price_cents: null },
          { trade: 'Trim & Carpentry', description: `${room.name} — Install replacement baseboard (+10% waste)`, qty: round2(wallLF * 1.1), unit: 'LF', unit_price_cents: null },
          { trade: 'Drywall & Paint', description: `${room.name} — Prime & paint repaired walls`, qty: geom.netWallSF, unit: 'SF', unit_price_cents: null }
        ];
      }
    },
    tub_to_shower_pkg: {
      key: 'tub_to_shower_pkg',
      label: 'Full Tub-to-Shower Conversion',
      trade: 'Remodel',
      buildLines(room, geom) {
        return [
          { trade: 'Demo', description: `${room.name} — Demo existing bathtub & surround`, qty: 1, unit: 'EA', unit_price_cents: null },
          { trade: 'Plumbing', description: `${room.name} — Convert drain & rough-in shower valve`, qty: 1, unit: 'EA', unit_price_cents: null },
          { trade: 'Tile & Waterproofing', description: `${room.name} — Waterproof shower walls & pan`, qty: 85, unit: 'SF', unit_price_cents: null },
          { trade: 'Flooring', description: `${room.name} — Bathroom floor tile (+15% waste)`, qty: round2(geom.floorSF * 1.15), unit: 'SF', unit_price_cents: null },
          { trade: 'Glass & Trim', description: `${room.name} — Frameless shower glass door install`, qty: 1, unit: 'EA', unit_price_cents: null }
        ];
      }
    },
    kitchen_refresh_pkg: {
      key: 'kitchen_refresh_pkg',
      label: 'Kitchen Remodel Scope Bundle',
      trade: 'Remodel',
      buildLines(room, geom, extras) {
        const cabLF = (extras && Number(extras.cabinetLF)) || round2(geom.perimeterLF * 0.45);
        return [
          { trade: 'Cabinetry', description: `${room.name} — Remove & replace base + upper cabinets`, qty: cabLF, unit: 'LF', unit_price_cents: null },
          { trade: 'Countertops', description: `${room.name} — Countertop fabrication & install (2' depth)`, qty: round2(cabLF * 2), unit: 'SF', unit_price_cents: null },
          { trade: 'Tile & Backsplash', description: `${room.name} — Tile backsplash (18" height + 15% waste)`, qty: round2(cabLF * 1.5 * 1.15), unit: 'SF', unit_price_cents: null },
          { trade: 'Flooring', description: `${room.name} — Kitchen flooring (+10% waste)`, qty: round2(geom.floorSF * 1.1), unit: 'SF', unit_price_cents: null },
          { trade: 'Drywall & Paint', description: `${room.name} — Paint kitchen walls & ceiling`, qty: round2(geom.netWallSF + geom.ceilingSF), unit: 'SF', unit_price_cents: null }
        ];
      }
    },
    mold_remediation_full_pkg: {
      key: 'mold_remediation_full_pkg',
      label: 'IICRC S520 Mold Remediation Package',
      trade: 'Mold & Mitigation',
      buildLines(room, geom, extras) {
        const days = (extras && Number(extras.days)) || 3;
        return [
          { trade: 'Mold & Mitigation', description: `${room.name} — 6-mil poly containment barrier w/ zipper`, qty: round2(geom.perimeterLF * 0.35), unit: 'LF', unit_price_cents: null },
          { trade: 'Mold & Mitigation', description: `${room.name} — Negative air / HEPA air scrubber (${days} days)`, qty: days, unit: 'DAY', unit_price_cents: null },
          { trade: 'Mold & Mitigation', description: `${room.name} — Commercial LGR dehumidifier (${days} days)`, qty: days, unit: 'DAY', unit_price_cents: null },
          { trade: 'Mold & Mitigation', description: `${room.name} — HEPA vacuum & damp wipe affected surfaces`, qty: round2(geom.floorSF + geom.netWallSF), unit: 'SF', unit_price_cents: null },
          { trade: 'Mold & Mitigation', description: `${room.name} — Antimicrobial botanical treatment`, qty: round2(geom.floorSF + geom.netWallSF), unit: 'SF', unit_price_cents: null }
        ];
      }
    },
    interior_repaint_pkg: {
      key: 'interior_repaint_pkg',
      label: 'Full Room Interior Repaint (Walls, Ceiling, Trim)',
      trade: 'Drywall & Paint',
      buildLines(room, geom) {
        return [
          { trade: 'Drywall & Paint', description: `${room.name} — Mask floors & prep walls`, qty: geom.floorSF, unit: 'SF', unit_price_cents: null },
          { trade: 'Drywall & Paint', description: `${room.name} — Paint walls (2 coats, minus openings)`, qty: geom.netWallSF, unit: 'SF', unit_price_cents: null },
          { trade: 'Drywall & Paint', description: `${room.name} — Paint ceiling (${room.ceilingType})`, qty: geom.ceilingSF, unit: 'SF', unit_price_cents: null },
          { trade: 'Drywall & Paint', description: `${room.name} — Paint baseboard trim`, qty: geom.baseboardLF, unit: 'LF', unit_price_cents: null }
        ];
      }
    }
  });

  function applyScopeAssembly(assemblyKey, room, extras) {
    const def = SCOPE_ASSEMBLIES[assemblyKey];
    if (!def) throw new Error(`Unknown scope assembly: ${assemblyKey}`);
    if (!room) throw new Error('Scope assembly requires a room.');
    const geom = Engine.computeRoomGeometry(room);
    const lines = def.buildLines(room, geom, extras).map((l, idx) => Object.assign({}, l, {
      id: `asm_${assemblyKey}_${room.id}_${idx + 1}`,
      roomId: room.id,
      roomName: room.name,
      assemblyKey,
      unit_price_cents: null, // Hard guardrail: NEVER invent prices
      price_display: 'Set price'
    }));
    return {
      assemblyKey: def.key,
      label: def.label,
      roomId: room.id,
      roomName: room.name,
      lines
    };
  }

  // --- 6. Live Architectural 2D SVG Renderer (Rooms, Door Arcs, Fixtures, Wet Zones, Photo Pins) ---

  function renderFloorPlanSvg(sessionState, options) {
    const opts = options || {};
    const scale = Number(opts.scalePxPerInch) || 2; // 2px per inch -> 12' = 288px
    const pad = 64;
    const levelId = opts.levelId || sessionState.activeLevelId;
    const rooms = (sessionState.rooms || []).filter((r) => !levelId || r.levelId === levelId);
    const fixtures = (sessionState.fixtures || []).filter((f) => !levelId || f.levelId === levelId);
    const wetZones = (sessionState.wetZones || []).filter((z) => !levelId || z.levelId === levelId);
    const pins = Array.isArray(opts.photoPins) ? opts.photoPins.filter((p) => !levelId || p.levelId === levelId) : [];
    const readings = sessionState.moistureReadings || [];

    let maxX = 360;
    let maxY = 260;
    for (const r of rooms) {
      maxX = Math.max(maxX, ((Number(r.x) || 0) + (Number(r.wIn) || 120)) * scale + pad * 2);
      maxY = Math.max(maxY, ((Number(r.y) || 0) + (Number(r.hIn) || 120)) * scale + pad * 2);
    }

    const parts = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${Math.ceil(maxX)} ${Math.ceil(maxY)}" width="100%" class="rh-sketch-svg" role="img" aria-label="Floor plan drawing">`);
    parts.push('<defs><pattern id="rh-grid" width="24" height="24" patternUnits="userSpaceOnUse"><path d="M 24 0 L 0 0 0 24" fill="none" stroke="#e2e8f0" stroke-width="1"/></pattern></defs>');
    parts.push(`<rect x="0" y="0" width="${Math.ceil(maxX)}" height="${Math.ceil(maxY)}" fill="url(#rh-grid)"/>`);
    if (opts.blueprintImageUrl) {
      const bpOpacity = opts.blueprintOpacity != null ? Number(opts.blueprintOpacity) : 0.35;
      parts.push(`<image href="${escHtml(opts.blueprintImageUrl)}" x="0" y="0" width="${Math.ceil(maxX)}" height="${Math.ceil(maxY)}" opacity="${bpOpacity}" preserveAspectRatio="xMinYMin meet" data-rh-blueprint-bg="true"/>`);
    }

    // Render Rooms + Walls + Openings + Door Swing Arcs
    for (const r of rooms) {
      const rx = pad + (Number(r.x) || 0) * scale;
      const ry = pad + (Number(r.y) || 0) * scale;
      const rw = (Number(r.wIn) || 120) * scale;
      const rh = (Number(r.hIn) || 120) * scale;
      const geom = Engine.computeRoomGeometry(r);

      parts.push(`<g data-room-id="${escHtml(r.id)}">`);
      parts.push(`<rect x="${rx}" y="${ry}" width="${rw}" height="${rh}" fill="#ffffff" fill-opacity="0.92" stroke="#0f172a" stroke-width="3"/>`);

      // Non-overlapping exterior dimension labels
      parts.push(`<text x="${rx + rw / 2}" y="${ry - 10}" text-anchor="middle" font-size="13" font-weight="700" fill="#1e293b">${escHtml(Engine.formatFtIn(r.wIn))}</text>`);
      parts.push(`<text x="${rx - 10}" y="${ry + rh / 2}" text-anchor="end" font-size="13" font-weight="700" fill="#1e293b">${escHtml(Engine.formatFtIn(r.hIn))}</text>`);

      // Centered room name & ceiling pill (stacked cleanly, zero overlap)
      parts.push(`<text x="${rx + rw / 2}" y="${ry + rh / 2 - 4}" text-anchor="middle" font-size="15" font-weight="800" fill="#0f172a">${escHtml(r.name)}</text>`);
      parts.push(`<text x="${rx + rw / 2}" y="${ry + rh / 2 + 16}" text-anchor="middle" font-size="12" font-weight="600" fill="#475569">${geom.floorSF} SF · ${escHtml(Engine.formatFtIn(r.ceilingIn))} clg</text>`);

      // Interior walls (bold dark for load-bearing)
      for (const w of r.interiorWalls || []) {
        const wx1 = rx + (Number(w.x1) || 0) * scale;
        const wy1 = ry + (Number(w.y1) || 0) * scale;
        const wx2 = rx + (Number(w.x2) || 0) * scale;
        const wy2 = ry + (Number(w.y2) || 0) * scale;
        const stroke = w.loadBearing ? '#b91c1c' : '#334155';
        const dash = w.loadBearing ? ' stroke-dasharray="8,4"' : '';
        parts.push(`<line x1="${wx1}" y1="${wy1}" x2="${wx2}" y2="${wy2}" stroke="${stroke}" stroke-width="${w.loadBearing ? 5 : 3}"${dash}/>`);
      }

      // Openings (Door Swing Arcs + Windows)
      for (const op of r.openings || []) {
        const ow = (Number(op.widthIn) || 36) * scale;
        const ox = rx + (op.offsetIn != null ? Number(op.offsetIn) * scale : (rw - ow) / 2);
        const oy = op.wall === 'south' ? ry + rh : ry;
        if (op.type === 'door') {
          const swingDir = op.wall === 'south' ? -1 : 1;
          parts.push(`<line x1="${ox}" y1="${oy}" x2="${ox + ow}" y2="${oy}" stroke="#ffffff" stroke-width="5"/>`);
          parts.push(`<line x1="${ox}" y1="${oy}" x2="${ox}" y2="${oy + ow * swingDir}" stroke="#1d4ed8" stroke-width="2"/>`);
          parts.push(`<path d="M ${ox + ow} ${oy} A ${ow} ${ow} 0 0 ${swingDir > 0 ? 1 : 0} ${ox} ${oy + ow * swingDir}" fill="none" stroke="#1d4ed8" stroke-width="1.5" stroke-dasharray="4,3" data-door-swing="${escHtml(op.swing || 'in-right')}"/>`);
        } else if (op.type === 'window') {
          parts.push(`<line x1="${ox}" y1="${oy}" x2="${ox + ow}" y2="${oy}" stroke="#0284c7" stroke-width="6"/>`);
        }
      }

      // Corner resize handle (touch-friendly 20x20 SE grip)
      parts.push(`<rect x="${rx + rw - 10}" y="${ry + rh - 10}" width="20" height="20" rx="4" fill="#2563eb" stroke="#ffffff" stroke-width="2" style="cursor:nwse-resize" data-resize-handle="se" data-room-id="${escHtml(r.id)}" aria-label="Resize ${escHtml(r.name)}"/>`);
      parts.push('</g>');
    }

    // Wet Zones (Mold / Water Mitigation)
    for (const wz of wetZones) {
      const parent = rooms.find((r) => r.id === wz.roomId);
      const bx = pad + ((parent ? Number(parent.x) : 0) + 12) * scale;
      const by = pad + ((parent ? Number(parent.y) : 0) + 12) * scale;
      const fill = wz.waterCategory === 3 ? '#ef4444' : (wz.waterCategory === 2 ? '#f59e0b' : '#38bdf8');
      parts.push(`<g data-wet-zone="${escHtml(wz.id)}">`);
      parts.push(`<rect x="${bx}" y="${by}" width="${wz.wIn * scale}" height="${wz.hIn * scale}" fill="${fill}" fill-opacity="0.22" stroke="${fill}" stroke-width="2" stroke-dasharray="6,3"/>`);
      parts.push(`<text x="${bx + 8}" y="${by + 18}" font-size="11" font-weight="700" fill="#7f1d1d">Cat ${wz.waterCategory} Wet (${wz.areaSF} SF · ${wz.floodCutHeightFt}' cut)</text>`);
      parts.push('</g>');
    }

    // Trade Fixtures (with rotation & badge)
    for (const fx of fixtures) {
      const parent = rooms.find((r) => r.id === fx.roomId);
      const fxX = pad + ((parent ? Number(parent.x) : 0) + (Number(fx.x) || 12)) * scale;
      const fxY = pad + ((parent ? Number(parent.y) : 0) + (Number(fx.y) || 12)) * scale;
      const fw = Math.max(24, (Number(fx.wIn) || 24) * scale * 0.6);
      const fd = Math.max(20, (Number(fx.dIn) || 24) * scale * 0.6);
      const cx = fxX + fw / 2;
      const cy = fxY + fd / 2;
      const rot = Number(fx.rotationDeg) || 0;
      parts.push(`<g data-fixture-id="${escHtml(fx.id)}" transform="rotate(${rot} ${cx} ${cy})">`);
      parts.push(`<rect x="${fxX}" y="${fxY}" width="${fw}" height="${fd}" rx="4" fill="#dbeafe" stroke="#1d4ed8" stroke-width="1.5"/>`);
      parts.push(`<text x="${cx}" y="${cy + 4}" text-anchor="middle" font-size="10" font-weight="700" fill="#1e3a8a">${escHtml(fx.label.slice(0, 10))}</text>`);
      parts.push('</g>');
    }

    // Moisture Pin Readings
    readings.forEach((mc, idx) => {
      const parent = rooms.find((r) => r.id === mc.roomId);
      if (!parent) return;
      const mx = pad + (Number(parent.x) + 18 + idx * 20) * scale;
      const my = pad + (Number(parent.y) + 18) * scale;
      const color = mc.status === 'wet' ? '#dc2626' : '#16a34a';
      parts.push(`<circle cx="${mx}" cy="${my}" r="10" fill="${color}" data-moisture-pin="${escHtml(mc.id)}"/>`);
      parts.push(`<text x="${mx}" y="${my + 3}" text-anchor="middle" font-size="9" font-weight="700" fill="#ffffff">${mc.percentMC}%</text>`);
    });

    // Photo Pins
    for (const pin of pins) {
      const parent = rooms.find((r) => r.id === pin.roomId);
      const px = pad + ((parent ? Number(parent.x) : 0) + pin.x) * scale;
      const py = pad + ((parent ? Number(parent.y) : 0) + pin.y) * scale;
      parts.push(`<g data-photo-pin="${escHtml(pin.id)}">`);
      parts.push(`<circle cx="${px}" cy="${py}" r="11" fill="#7c3aed" stroke="#ffffff" stroke-width="2"/>`);
      parts.push(`<text x="${px}" y="${py + 4}" text-anchor="middle" font-size="10" font-weight="700" fill="#ffffff">P</text>`);
      parts.push('</g>');
    }

    parts.push('</svg>');
    return parts.join('\n');
  }

  // --- 7. Printable Dimensioned Floor Plan & Drying Log Export ---

  function buildPrintableReportHtml(session, options) {
    const opts = options || {};
    const state = session.getState();
    const q = session.buildQuantitiesView();
    const svg = renderFloorPlanSvg(state, { photoPins: opts.photoPins || [] });
    const title = opts.title || `Floor Plan & Quantities Report — Estimate #${state.estimateId}`;

    const roomRows = q.rooms.map((r) => `
      <tr>
        <td><strong>${escHtml(r.name)}</strong></td>
        <td>${escHtml(r.dimensionsLabel)}</td>
        <td>${r.metrics.floorSF} SF</td>
        <td>${r.metrics.netWallSF} SF</td>
        <td>${r.metrics.ceilingSF} SF</td>
        <td>${r.metrics.baseboardLF} LF</td>
      </tr>`).join('');

    const moistureRows = (state.moistureReadings || []).map((m) => `
      <tr>
        <td>${escHtml(m.wall)}</td>
        <td>${escHtml(m.material)}</td>
        <td><strong>${m.percentMC}% MC</strong></td>
        <td>${escHtml(m.status.toUpperCase())}</td>
      </tr>`).join('') || '<tr><td colspan="4">No moisture readings logged.</td></tr>';

    const pinRows = (opts.photoPins || []).map((p) => `
      <tr>
        <td>${escHtml(p.id)}</td>
        <td>${escHtml(p.tag)}</td>
        <td>${escHtml(p.caption)}</td>
      </tr>`).join('') || '<tr><td colspan="3">No photo pins attached.</td></tr>';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escHtml(title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #0f172a; margin: 24px; font-size: 14px; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    h2 { margin: 20px 0 8px; font-size: 16px; border-bottom: 2px solid #e2e8f0; padding-bottom: 4px; }
    .meta { color: #475569; margin-bottom: 16px; }
    .svg-box { border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px; background: #fff; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { border: 1px solid #cbd5e1; padding: 8px; text-align: left; }
    th { background: #f1f5f9; }
    @media print { body { margin: 12px; } }
  </style>
</head>
<body>
  <h1>${escHtml(title)}</h1>
  <div class="meta">Total Floor Area: <strong>${q.totals.totalFloorSF} SF</strong> · Living Area (GLA): <strong>${q.totals.totalGlaSF} SF</strong> · Net Walls: <strong>${q.totals.totalNetWallSF} SF</strong> · Fixtures: <strong>${q.totals.totalFixturesCount}</strong></div>
  <div class="svg-box">${svg}</div>
  <h2>Room Dimensions &amp; Takeoff Summary</h2>
  <table>
    <thead><tr><th>Room</th><th>Dimensions</th><th>Floor</th><th>Net Walls</th><th>Ceiling</th><th>Baseboard</th></tr></thead>
    <tbody>${roomRows}</tbody>
  </table>
  <h2>IICRC Moisture Reading &amp; Drying Log</h2>
  <table>
    <thead><tr><th>Wall</th><th>Material</th><th>Reading</th><th>Status</th></tr></thead>
    <tbody>${moistureRows}</tbody>
  </table>
  <h2>Jobsite Photo Pins</h2>
  <table>
    <thead><tr><th>Pin</th><th>Tag</th><th>Caption</th></tr></thead>
    <tbody>${pinRows}</tbody>
  </table>
</body>
</html>`;
  }

  return {
    snapRoomToAdjacentWall,
    snapFixtureToWall,
    rotateFixture,
    calibrateBlueprintScale,
    pixelsToInches,
    createPhotoPinStore,
    SCOPE_ASSEMBLIES,
    applyScopeAssembly,
    renderFloorPlanSvg,
    buildPrintableReportHtml
  };
}));
