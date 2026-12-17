// ====================================================================
// GeoGuessr Weekly Challenge — Backfill Challenge Round Locations
// สคริปต์รันครั้งเดียวเพื่อดึงพิกัดจุดเฉลย 5 รอบย้อนหลังของทุก Challenge ใน Supabase
// การใช้งาน:
//   npm run backfill-rounds
//   node backfill-rounds.js --force        (ดึงใหม่ทับของเดิมทั้งหมด)
//   node backfill-rounds.js --week=12      (เฉพาะ week_id = 12)
// ====================================================================

require("dotenv").config();

if (typeof globalThis.WebSocket === "undefined") {
  try {
    globalThis.WebSocket = require("ws");
  } catch (e) {}
}

const { createClient } = require("@supabase/supabase-js");
const { lookupCountryCode } = require("./country-lookup");

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEOGUESSR_COOKIE = process.env.GEOGUESSR_COOKIE;

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("❌ ขาด SUPABASE_URL หรือ SUPABASE_SERVICE_ROLE_KEY ใน .env");
  process.exit(1);
}

if (!GEOGUESSR_COOKIE) {
  console.error("❌ ขาด GEOGUESSR_COOKIE ใน .env");
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseCliArgs() {
  const args = process.argv.slice(2);
  let force = false;
  let weekId = null;
  for (const a of args) {
    if (a === "--force") force = true;
    else if (a.startsWith("--week=")) {
      const n = parseInt(a.slice("--week=".length), 10);
      if (Number.isFinite(n)) weekId = n;
    }
  }
  return { force, weekId };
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

async function extractRoundsFromGame(game) {
  const rawRounds = Array.isArray(game?.rounds) ? game.rounds : [];
  if (rawRounds.length === 0) return [];

  const extracted = [];
  for (let idx = 0; idx < Math.min(5, rawRounds.length); idx++) {
    const r = rawRounds[idx];
    if (!r || typeof r.lat !== "number" || typeof r.lng !== "number") continue;
    if (!Number.isFinite(r.lat) || !Number.isFinite(r.lng)) continue;

    let countryCode = null;
    try {
      countryCode = await lookupCountryCode(r.lat, r.lng);
    } catch (e) {}
    if (!countryCode && r.streakLocationCode) {
      countryCode = String(r.streakLocationCode).trim().toUpperCase() || "";
    }

    extracted.push({
      round_number: idx + 1,
      lat: r.lat,
      lng: r.lng,
      pano_id: r.panoId ? String(r.panoId) : "",
      heading: typeof r.heading === "number" && Number.isFinite(r.heading) ? r.heading : null,
      pitch: typeof r.pitch === "number" && Number.isFinite(r.pitch) ? r.pitch : null,
      zoom: typeof r.zoom === "number" && Number.isFinite(r.zoom) ? r.zoom : null,
      country_code: countryCode || "",
    });
  }
  return extracted;
}

async function fetchRoundsForToken(token, cookieHeader) {
  const headers = {
    Cookie: cookieHeader,
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  };

  // 1. ดึงจาก Highscores API ก่อน (มี game.rounds พร้อมข้อมูลแต่ละรอบครบ)
  const hsUrl = `https://www.geoguessr.com/api/v3/results/highscores/${encodeURIComponent(token)}?friends=false&limit=1&minRounds=1`;
  const resp = await fetch(hsUrl, { headers });

  if (resp.status === 401 || resp.status === 403) {
    return { status: resp.status, rounds: [], authError: true };
  }

  if (resp.ok) {
    const data = await resp.json();
    const items = Array.isArray(data?.items) ? data.items : [];
    for (const item of items) {
      if (Array.isArray(item.game?.rounds) && item.game.rounds.length > 0) {
        const rounds = await extractRoundsFromGame(item.game);
        if (rounds.length > 0) {
          return { status: resp.status, rounds, authError: false };
        }
      }
    }
  }

  // 2. Fallback: ลองดึงจาก Challenge endpoint เผื่อกรณีไม่มีผลคะแนนใน highscores
  const chUrl = `https://www.geoguessr.com/api/v3/challenges/${encodeURIComponent(token)}`;
  const chResp = await fetch(chUrl, { headers });
  if (chResp.status === 401 || chResp.status === 403) {
    return { status: chResp.status, rounds: [], authError: true };
  }
  if (chResp.ok) {
    const chData = await chResp.json();
    const gameObj = chData?.game || chData;
    if (Array.isArray(gameObj?.rounds) && gameObj.rounds.length > 0) {
      const rounds = await extractRoundsFromGame(gameObj);
      if (rounds.length > 0) {
        return { status: chResp.status, rounds, authError: false };
      }
    }
  }

  return { status: resp.status, rounds: [], authError: false };
}

async function main() {
  const { force, weekId } = parseCliArgs();
  console.log("🗺️ เริ่มต้นการดึงหมุดโจทย์ย้อนหลัง (Backfill Challenge Rounds)...");
  if (force) console.log("⚡ โหมด --force: ดึงข้อมูลใหม่ทับของเดิมทั้งหมด");
  if (weekId !== null) console.log(`📌 กรองเฉพาะ Week ID: ${weekId}`);

  // 1. ตรวจสอบตาราง challenge_rounds และนับข้อมูลที่มีอยู่แล้ว
  const { data: existingRows, error: exErr } = await fetchAllRows(() =>
    supabase
      .from("challenge_rounds")
      .select("challenge_id, round_number")
      .order("id", { ascending: true })
  );

  if (exErr) {
    console.error("❌ ไม่สามารถอ่านตาราง challenge_rounds:", exErr.message);
    console.error("👉 กรุณารันคำสั่ง SQL จากไฟล์ supabase_schema.sql ใน Supabase SQL Editor ก่อน");
    process.exit(1);
  }

  const existingCounts = new Map();
  for (const r of existingRows || []) {
    existingCounts.set(r.challenge_id, (existingCounts.get(r.challenge_id) || 0) + 1);
  }

  // 2. โหลดข้อมูล Weeks & Challenges
  const { data: weeks, error: wErr } = await fetchAllRows(() =>
    supabase.from("weeks").select("id, title").order("id", { ascending: true })
  );
  if (wErr) {
    console.error("❌ ไม่สามารถโหลดตาราง weeks:", wErr.message);
    process.exit(1);
  }
  const weekTitleMap = new Map((weeks || []).map((w) => [w.id, w.title]));

  const { data: challenges, error: chErr } = await fetchAllRows(() => {
    let q = supabase
      .from("challenges")
      .select("id, week_id, map_number, seed_number, sub_seed_number, name, token")
      .neq("token", "")
      .order("week_id", { ascending: true })
      .order("id", { ascending: true });
    if (weekId !== null) q = q.eq("week_id", weekId);
    return q;
  });

  if (chErr) {
    console.error("❌ ไม่สามารถโหลดตาราง challenges:", chErr.message);
    process.exit(1);
  }

  const validChallenges = (challenges || []).filter((c) => c.token && c.token.trim() !== "");
  console.log(`🔍 พบ Challenges ที่มีลิงก์ทั้งหมด ${validChallenges.length} รายการ\n`);

  const cookieHeader = GEOGUESSR_COOKIE.includes("=")
    ? GEOGUESSR_COOKIE
    : `_ncfa=${GEOGUESSR_COOKIE}`;

  let skippedComplete = 0;
  let newlySavedChallenges = 0;
  let newlySavedRounds = 0;
  let emptyCount = 0;
  let errorCount = 0;
  const allUpserts = [];

  for (let i = 0; i < validChallenges.length; i++) {
    const ch = validChallenges[i];
    const existingCount = existingCounts.get(ch.id) || 0;
    const mapNum = ch.map_number || ch.seed_number;
    const subSeed = ch.sub_seed_number || 1;
    const wTitle = weekTitleMap.get(ch.week_id) || `Week #${ch.week_id}`;
    const label = `[${wTitle}] G${mapNum} Seed ${subSeed} (${ch.token})`;

    if (!force && existingCount >= 5) {
      skippedComplete++;
      continue;
    }

    if (i > 0) await sleep(150);

    try {
      const res = await fetchRoundsForToken(ch.token, cookieHeader);
      if (res.authError) {
        console.error(`🚨 HTTP ${res.status} Unauthorized/Forbidden ที่ ${label} — Cookie _ncfa น่าจะหมดอายุ กรุณาอัปเดตก่อนรันใหม่`);
        errorCount++;
        break;
      }

      if (!res.rounds || res.rounds.length === 0) {
        console.log(`  ⚠️ ${label}: ไม่พบข้อมูลรอบ (อาจยังไม่มีใครเล่น หรือ HTTP ${res.status})`);
        emptyCount++;
        continue;
      }

      for (const r of res.rounds) {
        allUpserts.push({ challenge_id: ch.id, ...r });
      }
      newlySavedChallenges++;
      newlySavedRounds += res.rounds.length;
      const codes = res.rounds.map((r) => r.country_code || "??").join(", ");
      console.log(`  ✅ ${label}: ดึงได้ ${res.rounds.length} รอบ [${codes}]`);
    } catch (err) {
      console.warn(`  ❌ ${label}: ${err.message}`);
      errorCount++;
    }
  }

  if (allUpserts.length > 0) {
    console.log(`\n💾 กำลังบันทึกข้อมูลหมุด ${allUpserts.length} รอบลง Supabase...`);
    for (let i = 0; i < allUpserts.length; i += 500) {
      const chunk = allUpserts.slice(i, i + 500);
      const { error: upErr } = await supabase
        .from("challenge_rounds")
        .upsert(chunk, { onConflict: "challenge_id,round_number" });
      if (upErr) {
        console.error("❌ บันทึกลง Supabase ไม่สำเร็จ:", upErr.message);
        process.exit(1);
      }
    }
  }

  console.log("\n==================================================");
  console.log("📊 สรุปผลการ Backfill Challenge Rounds");
  console.log(`   • ตรวจสอบทั้งหมด:       ${validChallenges.length} seeds`);
  console.log(`   • มีครบ 5 รอบอยู่แล้ว:    ${skippedComplete} seeds`);
  console.log(`   • ดึงและบันทึกใหม่สำเร็จ: ${newlySavedChallenges} seeds (${newlySavedRounds} หมุด)`);
  console.log(`   • ไม่พบข้อมูล/ยังไม่มีคนเล่น: ${emptyCount} seeds`);
  console.log(`   • ข้อผิดพลาด:            ${errorCount} รายการ`);
  console.log("==================================================");
}

main().catch((err) => {
  console.error("❌ Fatal Error:", err);
  process.exit(1);
});
