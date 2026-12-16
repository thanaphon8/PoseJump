import { NextResponse } from "next/server";
import { getDb } from "@/lib/mongodb";
import { isAdminSession } from "@/lib/admin-auth";
import {
  POINT_QUOTA,
  POINT_REWARD,
  computeDay,
  computeDayBanned,
  dayStartOf,
  validYmd,
  ymdOf,
} from "@/lib/admin-stats";

// GET /api/admin/day?date=YYYY-MM-DD (ไม่ส่ง = วันนี้เวลาไทย)
// entries = ผู้เล่นที่นับคะแนน (ไม่รวมคนที่ถูกแบนในวันนั้น)
//   points = point ทั้งหมดของวันนั้น รวมที่ admin ส่ง/หักย้อนหลังแล้ว
//   basePoints = point ตามกติกา 100 คนแรก / grantPoints = ส่วนที่ admin ส่ง (+) หรือหัก (-)
// banned  = ผู้เล่นที่ถูกแบนในวันนั้น (ไว้แสดงและปลดแบน)
export async function GET(req: Request) {
  if (!(await isAdminSession()))
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const q = new URL(req.url).searchParams.get("date");
  const date = validYmd(q) ? q : ymdOf(Date.now());

  const db = await getDb();
  const start = dayStartOf(date);
  const [list, banned] = await Promise.all([
    computeDay(db, start, { grants: true }),
    computeDayBanned(db, start),
  ]);
  const entries = list.map((e, i) => ({ rank: i + 1, ...e }));

  return NextResponse.json({
    date,
    quota: POINT_QUOTA,
    reward: POINT_REWARD,
    reachedCount: entries.filter((e) => e.goalRank !== null).length,
    // นับเฉพาะคนที่ได้ตามโควตา 100 คนแรก ไม่รวมที่ admin ส่งให้
    awardedCount: entries.filter((e) => e.basePoints > 0).length,
    entries,
    banned,
  });
}