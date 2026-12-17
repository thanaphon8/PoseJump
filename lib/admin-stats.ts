import { ObjectId, type Db } from "mongodb";
import { purgeOrphansThrottled } from "./purge-orphans";
// branches.ts / departments.ts อยู่ที่ app/components/ (lib/ อยู่ราก โปรเจกต์)
import {
  branchCode,
  branchLabel,
  branchProvince,
  branchRegion,
  getBranch,
} from "../app/components/branches";
import { getCompany, getDepartment } from "../app/components/departments";
import {
  DEFAULT_DAILY_GOAL,
  RESET_MS,
  gameDayKey,
  goalOfDate,
  pointsEnabledOfDate,
} from "../app/components/goal";
import {
  bansOfDay,
  idVariants,
  publicBan,
  voidedUsersByDay,
  voidedUsersOfDay,
  type PublicBan,
} from "./bans";

// ชื่อ collection ที่เก็บรอบกระโดด ดูจาก app/api/sessions/route.ts
// ห้ามใช้ "sessions" เพราะ lib/auth.ts ใช้เก็บเซสชันล็อกอิน
const JUMPS_COLLECTION = "jumps";

// เวลาไทย UTC+7 ไม่มี DST
export const DAY_MS = 864e5;
const TZ_MS = 7 * 3600e3;

// กติกา: 100 คนแรกที่ถึงเป้ารายวัน ได้ 50 point
// แจก point ถึงวันเกมสุดท้ายที่ goal.ts กำหนด (POINTS_LAST_DAY) หลังจากนั้นไม่แจก
export const POINT_QUOTA = 100;
export const POINT_REWARD = 50;
// วันที่หน้า admin นับ point ตามกติกา 100 คนแรกเฉพาะคนที่ถึงเป้า "ตั้งแต่เวลานี้เป็นต้นไป" (epoch ms)
// คนที่ถึงเป้าก่อนเวลานี้ยังเก็บยอดโดดและลำดับถึงเป้าไว้ แต่ไม่แสดง +50 (admin ส่งย้อนหลังให้เอง)
// ลำดับสำหรับโควตา 100 คนนับเฉพาะคนที่ถึงเป้าตั้งแต่เวลานี้
// Infinity = ทั้งวันไม่นับ point ตามกติกา
// ถ้า admin แก้ไขวันนั้นเองจากหน้าแก้ไข (goal_hits.adminEdited) ใช้ค่าที่ admin ตั้ง
// key = วันเกม (เริ่ม 06:00 น. ไทย) เหมือนฝั่งผู้ใช้
export const RULE_POINTS_FROM: Readonly<Record<string, number>> = {
  "2026-12-15": Infinity,
  "2026-12-16": Date.parse("2026-12-16T11:20:00+07:00"),
};
// เป้ารายวันเปลี่ยนตามสัปดาห์ ดู app/components/goal.ts (goalOfDate)
// DAILY_GOAL คงไว้เป็นค่าเริ่มต้นเพื่อไม่ให้ไฟล์อื่นที่ import อยู่พัง
export const DAILY_GOAL = DEFAULT_DAILY_GOAL;

// "วัน" ทั้งหมดในหน้า admin = วันเกมเหมือนฝั่งผู้ใช้ (06:00 น. ถึง 05:59 น. ของวันถัดไป เวลาไทย)
// ymdOf(t) = วันเกมที่เวลา t เช่น 17 ธ.ค. 05:59 น. ยังเป็นวันเกมของ 16 ธ.ค.
export const ymdOf = (t: number) => gameDayKey(t);

// เวลาเริ่มวันเกม (06:00 น. เวลาไทย) ของวัน YYYY-MM-DD เป็น epoch ms
export const dayStartOf = (ymd: string) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d) - TZ_MS + RESET_MS;
};

// เวลาเริ่มวันเกมของวันจันทร์ในสัปดาห์ที่มีวันนั้น (เวลาไทย)
export const mondayOf = (ymd: string) => {
  const s = dayStartOf(ymd);
  // s + TZ_MS - RESET_MS = เที่ยงคืน UTC ของวันที่นั้น
  const dow = new Date(s + TZ_MS - RESET_MS).getUTCDay(); // 0 = อาทิตย์
  return s - ((dow + 6) % 7) * DAY_MS;
};

export const validYmd = (v: unknown): v is string =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(dayStartOf(v));

// YYYY-MM ที่ถูกต้อง (เดือน 01-12)
export const validMonth = (v: unknown): v is string =>
  typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

// เวลาเริ่มวันเกมของวันที่ 1 ของเดือน YYYY-MM และของเดือนถัดไป (06:00 น. ไทย)
export const monthRange = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    start: dayStartOf(`${y}-${pad(m)}-01`),
    end: dayStartOf(`${ny}-${pad(nm)}-01`),
  };
};

// สังกัดของผู้เล่น (ใช้ในหน้า admin: กรอง / จัดกลุ่ม / ส่งออก)
// สำนักงานใหญ่ = มีแผนก / หน้าร้าน = มีแต่สาขา (ตรงกับฝั่งผู้ใช้)
export type OrgInfo = {
  company: string | null;
  workplace: "สำนักงานใหญ่" | "หน้าร้าน" | null;
  department: string | null;
  branch: string | null; // ชื่อสาขาไม่รวมรหัส
  branchCode: string | null; // เช่น "115"
  province: string | null;
  region: string | null;
  groupKey: string | null; // "d:<id>" แผนก / "b:<id>" สาขา
  groupName: string | null;
};

// point ที่ admin ส่ง (amount เป็นบวก) หรือหัก (amount เป็นลบ) ย้อนหลังให้ผู้เล่นในวันนั้น
// เก็บใน collection point_grants (day = วันที่ที่ส่งให้ ไม่ใช่วันที่กดส่ง)
export type GrantItem = {
  id: string;
  amount: number;
  createdAt: number; // เวลาที่ admin กดส่ง/หัก (epoch ms)
};
export type GrantSum = { amount: number; items: GrantItem[] };

export type DayEntry = {
  userId: string;
  name: string;
  username: string;
  employeeId: string | null; // รหัสพนักงาน (ผู้ใช้เก่าที่สมัครก่อนมีฟิลด์นี้เป็น null)
  total: number;
  rounds: number;
  goal: number;
  goalRank: number | null;
  // point ของวันนั้นทั้งหมด = basePoints + grantPoints
  // (grantPoints เป็น 0 เสมอ ถ้าไม่ได้เรียกด้วย { grants: true })
  points: number;
  // point ตามกติกา 100 คนแรกที่ถึงเป้า (หรือค่าที่ admin ตั้งเองจากหน้าแก้ไข)
  basePoints: number;
  // ผลรวม point ที่ admin ส่ง (+) หรือหัก (-) ย้อนหลังให้วันนั้น
  grantPoints: number;
  grants: GrantItem[];
  avatarUrl: string | null;
  org: OrgInfo;
};

// ผู้เล่นที่ถูกแบนในวันนั้น (คะแนนของวันนั้นถูกตัด ไม่อยู่ในอันดับ)
// total / rounds = ยอดที่เคยโดดในวันนั้น (ไว้ให้ admin ดูเท่านั้น ไม่นับเข้ารวม)
export type BannedEntry = {
  userId: string;
  name: string;
  username: string;
  employeeId: string | null;
  avatarUrl: string | null;
  org: OrgInfo;
  total: number;
  rounds: number;
  ban: PublicBan;
};

type Row = Record<string, unknown>;

const idOf = (v: unknown) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function orgFromUser(u?: Row): OrgInfo {
  const company = getCompany(idOf(u?.companyId));
  const dept = getDepartment(idOf(u?.departmentId));
  const branch = getBranch(idOf(u?.branchId));
  return {
    company: company?.name ?? null,
    workplace: dept ? "สำนักงานใหญ่" : branch ? "หน้าร้าน" : null,
    department: dept?.name ?? null,
    branch: branch ? branchLabel(branch) : null,
    branchCode: branch ? branchCode(branch) : null,
    province: branch ? branchProvince(branch) : null,
    region: branch ? branchRegion(branch) : null,
    groupKey: dept ? `d:${dept.id}` : branch ? `b:${branch.id}` : null,
    groupName: dept ? dept.name : branch ? branchLabel(branch) : null,
  };
}

// รูปโปรไฟล์ของผู้เล่น ถ้า field ใน users ไม่ใช่ avatarUrl แก้ที่นี่ที่เดียว
export function avatarOf(u?: Row): string | null {
  const v = u?.avatarUrl;
  return typeof v === "string" && v ? v : null;
}

// รหัสพนักงานของผู้เล่น (field employeeId ใน users)
// ผู้ใช้เก่าที่สมัครก่อนมีฟิลด์นี้จะได้ null
export function employeeIdOf(u?: Row): string | null {
  const v = u?.employeeId;
  return typeof v === "string" && v ? v : null;
}

// userId อาจเก็บเป็น ObjectId หรือ string รองรับทั้งสองแบบ
const toId = (v: unknown) =>
  typeof v === "string" && ObjectId.isValid(v) ? new ObjectId(v) : v;

async function loadUserMap(db: Db, rows: Row[]) {
  const ids = [
    ...new Map(rows.map((r) => [String(r.userId), r.userId])).values(),
  ];
  const users = await db
    .collection("users")
    .find({ _id: { $in: ids.map(toId) as ObjectId[] } })
    .toArray();
  return new Map(users.map((u) => [String(u._id), u as Row]));
}

// ตัดรอบกระโดดของบัญชีที่ถูกลบไปแล้วออก (ไม่มี doc ใน users)
// เป็นด่านสำรอง เผื่อรอบ purge ยังไม่ถึงเวลา
const aliveOnly = (rows: Row[], userMap: Map<string, Row>) =>
  rows.filter((r) => userMap.has(String(r.userId)));

// point ที่ admin ตั้งเองจากหน้าแก้ไข (goal_hits ที่มี adminEdited) ในช่วงวัน [fromYmd, toYmd]
// คืน Map<วัน YYYY-MM-DD, Map<userId, award>> ใช้แทนกติกา 100 คนแรก
// (เช่น admin เลือก "ไม่ให้ point" ผู้เล่นไม่ได้ point จริง หน้า admin ต้องไม่แสดง point ให้)
async function adminAwardsByDay(
  db: Db,
  fromYmd: string,
  toYmd: string
): Promise<Map<string, Map<string, number>>> {
  const rows = await db
    .collection("goal_hits")
    .find({ day: { $gte: fromYmd, $lte: toYmd }, adminEdited: true })
    .toArray();

  const out = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (typeof r.award !== "number") continue;
    const day = String(r.day);
    let byUser = out.get(day);
    if (!byUser) {
      byUser = new Map();
      out.set(day, byUser);
    }
    byUser.set(String(r.userId), r.award);
  }
  return out;
}

// รอบกระโดดของหนึ่งวันเกม (เรียงเวลาแล้ว) -> ผลของทุกคน เรียงตามยอดรวมมากไปน้อย
// goalRank = ลำดับเวลาที่ยอดสะสมของวันนั้นถึงเป้า (1 = ถึงก่อน)
// awards = point ที่ admin ตั้งเองของวันนั้น (userId -> award) ถ้ามีใช้แทนกติกา 100 คนแรก
function buildDay(
  rows: Row[],
  userMap: Map<string, Row>,
  awards?: Map<string, number>
): DayEntry[] {
  if (rows.length === 0) return [];

  // เป้าของวันนี้ (ทุกแถวใน rows อยู่วันเกมเดียวกัน)
  const dayYmd = ymdOf(Number(rows[0].ts));
  const goal = goalOfDate(dayYmd);
  // วันนี้ยังแจก point หรือไม่ (ใช้วันเกม ให้ตรงกับเซิร์ฟเวอร์ที่ให้ point)
  const pointsOn = pointsEnabledOfDate(gameDayKey(Number(rows[0].ts)));
  // เวลาเริ่มนับ point ตามกติกาของวันนี้ (ดู RULE_POINTS_FROM) ไม่ตั้ง = นับทั้งวัน
  const ruleFrom = RULE_POINTS_FROM[dayYmd] ?? 0;

  const acc = new Map<
    string,
    { total: number; rounds: number; goalAt: number | null }
  >();
  for (const r of rows) {
    const k = String(r.userId);
    const a = acc.get(k) ?? { total: 0, rounds: 0, goalAt: null };
    a.total += Number(r.total) || 0;
    a.rounds += 1;
    if (a.goalAt === null && a.total >= goal) {
      a.goalAt = Number(r.ts);
    }
    acc.set(k, a);
  }

  const order = [...acc.entries()]
    .filter(([, a]) => a.goalAt !== null)
    .sort((a, b) => (a[1].goalAt as number) - (b[1].goalAt as number))
    .map(([k]) => k);
  const rankOf = new Map(order.map((k, i) => [k, i + 1]));
  // ลำดับสำหรับโควตา point: นับเฉพาะคนที่ถึงเป้าตั้งแต่เวลาเริ่มนับ point
  const quotaRankOf = new Map(
    order
      .filter((k) => (acc.get(k)?.goalAt as number) >= ruleFrom)
      .map((k, i) => [k, i + 1])
  );

  return [...acc.entries()]
    .map(([k, a]) => {
      const u = userMap.get(k);
      const goalRank = rankOf.get(k) ?? null;
      const quotaRank = quotaRankOf.get(k);
      const rule =
        pointsOn && quotaRank !== undefined && quotaRank <= POINT_QUOTA
          ? POINT_REWARD
          : 0;
      const set = awards?.get(k);
      const pts = set !== undefined ? set : rule;
      return {
        userId: k,
        name: String(u?.nickname ?? u?.display ?? "?"),
        username: String(u?.username ?? ""),
        employeeId: employeeIdOf(u),
        total: a.total,
        rounds: a.rounds,
        goal,
        goalRank,
        points: pts,
        basePoints: pts,
        grantPoints: 0,
        grants: [] as GrantItem[],
        avatarUrl: avatarOf(u),
        org: orgFromUser(u),
      };
    })
    .sort((a, b) => b.total - a.total);
}

// point ที่ admin ส่ง/หักย้อนหลัง ในช่วงวัน [fromYmd, toYmd] (รวมทั้งสองวัน)
// คืน Map<วัน YYYY-MM-DD, Map<userId, ผลรวม + รายการ>>
export async function grantsByDay(
  db: Db,
  fromYmd: string,
  toYmd: string
): Promise<Map<string, Map<string, GrantSum>>> {
  const rows = await db
    .collection("point_grants")
    .find({ day: { $gte: fromYmd, $lte: toYmd } })
    .sort({ createdAt: 1 })
    .toArray();

  const out = new Map<string, Map<string, GrantSum>>();
  for (const r of rows) {
    const amount = Number(r.amount);
    if (!Number.isFinite(amount) || amount === 0) continue;
    const day = String(r.day);
    const uid = String(r.userId);
    let byUser = out.get(day);
    if (!byUser) {
      byUser = new Map();
      out.set(day, byUser);
    }
    const g = byUser.get(uid) ?? { amount: 0, items: [] as GrantItem[] };
    g.amount += amount;
    g.items.push({
      id: String(r._id),
      amount,
      createdAt: Number(r.createdAt) || 0,
    });
    byUser.set(uid, g);
  }
  return out;
}

// รวม point ที่ admin ส่ง/หักย้อนหลัง เข้ากับผลของวันนั้น เหมือนได้ point ปกติ
// คนที่ไม่ได้โดดแต่มีรายการส่ง point จะถูกเพิ่มเป็นแถว (โดด 0 ครั้ง)
// คนที่ถูกแบนในวันนั้น (voided) ไม่นับ เหมือนคะแนนวันนั้นถูกตัดทั้งหมด
async function mergeGrants(
  db: Db,
  list: DayEntry[],
  day: string,
  grants: Map<string, GrantSum> | undefined,
  voided: { has(id: string): boolean } | undefined,
  userMap: Map<string, Row>
): Promise<DayEntry[]> {
  if (!grants || grants.size === 0) return list;

  const missing = [...grants.keys()].filter((k) => !userMap.has(k));
  if (missing.length > 0) {
    const more = await loadUserMap(
      db,
      missing.map((userId) => ({ userId }))
    );
    more.forEach((v, k) => userMap.set(k, v));
  }

  const have = new Set(list.map((e) => e.userId));
  const merged: DayEntry[] = list.map((e) => {
    const g = grants.get(e.userId);
    return g
      ? {
          ...e,
          points: e.basePoints + g.amount,
          grantPoints: g.amount,
          grants: g.items,
        }
      : e;
  });

  const goal = goalOfDate(day);
  for (const [uid, g] of grants) {
    if (have.has(uid) || voided?.has(uid)) continue;
    const u = userMap.get(uid);
    if (!u) continue; // บัญชีถูกลบแล้ว
    merged.push({
      userId: uid,
      name: String(u.nickname ?? u.display ?? "?"),
      username: String(u.username ?? ""),
      employeeId: employeeIdOf(u),
      total: 0,
      rounds: 0,
      goal,
      goalRank: null,
      points: g.amount,
      basePoints: 0,
      grantPoints: g.amount,
      grants: g.items,
      avatarUrl: avatarOf(u),
      org: orgFromUser(u),
    });
  }
  return merged;
}

// เติมสังกัด (org) รูปโปรไฟล์ และรหัสพนักงาน ให้แถวที่มี userId
// ใช้กับ route สัปดาห์/เดือนที่สร้างแถวเอง
export async function withOrg<T extends { userId: string }>(
  db: Db,
  rows: T[]
): Promise<
  (T & { org: OrgInfo; avatarUrl: string | null; employeeId: string | null })[]
> {
  if (rows.length === 0) return [];
  const userMap = await loadUserMap(db, rows as unknown as Row[]);
  return rows.map((r) => {
    const u = userMap.get(r.userId);
    return {
      ...r,
      org: orgFromUser(u),
      avatarUrl: avatarOf(u),
      employeeId: employeeIdOf(u),
    };
  });
}

// ผลของทุกคนในหนึ่งวันเกม
// start ต้องเป็นเวลาเริ่มวันเกม (06:00 น. ไทย) ใช้ dayStartOf(ymd)
// ผู้เล่นที่ถูกแบนในวันนั้นถูกตัดออกก่อนคำนวณ เหมือนไม่ได้เล่น
// ลำดับถึงเป้าและ point ของคนที่เหลือจึงเลื่อนขึ้นเอง (คนที่ 101 ขึ้นมาแทน)
// opts.grants = true: รวม point ที่ admin ส่ง/หักย้อนหลังของวันนั้นเข้า points ด้วย
export async function computeDay(
  db: Db,
  start: number,
  opts: { grants?: boolean } = {}
): Promise<DayEntry[]> {
  // ลบข้อมูลของบัญชีที่ไม่มีอยู่แล้วออกจากฐานข้อมูลจริง (ไม่เกิน 1 ครั้ง/นาที)
  await purgeOrphansThrottled(db);

  const day = ymdOf(start);
  const voided = await voidedUsersOfDay(db, day);

  const rows = (await db
    .collection(JUMPS_COLLECTION)
    .find({ ts: { $gte: start, $lt: start + DAY_MS } })
    .sort({ ts: 1 })
    .toArray()) as Row[];

  const grants = opts.grants
    ? (await grantsByDay(db, day, day)).get(day)
    : undefined;
  if (rows.length === 0 && !grants) return [];

  const userMap =
    rows.length > 0 ? await loadUserMap(db, rows) : new Map<string, Row>();
  const kept = aliveOnly(rows, userMap).filter(
    (r) => !voided.has(String(r.userId))
  );
  const awards = (await adminAwardsByDay(db, day, day)).get(day);
  const built = buildDay(kept, userMap, awards);
  return opts.grants
    ? mergeGrants(db, built, day, grants, voided, userMap)
    : built;
}

// ผู้เล่นที่ถูกแบนในวันนั้น (ไว้ให้หน้า admin แสดงและปลดแบน)
export async function computeDayBanned(
  db: Db,
  start: number
): Promise<BannedEntry[]> {
  const bans = await bansOfDay(db, ymdOf(start));
  if (bans.length === 0) return [];

  const userMap = await loadUserMap(
    db,
    bans.map((b) => ({ userId: b.userId }))
  );
  const rows = (await db
    .collection(JUMPS_COLLECTION)
    .find({
      ts: { $gte: start, $lt: start + DAY_MS },
      userId: { $in: bans.flatMap((b) => idVariants(b.userId)) },
    })
    .toArray()) as Row[];

  const sums = new Map<string, { total: number; rounds: number }>();
  for (const r of rows) {
    const k = String(r.userId);
    const a = sums.get(k) ?? { total: 0, rounds: 0 };
    a.total += Number(r.total) || 0;
    a.rounds += 1;
    sums.set(k, a);
  }

  const now = Date.now();
  const out: BannedEntry[] = [];
  for (const b of bans) {
    const k = String(b.userId);
    const u = userMap.get(k);
    if (!u) continue; // บัญชีถูกลบแล้ว
    const s = sums.get(k) ?? { total: 0, rounds: 0 };
    out.push({
      userId: k,
      name: String(u.nickname ?? u.display ?? "?"),
      username: String(u.username ?? ""),
      employeeId: employeeIdOf(u),
      avatarUrl: avatarOf(u),
      org: orgFromUser(u),
      total: s.total,
      rounds: s.rounds,
      ban: publicBan(b, now),
    });
  }
  return out.sort((a, b) => b.ban.bannedAt - a.ban.bannedAt);
}

// ผลหลายวันในครั้งเดียว (ดึงฐานข้อมูลรอบเดียว) start ต้องเป็นเวลาเริ่มวันเกม (06:00 น. ไทย)
// คืนอาร์เรย์ยาว (end - start) / 1 วัน แต่ละช่อง = ผลของวันเกมนั้น
// วันที่ผู้เล่นถูกแบนถูกตัดออก (ยอดโดด ลำดับ point) เหมือนไม่ได้เล่นวันนั้น
// opts.grants = true: รวม point ที่ admin ส่ง/หักย้อนหลังของแต่ละวันเข้า points ด้วย
export async function computeRange(
  db: Db,
  start: number,
  end: number,
  opts: { grants?: boolean } = {}
): Promise<DayEntry[][]> {
  // ลบข้อมูลของบัญชีที่ไม่มีอยู่แล้วออกจากฐานข้อมูลจริง (ไม่เกิน 1 ครั้ง/นาที)
  await purgeOrphansThrottled(db);

  const n = Math.max(0, Math.round((end - start) / DAY_MS));
  const out: DayEntry[][] = Array.from({ length: n }, () => []);
  if (n === 0) return out;

  const rows = (await db
    .collection(JUMPS_COLLECTION)
    .find({ ts: { $gte: start, $lt: end } })
    .sort({ ts: 1 })
    .toArray()) as Row[];

  const grantMap = opts.grants
    ? await grantsByDay(db, ymdOf(start), ymdOf(end - 1))
    : null;
  if (rows.length === 0 && (!grantMap || grantMap.size === 0)) return out;

  const voidedByDay = await voidedUsersByDay(db, ymdOf(start), ymdOf(end - 1));
  const awardMap = await adminAwardsByDay(db, ymdOf(start), ymdOf(end - 1));

  const userMap =
    rows.length > 0 ? await loadUserMap(db, rows) : new Map<string, Row>();
  const buckets: Row[][] = Array.from({ length: n }, () => []);
  for (const r of aliveOnly(rows, userMap)) {
    const i = Math.floor((Number(r.ts) - start) / DAY_MS);
    if (i >= 0 && i < n) {
      if (voidedByDay.get(ymdOf(start + i * DAY_MS))?.has(String(r.userId)))
        continue;
      buckets[i].push(r);
    }
  }

  for (let i = 0; i < n; i++) {
    const day = ymdOf(start + i * DAY_MS);
    const built = buildDay(buckets[i], userMap, awardMap.get(day));
    if (grantMap) {
      out[i] = await mergeGrants(
        db,
        built,
        day,
        grantMap.get(day),
        voidedByDay.get(day),
        userMap
      );
    } else {
      out[i] = built;
    }
  }
  return out;
}

// เวลาของรอบกระโดดแรกสุด (เริ่มกิจกรรม) null = ยังไม่มีข้อมูล
// นับเฉพาะรอบของบัญชีที่ยังอยู่ (บัญชีที่ลบแล้วไม่ทำให้วันเริ่มกิจกรรมเพี้ยน)
export async function firstJumpTs(db: Db): Promise<number | null> {
  const users = await db
    .collection("users")
    .find({}, { projection: { _id: 1 } })
    .toArray();
  if (users.length === 0) return null;

  const ids: unknown[] = users.flatMap((u) => [u._id, String(u._id)]);
  const row = await db
    .collection(JUMPS_COLLECTION)
    .find({ userId: { $in: ids } })
    .sort({ ts: 1 })
    .limit(1)
    .next();
  const t = Number(row?.ts);
  return Number.isFinite(t) ? t : null;
}