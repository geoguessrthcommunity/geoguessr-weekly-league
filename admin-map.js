// ====================================================================
// GeoGuessr Weekly Challenge - Admin Challenge Locations Map
// แสดงหมุดจุดเฉลย 5 รอบจากทุกเกมบน OpenStreetMap (Leaflet + MarkerCluster)
// พร้อมตัวกรองแบบ Matrix (Week x G1-G7) และการแยกสีตามประเภทเกม / G1-G7 / วีค
// ====================================================================

const PIN_CATEGORY_META = {
  moving: { key: "moving", label: "Moving", short: "Move", color: "#16a34a" },
  nm_5kable: { key: "nm_5kable", label: "NM 5Kable", short: "NM 5K", color: "#2563eb" },
  non_5kable: { key: "non_5kable", label: "NM/NMPZ Non-5Kable", short: "Non-5K", color: "#ea580c" },
  special: { key: "special", label: "Special (G7 / โหมดพิเศษ)", short: "Special", color: "#9333ea" },
  other: { key: "other", label: "ไม่ระบุ (G1–G2)", short: "Other", color: "#64748b" },
};

const SLOT_COLORS = {
  1: "#ef4444", // Red
  2: "#f59e0b", // Amber
  3: "#2563eb", // Blue
  4: "#ea580c", // Orange
  5: "#ec4899", // Pink
  6: "#16a34a", // Green
  7: "#9333ea", // Purple
};

const BASE_TILE_CONFIGS = {
  osm: {
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    options: {
      maxZoom: 19,
      attribution: "&copy; OpenStreetMap contributors",
    },
  },
  carto: {
    url: "https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png",
    options: {
      maxZoom: 20,
      subdomains: "abcd",
      attribution: "&copy; OpenStreetMap &copy; CARTO",
    },
  },
  esri: {
    url: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    options: {
      maxZoom: 19,
      attribution: "Tiles &copy; Esri",
    },
  },
};

const pinMapState = {
  weeks: [],
  challenges: [],
  roundsByChallengeId: new Map(),
  // key: `${weekId}:${mapNum}` -> { week, mapNum, challenges: [], rounds: [], category }
  cellMap: new Map(),
  selectedCells: new Set(), // Default ว่างไว้ก่อน (0 หมุด) ตามที่ต้องการ
  colorMode: "category",
  baseLayerKey: "osm",
  leafletMap: null,
  activeTileLayer: null,
  markersLayer: null,
  regionNames: null,
  missingRoundsTable: false,
  isLoaded: false,
};

function getRegionDisplayName(code) {
  if (!code) return "ไม่ทราบประเทศ";
  const upper = String(code).trim().toUpperCase();
  if (!pinMapState.regionNames && typeof Intl !== "undefined" && Intl.DisplayNames) {
    try {
      pinMapState.regionNames = new Intl.DisplayNames(["th", "en"], { type: "region" });
    } catch (e) {
      try {
        pinMapState.regionNames = new Intl.DisplayNames(["en"], { type: "region" });
      } catch (e2) {}
    }
  }
  try {
    if (pinMapState.regionNames) {
      const name = pinMapState.regionNames.of(upper);
      if (name && name !== upper) return `${upper} - ${name}`;
    }
  } catch (e) {}
  return upper;
}

/**
 * จำแนกประเภทเกมของ Challenge:
 * - ใช้ pin_category ที่แอดมินแก้ไว้ก่อน (ถ้ามี)
 * - G3 = NM 5Kable เสมอ
 * - G4, G5 = NM/NMPZ Non-5Kable เสมอ
 * - G6 = Moving เสมอ
 * - G7 = Special เสมอ
 * - G1, G2 = วิเคราะห์จากชื่อแมพและ game_type
 */
function resolvePinCategory(challenge) {
  const override = String(challenge?.pin_category || "").trim();
  if (override && PIN_CATEGORY_META[override] && override !== "other") {
    return override;
  }

  const mapNum = getMapNum(challenge);
  if (mapNum === 3) return "nm_5kable";
  if (mapNum === 4 || mapNum === 5) return "non_5kable";
  if (mapNum === 6) return "moving";
  if (mapNum === 7) return "special";

  const gameType = String(challenge?.game_type || "standard").toLowerCase();
  if (gameType === "country_count" || gameType === "afr5") {
    return "special";
  }

  const name = String(challenge?.name || "").toLowerCase();

  // ตรวจ Non-5Kable / NMPZ ก่อน
  if (/non[\s-]*5k/.test(name)) {
    return "non_5kable";
  }
  if (/\bnmpz\b/.test(name) && !/(5k|5kable|pinpoint)/.test(name)) {
    return "non_5kable";
  }

  // ตรวจ No Move (NM)
  if (/no\s*move|\bnm\b/.test(name)) {
    if (/(5k|5kable|pinpoint|clue|landscape|urban|city|landmark|famous|capital)/.test(name)) {
      return "nm_5kable";
    }
    if (/(rural|wild|nature|arb|acw|aow|aew|ai\s*gen|random)/.test(name)) {
      return "non_5kable";
    }
    return "nm_5kable";
  }

  // ตรวจ Moving
  if (/\bmov(e|ing)\b/.test(name)) {
    return "moving";
  }

  return "other";
}

function getWeekRecencyColor(weekId) {
  const ordered = [...pinMapState.weeks].sort((a, b) => a.id - b.id);
  const idx = ordered.findIndex((w) => w.id === weekId);
  if (idx < 0 || ordered.length <= 1) return "#ef4444";
  const ratio = idx / (ordered.length - 1); // 0 = oldest, 1 = newest
  const hue = Math.round(220 * (1 - ratio)); // 220 (blue) -> 0 (red)
  return `hsl(${hue}, 78%, 46%)`;
}

function getCellColor(cell) {
  if (pinMapState.colorMode === "slot") {
    return SLOT_COLORS[cell.mapNum] || "#64748b";
  }
  if (pinMapState.colorMode === "week") {
    return getWeekRecencyColor(cell.week.id);
  }
  return (PIN_CATEGORY_META[cell.category] || PIN_CATEGORY_META.other).color;
}

function initLeafletMapIfNeeded() {
  if (pinMapState.leafletMap) return;
  if (typeof L === "undefined") {
    alert("ไม่พบไลบรารีแผนที่ Leaflet (กรุณาตรวจสอบการเชื่อมต่ออินเทอร์เน็ต)");
    return;
  }

  const map = L.map("pinLeafletMap", {
    center: [20, 10],
    zoom: 2,
    worldCopyJump: true,
  });

  const cfg = BASE_TILE_CONFIGS[pinMapState.baseLayerKey] || BASE_TILE_CONFIGS.osm;
  pinMapState.activeTileLayer = L.tileLayer(cfg.url, cfg.options).addTo(map);
  pinMapState.leafletMap = map;
}

window.openPinMapModal = async function () {
  if (!adminDb) return;
  const modal = document.getElementById("pinMapModal");
  modal.classList.add("open");

  initLeafletMapIfNeeded();
  setTimeout(() => {
    if (pinMapState.leafletMap) pinMapState.leafletMap.invalidateSize();
  }, 100);

  if (!pinMapState.isLoaded) {
    await loadPinMapData();
  } else {
    renderPinMatrix();
    renderPinMapMarkers();
  }
};

window.closePinMapModal = function () {
  document.getElementById("pinMapModal").classList.remove("open");
};

window.loadPinMapData = async function () {
  if (!adminDb) return;
  const wrap = document.getElementById("pinMatrixTableWrap");
  const notice = document.getElementById("pinMapMigrationNotice");
  wrap.innerHTML = `<div style="padding: 20px; text-align: center; color: #64748b; font-size: 0.85rem;">⏳ กำลังโหลดข้อมูลสัปดาห์และหมุดโจทย์...</div>`;
  notice.style.display = "none";
  pinMapState.missingRoundsTable = false;

  try {
    const [weeksRes, challengesRes, roundsRes] = await Promise.all([
      fetchAllRows(() =>
        adminDb.from("weeks").select("*").order("id", { ascending: false })
      ),
      fetchAllRows(() =>
        adminDb.from("challenges").select("*").order("id", { ascending: true })
      ),
      fetchAllRows(() =>
        adminDb
          .from("challenge_rounds")
          .select("*")
          .order("challenge_id", { ascending: true })
          .order("round_number", { ascending: true })
      ),
    ]);

    if (weeksRes.error) throw weeksRes.error;
    if (challengesRes.error) throw challengesRes.error;

    if (roundsRes.error) {
      const msg = String(roundsRes.error.message || "");
      if (
        roundsRes.error.code === "42P01" ||
        roundsRes.error.code === "PGRST205" ||
        msg.includes("challenge_rounds")
      ) {
        pinMapState.missingRoundsTable = true;
        notice.innerHTML = `⚠️ ยังไม่พบตาราง <code>challenge_rounds</code> ใน Supabase — กรุณารันโค้ด SQL จากไฟล์ <code>supabase_schema.sql</code> ใน Supabase SQL Editor แล้วรัน <code>npm run backfill-rounds</code> เพื่อดึงหมุดย้อนหลัง`;
        notice.style.display = "block";
      } else {
        throw roundsRes.error;
      }
    }

    pinMapState.weeks = weeksRes.data || [];
    pinMapState.challenges = challengesRes.data || [];

    pinMapState.roundsByChallengeId = new Map();
    for (const r of roundsRes.data || []) {
      if (!pinMapState.roundsByChallengeId.has(r.challenge_id)) {
        pinMapState.roundsByChallengeId.set(r.challenge_id, []);
      }
      pinMapState.roundsByChallengeId.get(r.challenge_id).push(r);
    }

    rebuildCellIndex();
    populateCountryFilter();
    renderPinMatrix();
    renderPinMapMarkers();
    pinMapState.isLoaded = true;
  } catch (err) {
    console.error("Load Pin Map Data Error:", err);
    wrap.innerHTML = `<div style="padding: 16px; color: #dc2626; font-size: 0.85rem;">❌ โหลดข้อมูลไม่สำเร็จ: ${escapeHtml(err.message)}</div>`;
  }
};

function rebuildCellIndex() {
  pinMapState.cellMap = new Map();
  const weekById = new Map(pinMapState.weeks.map((w) => [w.id, w]));

  const chByWeekMap = new Map();
  for (const ch of pinMapState.challenges) {
    const mapNum = getMapNum(ch);
    const key = `${ch.week_id}:${mapNum}`;
    if (!chByWeekMap.has(key)) chByWeekMap.set(key, []);
    chByWeekMap.get(key).push(ch);
  }

  for (const [key, chList] of chByWeekMap.entries()) {
    chList.sort((a, b) => getSubSeedNum(a) - getSubSeedNum(b));
    const first = chList[0];
    const week = weekById.get(first.week_id);
    if (!week) continue;

    const mapNum = getMapNum(first);
    const rounds = [];
    for (const ch of chList) {
      const chRounds = pinMapState.roundsByChallengeId.get(ch.id) || [];
      for (const r of chRounds) {
        rounds.push({ ...r, challenge: ch });
      }
    }

    pinMapState.cellMap.set(key, {
      key,
      week,
      mapNum,
      challenges: chList,
      rounds,
      category: resolvePinCategory(first),
    });
  }
}

function populateCountryFilter() {
  const select = document.getElementById("pinMapCountryFilter");
  const prev = select.value || "all";
  const counts = new Map();

  for (const cell of pinMapState.cellMap.values()) {
    for (const r of cell.rounds) {
      const cc = String(r.country_code || "").trim().toUpperCase();
      if (!cc) continue;
      counts.set(cc, (counts.get(cc) || 0) + 1);
    }
  }

  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  select.innerHTML =
    `<option value="all">🌍 ทุกประเทศ (${Array.from(counts.values()).reduce((a, b) => a + b, 0)})</option>` +
    sorted
      .map(([cc, cnt]) => `<option value="${escapeHtml(cc)}">${escapeHtml(getRegionDisplayName(cc))} (${cnt})</option>`)
      .join("");

  if (prev === "all" || counts.has(prev)) {
    select.value = prev;
  }
}

function getFilteredWeeksForMatrix() {
  const q = (document.getElementById("pinMapSearchInput")?.value || "").trim().toLowerCase();
  if (!q) return pinMapState.weeks;

  return pinMapState.weeks.filter((w) => {
    if ((w.title || "").toLowerCase().includes(q)) return true;
    for (let m = 1; m <= 7; m++) {
      const cell = pinMapState.cellMap.get(`${w.id}:${m}`);
      if (cell && cell.challenges.some((c) => (c.name || "").toLowerCase().includes(q))) {
        return true;
      }
    }
    return false;
  });
}

window.renderPinMatrix = function () {
  const wrap = document.getElementById("pinMatrixTableWrap");
  const weeks = getFilteredWeeksForMatrix();

  if (weeks.length === 0) {
    wrap.innerHTML = `<div style="padding: 20px; text-align: center; color: #94a3b8; font-size: 0.85rem;">ไม่พบสัปดาห์ที่ตรงกับคำค้นหา</div>`;
    updateCategoryQuickButtonsState();
    return;
  }

  const rowsHtml = weeks
    .map((w) => {
      let weekHasSelected = false;
      let weekHasSynced = false;
      const gCellsHtml = [1, 2, 3, 4, 5, 6, 7]
        .map((m) => {
          const key = `${w.id}:${m}`;
          const cell = pinMapState.cellMap.get(key);
          const count = cell ? cell.rounds.length : 0;
          if (count > 0) weekHasSynced = true;
          const isSelected = pinMapState.selectedCells.has(key);
          if (isSelected) weekHasSelected = true;

          if (!cell || count === 0) {
            const titleHint = cell
              ? `${cell.challenges[0]?.name || `G${m}`} (ยังไม่มีหมุดใน DB — กด Backfill/Sync)`
              : `G${m} (ไม่มีข้อมูล)`;
            return `
              <td>
                <button type="button" class="pin-matrix-cell-btn" disabled title="${escapeHtml(titleHint)}">
                  <span style="font-size: 0.7rem;">—</span>
                </button>
              </td>
            `;
          }

          const dotColor = getCellColor(cell);
          const catMeta = PIN_CATEGORY_META[cell.category] || PIN_CATEGORY_META.other;
          const mapName = cell.challenges[0]?.name || `G${m}`;
          const tooltip = `${w.title} • G${m}: ${mapName} [${catMeta.label}] (${count} หมุด)`;

          return `
            <td>
              <button type="button" class="pin-matrix-cell-btn ${isSelected ? "selected" : ""}"
                onclick="togglePinMatrixCell('${key}')" title="${escapeHtml(tooltip)}">
                <span class="pin-dot" style="background: ${dotColor};"></span>
                <span style="font-size: 0.66rem; font-weight: 700; color: ${isSelected ? "#1e3a8a" : "#475569"};">${count}</span>
              </button>
            </td>
          `;
        })
        .join("");

      const statusIcon = w.is_active ? "🟢" : w.is_frozen ? "❄️" : "🗓️";
      const weekBg = weekHasSelected ? "background: #eff6ff;" : "";

      return `
        <tr>
          <td class="pin-matrix-week-cell" style="${weekBg}"
            onclick="${weekHasSynced ? `togglePinMatrixWeek(${w.id})` : ""}"
            title="${escapeHtml(w.title)} (คลิกเพื่อเลือก/ยกเลิกทั้งสัปดาห์)">
            <span class="pin-matrix-week-title">${statusIcon} ${escapeHtml(w.title)}</span>
          </td>
          ${gCellsHtml}
        </tr>
      `;
    })
    .join("");

  wrap.innerHTML = `
    <table class="pin-matrix-table">
      <thead>
        <tr>
          <th style="text-align: left; padding-left: 8px;">Week (คลิกแถว)</th>
          ${[1, 2, 3, 4, 5, 6, 7]
            .map(
              (m) =>
                `<th class="col-g-btn" onclick="togglePinMatrixColumn(${m})" title="คลิกเพื่อเลือก/ยกเลิก G${m} ทั้งหมด">G${m}</th>`
            )
            .join("")}
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;

  updateCategoryQuickButtonsState();
};

window.togglePinMatrixCell = function (key) {
  if (pinMapState.selectedCells.has(key)) {
    pinMapState.selectedCells.delete(key);
  } else {
    pinMapState.selectedCells.add(key);
  }
  renderPinMatrix();
  renderPinMapMarkers();
};

window.togglePinMatrixWeek = function (weekId) {
  const keys = [];
  for (let m = 1; m <= 7; m++) {
    const k = `${weekId}:${m}`;
    const cell = pinMapState.cellMap.get(k);
    if (cell && cell.rounds.length > 0) keys.push(k);
  }
  if (keys.length === 0) return;

  const allSelected = keys.every((k) => pinMapState.selectedCells.has(k));
  for (const k of keys) {
    if (allSelected) pinMapState.selectedCells.delete(k);
    else pinMapState.selectedCells.add(k);
  }
  renderPinMatrix();
  renderPinMapMarkers();
};

window.togglePinMatrixColumn = function (mapNum) {
  const visibleWeekIds = new Set(getFilteredWeeksForMatrix().map((w) => w.id));
  const keys = [];
  for (const cell of pinMapState.cellMap.values()) {
    if (cell.mapNum === mapNum && cell.rounds.length > 0 && visibleWeekIds.has(cell.week.id)) {
      keys.push(cell.key);
    }
  }
  if (keys.length === 0) return;

  const allSelected = keys.every((k) => pinMapState.selectedCells.has(k));
  for (const k of keys) {
    if (allSelected) pinMapState.selectedCells.delete(k);
    else pinMapState.selectedCells.add(k);
  }
  renderPinMatrix();
  renderPinMapMarkers();
};

window.pinMapSelectAll = function () {
  for (const cell of pinMapState.cellMap.values()) {
    if (cell.rounds.length > 0) pinMapState.selectedCells.add(cell.key);
  }
  renderPinMatrix();
  renderPinMapMarkers();
};

window.pinMapClearAll = function () {
  pinMapState.selectedCells.clear();
  renderPinMatrix();
  renderPinMapMarkers();
};

window.pinMapSelectLatestWeek = function () {
  for (const w of pinMapState.weeks) {
    const keys = [];
    for (let m = 1; m <= 7; m++) {
      const c = pinMapState.cellMap.get(`${w.id}:${m}`);
      if (c && c.rounds.length > 0) keys.push(c.key);
    }
    if (keys.length > 0) {
      pinMapState.selectedCells.clear();
      keys.forEach((k) => pinMapState.selectedCells.add(k));
      break;
    }
  }
  renderPinMatrix();
  renderPinMapMarkers();
  pinMapFitBounds();
};

window.pinMapToggleCategory = function (catKey) {
  const matchingKeys = [];
  for (const cell of pinMapState.cellMap.values()) {
    if (cell.rounds.length > 0 && cell.category === catKey) {
      matchingKeys.push(cell.key);
    }
  }
  if (matchingKeys.length === 0) return;

  const allSelected = matchingKeys.every((k) => pinMapState.selectedCells.has(k));
  for (const k of matchingKeys) {
    if (allSelected) pinMapState.selectedCells.delete(k);
    else pinMapState.selectedCells.add(k);
  }
  renderPinMatrix();
  renderPinMapMarkers();
};

function updateCategoryQuickButtonsState() {
  document.querySelectorAll("[data-cat-toggle]").forEach((btn) => {
    const catKey = btn.getAttribute("data-cat-toggle");
    const matchingKeys = [];
    for (const cell of pinMapState.cellMap.values()) {
      if (cell.rounds.length > 0 && cell.category === catKey) {
        matchingKeys.push(cell.key);
      }
    }
    const isActive =
      matchingKeys.length > 0 && matchingKeys.every((k) => pinMapState.selectedCells.has(k));
    btn.classList.toggle("active", isActive);
  });
}

window.onPinColorModeChange = function (mode) {
  pinMapState.colorMode = mode;
  renderPinMatrix();
  renderPinMapMarkers();
};

window.onPinBaseLayerChange = function (layerKey) {
  pinMapState.baseLayerKey = layerKey;
  if (!pinMapState.leafletMap) return;
  if (pinMapState.activeTileLayer) {
    pinMapState.leafletMap.removeLayer(pinMapState.activeTileLayer);
  }
  const cfg = BASE_TILE_CONFIGS[layerKey] || BASE_TILE_CONFIGS.osm;
  pinMapState.activeTileLayer = L.tileLayer(cfg.url, cfg.options).addTo(pinMapState.leafletMap);
};

function buildMarkerPopupHtml(cell, r) {
  const ch = r.challenge;
  const catMeta = PIN_CATEGORY_META[cell.category] || PIN_CATEGORY_META.other;
  const cc = String(r.country_code || "").trim().toUpperCase();
  const flagImg = cc
    ? `<img src="https://flagcdn.com/24x18/${cc.toLowerCase()}.png" width="20" height="15" style="vertical-align: middle; border-radius: 2px; border: 1px solid #e2e8f0; margin-right: 4px;" alt="${escapeHtml(cc)}">`
    : "";
  const countryLabel = cc ? `${flagImg}<strong>${escapeHtml(getRegionDisplayName(cc))}</strong>` : `<span style="color:#64748b;">ไม่ระบุประเทศ</span>`;

  const multiSeed = cell.challenges.length > 1;
  const seedLabel = multiSeed ? ` • Seed ${getSubSeedNum(ch)}` : "";
  const statusBadge = cell.week.is_active
    ? `<span style="background:#dcfce7; color:#15803d; padding:1px 6px; border-radius:8px; font-size:0.7rem; font-weight:700;">Active</span>`
    : cell.week.is_frozen
      ? `<span style="background:#e0f2fe; color:#0369a1; padding:1px 6px; border-radius:8px; font-size:0.7rem; font-weight:700;">Frozen</span>`
      : `<span style="background:#f1f5f9; color:#475569; padding:1px 6px; border-radius:8px; font-size:0.7rem; font-weight:700;">Draft</span>`;

  const challengeUrl = ch.token ? `https://www.geoguessr.com/challenge/${encodeURIComponent(ch.token)}` : "";
  const headingParam = typeof r.heading === "number" ? `&heading=${r.heading}` : "";
  const streetViewUrl = `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${r.lat},${r.lng}${headingParam}`;
  const gmapsUrl = `https://www.google.com/maps?q=${r.lat},${r.lng}`;

  const currentOverride = String(ch.pin_category || "");

  return `
    <div style="min-width: 245px; max-width: 300px; font-family: 'Outfit', sans-serif; line-height: 1.45;">
      <div style="display:flex; justify-content:space-between; align-items:center; gap:6px; margin-bottom:4px;">
        <strong style="color:#0f172a; font-size:0.86rem;">${escapeHtml(cell.week.title)}</strong>
        ${statusBadge}
      </div>

      <div style="font-size:0.8rem; font-weight:700; color:#1e3a8a; margin-bottom:4px;">
        G${cell.mapNum}${seedLabel} • Round ${r.round_number}
      </div>

      <div style="font-size:0.8rem; color:#334155; margin-bottom:6px;">
        ${renderFlags(escapeHtml(ch.name || `Map ${cell.mapNum}`))}
      </div>

      <div style="display:flex; align-items:center; gap:6px; margin-bottom:6px; flex-wrap:wrap;">
        <span style="display:inline-flex; align-items:center; gap:4px; background:#f1f5f9; padding:2px 7px; border-radius:999px; font-size:0.73rem; font-weight:700; color:#1e293b;">
          <span class="pin-dot" style="background:${catMeta.color};"></span> ${escapeHtml(catMeta.label)}
        </span>
      </div>

      <div style="margin-bottom:6px; font-size:0.75rem;">
        <label style="color:#64748b; font-weight:600; display:inline; margin-right:4px;">เปลี่ยนหมวดสี:</label>
        <select style="padding:2px 5px; border:1px solid #cbd5e1; border-radius:4px; font-size:0.74rem; font-family:inherit;"
          onchange="updateCellPinCategory('${cell.key}', this.value)">
          <option value="" ${currentOverride === "" ? "selected" : ""}>Auto (${escapeHtml(catMeta.short)})</option>
          <option value="moving" ${currentOverride === "moving" ? "selected" : ""}>🟢 Moving</option>
          <option value="nm_5kable" ${currentOverride === "nm_5kable" ? "selected" : ""}>🔵 NM 5Kable</option>
          <option value="non_5kable" ${currentOverride === "non_5kable" ? "selected" : ""}>🟠 NM/NMPZ Non-5Kable</option>
          <option value="special" ${currentOverride === "special" ? "selected" : ""}>🟣 Special</option>
        </select>
      </div>

      <div style="font-size:0.78rem; color:#1e293b; margin-bottom:4px;">
        ${countryLabel}
      </div>
      <div style="font-size:0.72rem; color:#64748b; font-family:monospace; margin-bottom:8px;">
        ${Number(r.lat).toFixed(5)}, ${Number(r.lng).toFixed(5)}
      </div>

      <div style="display:flex; gap:6px; flex-wrap:wrap; border-top:1px solid #e2e8f0; padding-top:7px;">
        ${challengeUrl ? `<a href="${challengeUrl}" target="_blank" rel="noopener noreferrer" style="background:#00247d; color:white; text-decoration:none; padding:3px 8px; border-radius:4px; font-size:0.73rem; font-weight:700;">🔗 Challenge</a>` : ""}
        <a href="${streetViewUrl}" target="_blank" rel="noopener noreferrer" style="background:#0284c7; color:white; text-decoration:none; padding:3px 8px; border-radius:4px; font-size:0.73rem; font-weight:700;">👁️ Street View</a>
        <a href="${gmapsUrl}" target="_blank" rel="noopener noreferrer" style="background:#16a34a; color:white; text-decoration:none; padding:3px 8px; border-radius:4px; font-size:0.73rem; font-weight:700;">📍 Maps</a>
      </div>
    </div>
  `;
}

window.updateCellPinCategory = async function (cellKey, newCategory) {
  if (!adminDb) return;
  const cell = pinMapState.cellMap.get(cellKey);
  if (!cell) return;

  const ids = cell.challenges.map((c) => c.id);
  try {
    const { error } = await adminDb
      .from("challenges")
      .update({ pin_category: newCategory })
      .in("id", ids);

    if (error) {
      if (String(error.message || "").includes("pin_category") || error.code === "PGRST204") {
        alert("ฐานข้อมูลยังไม่มีคอลัมน์ pin_category ในตาราง challenges\nกรุณารันคำสั่ง SQL จากไฟล์ supabase_schema.sql ก่อนครับ");
        return;
      }
      throw error;
    }

    for (const ch of cell.challenges) {
      ch.pin_category = newCategory;
    }
    cell.category = resolvePinCategory(cell.challenges[0]);
    renderPinMatrix();
    renderPinMapMarkers();
  } catch (err) {
    alert("ไม่สามารถบันทึกหมวดหมู่ได้: " + err.message);
  }
};

window.renderPinMapMarkers = function () {
  const map = pinMapState.leafletMap;
  if (!map) return;

  if (pinMapState.markersLayer) {
    map.removeLayer(pinMapState.markersLayer);
    pinMapState.markersLayer = null;
  }

  const useCluster = document.getElementById("pinMapClusterToggle")?.checked ?? true;
  const countryFilter = (document.getElementById("pinMapCountryFilter")?.value || "all").toUpperCase();

  const layer =
    useCluster && typeof L.markerClusterGroup === "function"
      ? L.markerClusterGroup({ maxClusterRadius: 42, spiderfyOnMaxZoom: true, showCoverageOnHover: false })
      : L.layerGroup();

  let totalLoadedPins = 0;
  for (const cell of pinMapState.cellMap.values()) {
    totalLoadedPins += cell.rounds.length;
  }

  let shownPins = 0;
  const markers = [];

  for (const key of pinMapState.selectedCells) {
    const cell = pinMapState.cellMap.get(key);
    if (!cell || cell.rounds.length === 0) continue;

    const color = getCellColor(cell);

    for (const r of cell.rounds) {
      const cc = String(r.country_code || "").trim().toUpperCase();
      if (countryFilter !== "ALL" && cc !== countryFilter) continue;

      const icon = L.divIcon({
        className: "custom-pin-icon",
        html: `<div class="custom-pin-badge" style="background:${color};">${r.round_number}</div>`,
        iconSize: [18, 18],
        iconAnchor: [9, 9],
        popupAnchor: [0, -9],
      });

      const marker = L.marker([r.lat, r.lng], { icon });
      marker.bindPopup(() => buildMarkerPopupHtml(cell, r), { maxWidth: 320 });
      markers.push(marker);
      shownPins++;
    }
  }

  if (typeof layer.addLayers === "function") {
    layer.addLayers(markers);
  } else {
    markers.forEach((m) => layer.addLayer(m));
  }

  layer.addTo(map);
  pinMapState.markersLayer = layer;

  const badge = document.getElementById("pinMapCountBadge");
  if (badge) {
    badge.textContent = `แสดง ${shownPins.toLocaleString()} / ${totalLoadedPins.toLocaleString()} หมุด (${pinMapState.selectedCells.size} ช่อง)`;
  }

  renderPinMapLegend();
};

function renderPinMapLegend() {
  const legendEl = document.getElementById("pinMapLegend");
  if (!legendEl) return;

  if (pinMapState.colorMode === "category") {
    const items = ["moving", "nm_5kable", "non_5kable", "special", "other"].map((k) => {
      const m = PIN_CATEGORY_META[k];
      return `<span class="pin-legend-item"><span class="pin-dot" style="background:${m.color};"></span>${escapeHtml(m.label)}</span>`;
    });
    legendEl.innerHTML = `<strong style="color:#475569;">คำอธิบายสี (ประเภทเกม):</strong> ${items.join("")}`;
    return;
  }

  if (pinMapState.colorMode === "slot") {
    const labels = {
      1: "G1",
      2: "G2",
      3: "G3 (NM 5K)",
      4: "G4 (Non-5K)",
      5: "G5 (Non-5K)",
      6: "G6 (Move)",
      7: "G7 (Special)",
    };
    const items = [1, 2, 3, 4, 5, 6, 7].map(
      (g) => `<span class="pin-legend-item"><span class="pin-dot" style="background:${SLOT_COLORS[g]};"></span>${labels[g]}</span>`
    );
    legendEl.innerHTML = `<strong style="color:#475569;">คำอธิบายสี (G1–G7):</strong> ${items.join("")}`;
    return;
  }

  // Week mode
  const selectedWeekIds = new Set();
  for (const key of pinMapState.selectedCells) {
    const cell = pinMapState.cellMap.get(key);
    if (cell) selectedWeekIds.add(cell.week.id);
  }
  const selectedWeeks = pinMapState.weeks
    .filter((w) => selectedWeekIds.has(w.id))
    .sort((a, b) => a.id - b.id);

  if (selectedWeeks.length === 0) {
    legendEl.innerHTML = `<span style="color:#64748b;">📅 โหมดสีตามวีค: ไล่เฉดจากสีน้ำเงิน (เก่า) ➔ แดง (ใหม่) — กรุณาติ๊กเลือกวีคใน Matrix ด้านซ้าย</span>`;
    return;
  }

  const items = selectedWeeks.map(
    (w) => `<span class="pin-legend-item"><span class="pin-dot" style="background:${getWeekRecencyColor(w.id)};"></span>${escapeHtml(w.title)}</span>`
  );
  legendEl.innerHTML = `<strong style="color:#475569;">สีตามวีค (เก่า ➔ ใหม่):</strong> ${items.join("")}`;
}

window.pinMapFitBounds = function () {
  const map = pinMapState.leafletMap;
  if (!map || !pinMapState.markersLayer) return;

  const latLngs = [];
  pinMapState.markersLayer.eachLayer((l) => {
    if (typeof l.getLatLng === "function") latLngs.push(l.getLatLng());
  });

  if (latLngs.length === 0) {
    map.setView([20, 10], 2);
    return;
  }

  const bounds = L.latLngBounds(latLngs);
  if (bounds.isValid()) {
    map.fitBounds(bounds, { padding: [36, 36], maxZoom: 12 });
  }
};

window.triggerPinMapForceSync = async function () {
  if (!adminDb) return;
  const btn = document.getElementById("pinMapForceSyncBtn");
  const originalText = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = "⏳ กำลังส่งคำขอ...";

  try {
    const { data: req, error } = await adminDb
      .from("sync_requests")
      .insert({ status: "pending", requested_by: "admin_map" })
      .select()
      .single();

    if (error) throw error;
    btn.innerHTML = "🔄 กำลัง Sync...";

    let attempts = 0;
    const interval = setInterval(async () => {
      attempts++;
      const { data: check } = await adminDb
        .from("sync_requests")
        .select("status")
        .eq("id", req.id)
        .single();

      if (check && check.status === "completed") {
        clearInterval(interval);
        btn.innerHTML = "✅ Sync สำเร็จ";
        btn.disabled = false;
        setTimeout(() => {
          btn.innerHTML = originalText;
        }, 2500);
        await loadPinMapData();
      } else if (check && check.status === "failed") {
        clearInterval(interval);
        btn.innerHTML = "❌ Sync ล้มเหลว";
        btn.disabled = false;
        setTimeout(() => {
          btn.innerHTML = originalText;
        }, 2500);
        alert("❌ Sync ล้มเหลว กรุณาตรวจสอบ logs");
      } else if (attempts >= 12) {
        clearInterval(interval);
        btn.innerHTML = originalText;
        btn.disabled = false;
        alert("📡 ส่งคำขอ Sync แล้ว (หากรัน start-sync.bat ระบบจะซิงค์ทันที หรือรอ GitHub Actions ตามรอบ)");
      }
    }, 2000);
  } catch (err) {
    btn.innerHTML = originalText;
    btn.disabled = false;
    alert("เกิดข้อผิดพลาด: " + err.message);
  }
};
