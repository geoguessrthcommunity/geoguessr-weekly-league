// ====================================================================
// GeoGuessr Weekly Challenge — On-Demand Player Profile Sync
// ดึงข้อมูลโปรไฟล์ผู้เล่นจาก https://www.geoguessr.com/api/v3/users/<id>
// บันทึกลงตาราง player_profiles ใน Supabase (เก็บทั้งคอลัมน์สำคัญและ raw_profile JSONB)
// การใช้งาน:
//   npm run sync-profiles
//   node sync-profiles.js --only-missing       (ดึงเฉพาะคนที่ยังไม่เคยดึงโปรไฟล์)
//   node sync-profiles.js --player=<userId>    (ดึงเฉพาะผู้เล่นคนเดียว)
// ====================================================================

require("dotenv").config();

if (typeof globalThis.WebSocket === "undefined") {
  try {
    globalThis.WebSocket = require("ws");
  } catch (e) {}
}

const { createClient } = require("@supabase/supabase-js");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEOGUESSR_COOKIE = process.env.GEOGUESSR_COOKIE || "";

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("❌ ขาด SUPABASE_URL หรือ SUPABASE_SERVICE_ROLE_KEY ใน .env / Secrets");
  process.exit(1);
}

if (!GEOGUESSR_COOKIE) {
  console.warn("⚠️ ไม่พบ GEOGUESSR_COOKIE — จะลองเรียก API แบบไม่แนบคุกกี้ (บางฟิลด์อาจไม่ครบหรือติด HTTP 401/403)");
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseCliArgs() {
  const args = process.argv.slice(2);
  let onlyMissing = false;
  let playerId = "";
  for (const a of args) {
    if (a === "--only-missing") onlyMissing = true;
    else if (a.startsWith("--player=")) {
      playerId = a.slice("--player=".length).trim();
    }
  }
  return { onlyMissing, playerId };
}

async function fetchAllRows(buildQueryFn, pageSize = 1000, maxPages = 100) {
  const all = [];
  for (let page = 0; page < maxPages; page++) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    const { data, error } = await buildQueryFn().range(from, to);
    if (error) return { data: null, error };
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < pageSize) break;
  }
  return { data: all, error: null };
}

function parseIsoOrNull(val) {
  if (!val || typeof val !== "string") return null;
  let trimmed = val.trim();
  if (!trimmed) return null;
  // GeoGuessr บางฟิลด์ส่งมาแบบไม่มี Z ต่อท้าย เช่น "2000-01-01T00:00:00.0000000"
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(trimmed) && !/(Z|[+-]\d{2}:\d{2})$/i.test(trimmed)) {
    trimmed += "Z";
  }
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function parseChangeDate(val) {
  const iso = parseIsoOrNull(val);
  if (!iso) return null;
  // GeoGuessr ใช้ 2000-01-01T00:00:00 เป็นค่า default แปลว่า "ยังไม่เคยเปลี่ยน"
  if (new Date(iso).getTime() <= Date.UTC(2000, 0, 2, 0, 0, 0)) {
    return null;
  }
  return iso;
}

function isValidGeoGuessrUserId(id) {
  if (!id || typeof id !== "string") return false;
  if (id.startsWith("manual_")) return false;
  return /^[a-f0-9]{24}$/i.test(id);
}

function mapApiProfileToRow(playerId, data) {
  const comp = data?.competitive || {};
  const progress = data?.progress || {};
  const club = data?.club || {};
  const pin = data?.pin || {};

  return {
    player_id: playerId,
    nick: String(data?.nick || "").trim(),
    country_code: String(data?.countryCode || "").trim().toLowerCase(),
    account_created_at: parseIsoOrNull(data?.created),
    is_pro: Boolean(data?.isProUser),
    account_type: String(data?.type || "").trim(),
    is_verified: Boolean(data?.isVerified),
    is_banned: Boolean(data?.isBanned),
    chat_ban: Boolean(data?.chatBan),
    is_bot: Boolean(data?.isBotUser),
    is_creator: Boolean(data?.isCreator),
    suspended_until: parseIsoOrNull(data?.suspendedUntil),
    level: typeof progress.level === "number" ? progress.level : null,
    xp: typeof progress.xp === "number" ? progress.xp : null,
    competitive_rating: typeof comp.rating === "number" ? comp.rating : null,
    competitive_elo: typeof comp.elo === "number" ? comp.elo : null,
    competitive_division: typeof comp.division?.type === "number" ? comp.division.type : null,
    on_leaderboard: Boolean(comp.onLeaderboard),
    club_tag: String(club.tag || "").trim(),
    club_id: String(club.clubId || "").trim(),
    club_level: typeof club.level === "number" ? club.level : null,
    pin_url: String(pin.url || data?.customImage || "").trim(),
    full_body_pin: String(data?.fullBodyPin || data?.avatar?.fullBodyPath || "").trim(),
    border_url: String(data?.borderUrl || "").trim(),
    last_nick_change: parseChangeDate(data?.lastNickChange),
    last_country_change: parseChangeDate(data?.lastCountryChange),
    has_steam_access: Boolean(data?.hasSteamAccess),
    raw_profile: data && typeof data === "object" ? data : {},
    synced_at: new Date().toISOString(),
  };
}

async function fetchUserProfile(userId, headers) {
  const url = `https://www.geoguessr.com/api/v3/users/${encodeURIComponent(userId)}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await fetch(url, { headers });

    if (resp.status === 429 && attempt === 0) {
      console.warn(`  ⏳ HTTP 429 Rate Limit สำหรับ ${userId} — รอ 2 วินาทีแล้วลองใหม่...`);
      await sleep(2000);
      continue;
    }

    if (resp.status === 401 || resp.status === 403) {
      return { status: resp.status, data: null, authError: true, notFound: false };
    }

    if (resp.status === 404) {
      return { status: 404, data: null, authError: false, notFound: true };
    }

    if (!resp.ok) {
      return { status: resp.status, data: null, authError: false, notFound: false };
    }

    const data = await resp.json();
    return { status: resp.status, data, authError: false, notFound: false };
  }

  return { status: 429, data: null, authError: false, notFound: false };
}

async function main() {
  const { onlyMissing, playerId } = parseCliArgs();
  console.log("👤 เริ่มต้นการดึงข้อมูลโปรไฟล์ผู้เล่น GeoGuessr...");
  if (onlyMissing) console.log("⚡ โหมด --only-missing: ดึงเฉพาะคนที่ยังไม่เคยมีข้อมูลใน player_profiles");
  if (playerId) console.log(`🎯 โหมด --player: ดึงเฉพาะผู้เล่น ID ${playerId}`);

  // 1. ตรวจสอบตาราง player_profiles และโหลดรายชื่อผู้เล่นที่เคยซิงค์ไว้แล้ว (ถ้าใช้ --only-missing)
  const existingSet = new Set();
  const { data: existingRows, error: exErr } = await fetchAllRows(() =>
    supabase
      .from("player_profiles")
      .select("player_id")
      .order("player_id", { ascending: true })
  );

  if (exErr) {
    console.error("❌ ไม่สามารถอ่านตาราง player_profiles:", exErr.message);
    console.error("👉 กรุณารันคำสั่ง SQL จากไฟล์ supabase_schema.sql ใน Supabase SQL Editor ก่อน");
    process.exit(1);
  }
  for (const r of existingRows || []) {
    existingSet.add(r.player_id);
  }

  // 2. โหลดรายชื่อผู้เล่นจากตาราง players
  const { data: players, error: pErr } = await fetchAllRows(() => {
    let q = supabase.from("players").select("id, username").order("username", { ascending: true });
    if (playerId) q = q.eq("id", playerId);
    return q;
  });

  if (pErr) {
    console.error("❌ ไม่สามารถโหลดตาราง players:", pErr.message);
    process.exit(1);
  }

  const allPlayers = players || [];
  console.log(`🔍 พบผู้เล่นทั้งหมด ${allPlayers.length} คน\n`);

  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  };
  if (GEOGUESSR_COOKIE) {
    headers.Cookie = GEOGUESSR_COOKIE.includes("=")
      ? GEOGUESSR_COOKIE
      : `_ncfa=${GEOGUESSR_COOKIE}`;
  }

  let skippedManual = 0;
  let skippedExisting = 0;
  let updatedCount = 0;
  let notFoundCount = 0;
  let errorCount = 0;
  const rowsToUpsert = [];

  for (let i = 0; i < allPlayers.length; i++) {
    const p = allPlayers[i];
    if (!isValidGeoGuessrUserId(p.id)) {
      skippedManual++;
      continue;
    }

    if (onlyMissing && existingSet.has(p.id)) {
      skippedExisting++;
      continue;
    }

    if (i > 0) await sleep(150);

    try {
      const res = await fetchUserProfile(p.id, headers);
      if (res.authError) {
        console.error(
          `🚨 HTTP ${res.status} Unauthorized/Forbidden ที่ ${p.username} (${p.id}) — Cookie _ncfa อาจหมดอายุหรือไม่มีสิทธิ์ กรุณาอัปเดตก่อนรันใหม่`
        );
        errorCount++;
        break;
      }

      if (res.notFound) {
        console.log(`  ⚠️ [${p.username}] (${p.id}): ไม่พบบัญชี (404 / อาจถูกลบ)`);
        notFoundCount++;
        continue;
      }

      if (!res.data || typeof res.data !== "object") {
        console.log(`  ⚠️ [${p.username}] (${p.id}): ดึงไม่สำเร็จ (HTTP ${res.status})`);
        errorCount++;
        continue;
      }

      const row = mapApiProfileToRow(p.id, res.data);
      rowsToUpsert.push(row);
      updatedCount++;

      const tags = [];
      if (row.country_code) tags.push(row.country_code.toUpperCase());
      if (row.club_tag) tags.push(`[${row.club_tag}]`);
      if (row.level !== null) tags.push(`Lv.${row.level}`);
      if (row.competitive_rating !== null) tags.push(`R:${row.competitive_rating}`);
      if (row.is_banned) tags.push("BANNED");
      console.log(`  ✅ ${p.username} -> ${row.nick || p.username} ${tags.length ? `(${tags.join(" • ")})` : ""}`);
    } catch (err) {
      console.warn(`  ❌ [${p.username}] (${p.id}): ${err.message}`);
      errorCount++;
    }
  }

  if (rowsToUpsert.length > 0) {
    console.log(`\n💾 กำลังบันทึกข้อมูลโปรไฟล์ ${rowsToUpsert.length} คนลง Supabase...`);
    for (let i = 0; i < rowsToUpsert.length; i += 200) {
      const chunk = rowsToUpsert.slice(i, i + 200);
      const { error: upErr } = await supabase
        .from("player_profiles")
        .upsert(chunk, { onConflict: "player_id" });
      if (upErr) {
        console.error("❌ บันทึก player_profiles ไม่สำเร็จ:", upErr.message);
        process.exit(1);
      }
    }
  }

  console.log("\n==================================================");
  console.log("📊 สรุปผลการ Sync Player Profiles");
  console.log(`   • ผู้เล่นทั้งหมด:          ${allPlayers.length} คน`);
  console.log(`   • ข้าม (manual/ID ไม่ใช่ GG): ${skippedManual} คน`);
  console.log(`   • ข้าม (มีข้อมูลแล้ว):      ${skippedExisting} คน`);
  console.log(`   • อัปเดตสำเร็จ:           ${updatedCount} คน`);
  console.log(`   • ไม่พบบัญชี (404):       ${notFoundCount} คน`);
  console.log(`   • ข้อผิดพลาด:             ${errorCount} รายการ`);
  console.log("==================================================");
}

main().catch((err) => {
  console.error("❌ Fatal Error:", err);
  process.exit(1);
});
