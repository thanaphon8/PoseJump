import { NextResponse } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";
import { isAdminSession } from "@/lib/admin-auth";
import {
  DAY_MS,
  avatarOf,
  computeRange,
  monthRange,
  orgFromUser,
  validMonth,
  ymdOf,
  type GrantItem,
} from "@/lib/admin-stats";

// ชื่อ field รหัสพนักงานใน collection users (เติม/แก้ให้ตรงกับ RegisterForm)
// ใช้ตัวแรกที่มีค่า
const EMP_KEYS = [
  "employeeId",
  "employeeCode",
  "empId",
  "empCode",
  "staffId",
  "staffCode",
];
const employeeCodeOf = (u: Record<string, unknown>) => {
  for (const k of EMP_KEYS) {
    const v = u[k];
    if ((typeof v === "string" && v.trim()) || typeof v === "number")
      return String(v).trim();
  }
  return null;
};

// GET /api/admin/user-month?userId=...&month=YYYY-MM
// ผลรายวันของผู้เล่นหนึ่งคนทั้งเดือน (เวลาไทย) + สังกัดตามที่เลือกตอนสมัคร
// days = วันที่มีรอบกระโดด หรือมี point ที่ admin ส่ง/หักย้อนหลัง
// reached = goalRank !== null (ถึงเป้ารายวัน)
// points = point ทั้งหมดของวัน (รวมที่ admin ส่ง/หัก) / basePoints = ตามกติกา 100 คนแรก
// grantPoints + grants = รายการที่ admin ส่ง (+) หรือหัก (-) ให้วันนั้น พร้อมเวลาที่กด
export async function GET(req: Request) {
  if (!(await isAdminSession()))
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const params = new URL(req.url).searchParams;
  const userId = params.get("userId") ?? "";
  const q = params.get("month");
  if (!userId)
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  const month = validMonth(q) ? q : ymdOf(Date.now()).slice(0, 7);

  const db = await getDb();
  const user = await db
    .collection("users")
    .findOne({ _id: (ObjectId.isValid(userId) ? new ObjectId(userId) : userId) as ObjectId });
  if (!user) return NextResponse.json({ error: "not found" }, { status: 404 });

  const { start, end } = monthRange(month);
  const perDay = await computeRange(db, start, end, { grants: true });
  const uid = String(user._id);

  const days: {
    date: string;
    total: number;
    rounds: number;
    goal: number;
    goalRank: number | null;
    points: number;
    basePoints: number;
    grantPoints: number;
    grants: GrantItem[];
    reached: boolean;
  }[] = [];
  perDay.forEach((list, i) => {
    const e = list.find((x) => x.userId === userId || x.userId === uid);
    if (!e) return;
    days.push({
      date: ymdOf(start + i * DAY_MS),
      total: e.total,
      rounds: e.rounds,
      goal: e.goal,
      goalRank: e.goalRank,
      points: e.points,
      basePoints: e.basePoints,
      grantPoints: e.grantPoints,
      grants: e.grants,
      reached: e.goalRank !== null,
    });
  });

  return NextResponse.json({
    month,
    dayCount: perDay.length,
    user: {
      userId,
      name: String(user.nickname ?? user.display ?? "?"),
      username: String(user.username ?? ""),
      avatarUrl: avatarOf(user as Record<string, unknown>),
      employeeCode: employeeCodeOf(user as Record<string, unknown>),
      org: orgFromUser(user as Record<string, unknown>),
    },
    days,
    reachedCount: days.filter((d) => d.reached).length,
    activeDays: days.filter((d) => d.total > 0).length,
    rewardDays: days.filter((d) => d.points > 0).length,
    points: days.reduce((a, d) => a + d.points, 0),
    grantPoints: days.reduce((a, d) => a + d.grantPoints, 0),
    grantDays: days.filter((d) => d.grantPoints !== 0).length,
    total: days.reduce((a, d) => a + d.total, 0),
  });
}