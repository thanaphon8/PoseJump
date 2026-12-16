import { NextResponse, connection } from "next/server";
import { ObjectId } from "mongodb";
import { getDb } from "@/lib/mongodb";
import { isAdminSession } from "@/lib/admin-auth";
import {
  DAY_MS,
  POINT_REWARD,
  RULE_POINTS_FROM,
  avatarOf,
  computeDay,
  computeDayBanned,
  dayStartOf,
  employeeIdOf,
  grantsByDay,
  orgFromUser,
  validYmd,
  ymdOf,
} from "@/lib/admin-stats";
import { goalOfDate } from "@/app/components/goal";
import { activeBanOf, bansOfDay, idVariants, publicBan } from "@/lib/bans";
import { addUserPoints, deductUserPoints } from "@/lib/points";

// วางที่ app/api/admin/user-day/route.ts
// GET ?userId=...&date=YYYY-MM-DD  (เฉพาะผู้ดูแลที่ล็อกอินแล้ว)
//   คืนผลของผู้เล่นคนนั้นในวันนั้น: ยอดโดดรวม รอบ ลำดับถึงเป้า point และภาพยืนยัน 2 ภาพจาก Drive
//   วันที่ไม่มีรอบกระโดดก็ได้ผลเป็น 0 (ให้ admin เติมย้อนหลังได้) 404 เฉพาะไม่พบผู้เล่น
//   ถ้าผู้เล่นถูกแบนในวันนั้น: ลำดับถึงเป้า/point เป็นว่าง ยอดโดดแสดงไว้ดูเท่านั้น (ไม่นับ)
//   ban = แบนของวันนั้น หรือแบนที่ยังมีผลอยู่ (กรณีแบนข้ามเที่ยงคืน) ไว้โชว์และปลดแบน
//   points = point ตามกติกา (ใช้เป็นค่าเริ่มต้นของฟอร์มแก้ไข)
//   grantPoints + grants = point ที่ admin ส่ง (+) หรือหัก (-) ย้อนหลังให้วันนั้น พร้อมเวลาที่กด
//   point ของวันนั้นทั้งหมด = points + grantPoints
// PUT JSON { userId, date, total, award }
//   admin ตั้งยอดโดดรวมของวันนั้นใหม่ (แทนที่รอบเดิมของวันนั้นด้วยรอบเดียว)
//   ถ้ายอด >= เป้าของวันนั้น จะบันทึกถึงเป้า (ปฏิทินผู้เล่นขึ้นติ๊กเขียว)
//     award = true ให้ 50 point / award = false ได้แค่ยอดโดด ไม่ได้ point
//   ถ้ายอด < เป้า จะลบบันทึกถึงเป้า วันนั้นไม่นับเป็นวันที่ได้ point และดึง point ของวันนั้นคืน
//   point ของวันนั้นก่อนแก้ (ตามกติกา 100 คนแรก หรือที่ admin เคยตั้ง) ถูกคิดส่วนต่างให้ผู้เล่นทุกครั้ง
//   รายการหัก point (ลบ 50) ของวันนั้นถูกล้างทิ้ง เพราะผลของวันถูกตั้งใหม่ทั้งหมด
//   goal_hits ที่ admin ตั้งจะมี adminEdited = true หน้าสรุปของ admin ใช้ award นี้แทนกติกา 100 คนแรก
// PATCH JSON { userId, date, amount }
//   admin ส่ง point ให้ผู้เล่นสำหรับวันนั้น (ย้อนหลังได้) บวกเข้า users.points ทันที
//   และบันทึกลง point_grants ให้ผู้เล่นเห็น popup แจ้งจำนวนที่ได้รับ (ดู /api/notices)
//   รายการนี้ถูกรวมเข้า point ของวัน / สัปดาห์ / เดือนนั้นในหน้า admin
// DELETE JSON { userId, date }
//   admin ลบ 50 point ของวันนั้น (ย้อนหลังได้) หักจาก users.points
//   หักได้ไม่เกิน point ของวันนั้น และไม่เกินที่ผู้เล่นมี (ต่ำสุด 0)
//   บันทึกลง point_grants เป็นจำนวนติดลบ ผู้เล่นจะเห็น popup แจ้งการถูกหัก point (ดู /api/notices)
//   รายการนี้ถูกรวมเข้า point ของวัน / สัปดาห์ / เดือนนั้นในหน้า admin เป็นค่าลบ
// POST FormData { userId, date, kind: "first-of-day" | "near-goal", photo }
//   admin อัปโหลดรูปยืนยันแทนที่รูปเดิมของวันนั้น

const noStore = { "Cache-Control": "no-store" };

const fail = (error: string, status: number) =>
  NextResponse.json({ error }, { status, headers: noStore });

const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const GRANT_MAX = 100000;
const KINDS = ["first-of-day", "near-goal"] as const;
type Kind = (typeof KINDS)[number];
const EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

type SnapshotDoc = {
  userId: ObjectId | string;
  date: string;
  kind: Kind;
  imageUrl: string;
};

const userIdOk = (v: unknown): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= 64;

const findUser = (db: Awaited<ReturnType<typeof getDb>>, userId: string) =>
  db.collection("users").findOne({
    _id: (ObjectId.isValid(userId) ? new ObjectId(userId) : userId) as ObjectId,
  });

// point ตามกติกาของวันนั้น (ไม่รวมที่ admin ส่ง/หัก)
// วันที่อยู่ใน RULE_POINTS_FROM ไม่ใช้ award ที่ระบบบันทึกตอนถึงเป้า (ใช้เฉพาะที่ admin ตั้งเอง)
// เพราะ live.points คิดตามเวลาเริ่มนับ point ของวันนั้นไว้แล้ว
const dayBaseOf = (
  live: { points: number } | undefined,
  hit: Record<string, unknown> | null,
  date: string
) => {
  if (!live) return 0;
  if (date in RULE_POINTS_FROM && hit?.adminEdited !== true) {
    return live.points;
  }
  return typeof hit?.award === "number" ? hit.award : live.points;
};

async function uploadToDrive(
  file: File,
  kind: Kind,
  username: string,
  date: string
): Promise<{ imageUrl: string; fileId: string } | null> {
  const GAS_URL = process.env.GOOGLE_APPS_SCRIPT_URL;
  if (!GAS_URL) {
    console.error("admin user-day: GOOGLE_APPS_SCRIPT_URL is not set");
    return null;
  }
  try {
    const buf = await file.arrayBuffer();
    const fileBase64 = Buffer.from(buf).toString("base64");
    const ext = EXT[file.type] ?? "jpg";
    const safeUser = username.replace(/[^\w\-]/g, "_");
    const fileName = `${safeUser}_${date}.${ext}`;

    const res = await fetch(GAS_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      redirect: "follow",
      body: JSON.stringify({
        fileBase64,
        fileName,
        fileType: file.type,
        subfolder: kind,
        overwrite: true,
      }),
    });
    const j = (await res.json()) as {
      success?: boolean;
      imageUrl?: string;
      fileId?: string;
    };
    if (j.success && j.imageUrl) {
      return { imageUrl: j.imageUrl, fileId: j.fileId ?? "" };
    }
    console.error("admin user-day: apps script returned failure", j);
    return null;
  } catch (e) {
    console.error("admin user-day: upload via Apps Script failed", e);
    return null;
  }
}

export async function GET(req: Request) {
  await connection();
  try {
    if (!(await isAdminSession())) return fail("ไม่ได้รับอนุญาต", 401);

    const url = new URL(req.url);
    const userId = url.searchParams.get("userId") ?? "";
    const date = url.searchParams.get("date");
    if (!userIdOk(userId)) return fail("userId ไม่ถูกต้อง", 400);
    if (!validYmd(date)) return fail("วันที่ไม่ถูกต้อง", 400);

    const db = await getDb();
    const start = dayStartOf(date);

    // ยอดรวมและอันดับของวันนั้น ใช้ตัวคำนวณเดียวกับตารางรายวัน ตัวเลขจึงตรงกัน
    const [entries, bannedList] = await Promise.all([
      computeDay(db, start),
      computeDayBanned(db, start),
    ]);
    const live = entries.find((e) => e.userId === userId);
    const bannedMe = bannedList.find((e) => e.userId === userId);

    // employeeId อ่านจาก user doc โดยตรง เหมือน user-month
    const userDoc = await findUser(db, userId);

    // วันที่ไม่มีรอบกระโดด: ใช้ข้อมูลผู้เล่นจาก users ให้ admin เติมย้อนหลังได้
    const me =
      live ??
      bannedMe ??
      (userDoc
        ? {
            userId,
            name: String(userDoc.nickname ?? userDoc.display ?? "?"),
            username: String(userDoc.username ?? ""),
            avatarUrl: avatarOf(userDoc as Record<string, unknown>),
            org: orgFromUser(userDoc as Record<string, unknown>),
            total: 0,
            rounds: 0,
          }
        : null);
    if (!me) return fail("ไม่พบผู้เล่น", 404);

    // แบนที่จะแสดง: แบนของวันนั้น ถ้าไม่มีให้ใช้แบนที่ยังมีผลอยู่ (แบนข้ามวัน)
    const dayBans = await bansOfDay(db, date);
    const dayBan = dayBans.find((b) => String(b.userId) === userId) ?? null;
    const ban = dayBan ?? (await activeBanOf(db, userId));

    const employeeId = userDoc
      ? employeeIdOf(userDoc as Record<string, unknown>)
      : null;

    // บันทึกถึงเป้าของวันนั้น (ถ้า admin ตั้ง point เอง ใช้ค่าจริงที่บันทึกไว้)
    const hit = await db
      .collection("goal_hits")
      .findOne({ userId: { $in: idVariants(userId) }, day: date });
    const points = dayBaseOf(live, hit, date);

    // point ที่ admin ส่ง (+) / หัก (-) ย้อนหลังให้วันนั้น
    const grantSum =
      (await grantsByDay(db, date, date)).get(date)?.get(String(me.userId)) ??
      null;

    // userId ใน snapshots เก็บเป็น ObjectId หรือ string รองรับทั้งสองแบบ
    const ids: (ObjectId | string)[] = [userId];
    if (ObjectId.isValid(userId)) ids.unshift(new ObjectId(userId));

    const rows = await db
      .collection<SnapshotDoc>("snapshots")
      .find({ userId: { $in: ids }, date })
      .toArray();

    const pick = (kind: SnapshotDoc["kind"]) =>
      rows.find((r) => r.kind === kind)?.imageUrl ?? null;

    return NextResponse.json(
      {
        date,
        user: {
          userId: me.userId,
          name: me.name,
          username: me.username,
          employeeId,
          avatarUrl: me.avatarUrl,
          org: me.org,
        },
        total: me.total,
        rounds: me.rounds,
        goal: live ? live.goal : goalOfDate(date),
        goalRank: live ? live.goalRank : null,
        points,
        awarded: points > 0,
        grantPoints: grantSum?.amount ?? 0,
        grants: grantSum?.items ?? [],
        snapshots: {
          start: pick("first-of-day"),
          end: pick("near-goal"),
        },
        ban: ban ? publicBan(ban) : null,
      },
      { headers: noStore }
    );
  } catch (e) {
    console.error("admin user-day GET failed", e);
    return fail("เซิร์ฟเวอร์ผิดพลาด", 500);
  }
}

// ตั้งยอดโดดรวมของวันนั้นใหม่
export async function PUT(req: Request) {
  await connection();
  try {
    if (!(await isAdminSession())) return fail("ไม่ได้รับอนุญาต", 401);

    let b: Record<string, unknown>;
    try {
      b = (await req.json()) as Record<string, unknown>;
    } catch {
      return fail("ข้อมูลไม่ถูกต้อง", 400);
    }

    const userId = b.userId;
    const date = b.date;
    const total = b.total;
    const award = b.award === true;
    if (!userIdOk(userId)) return fail("userId ไม่ถูกต้อง", 400);
    if (!validYmd(date)) return fail("วันที่ไม่ถูกต้อง", 400);
    if (date > ymdOf(Date.now())) return fail("แก้ไขวันที่ยังไม่มาไม่ได้", 400);
    if (
      typeof total !== "number" ||
      !Number.isInteger(total) ||
      total < 0 ||
      total > 100000
    ) {
      return fail("จำนวนครั้งต้องเป็นเลข 0 – 100,000", 400);
    }

    const db = await getDb();
    const userDoc = await findUser(db, userId);
    if (!userDoc) return fail("ไม่พบผู้เล่น", 404);
    const uidStr = String(userDoc._id);

    // วันที่ถูกแบนถูกตัดคะแนนทั้งวัน ต้องปลดแบนก่อนถึงจะแก้ได้
    const dayBans = await bansOfDay(db, date);
    if (dayBans.some((x) => String(x.userId) === userId)) {
      return fail("ผู้เล่นถูกแบนในวันนี้ ต้องปลดแบนก่อนแก้ไข", 409);
    }

    const ids = idVariants(userId);
    const start = dayStartOf(date);
    const range = {
      userId: { $in: ids },
      ts: { $gte: start, $lt: start + DAY_MS },
    };

    // point ของวันนี้ที่ผู้เล่นได้อยู่ก่อนแก้ (ตามกติกา 100 คนแรก) ต้องคำนวณก่อนลบรอบกระโดดเดิม
    // ใช้เมื่อบันทึกถึงเป้าเดิมไม่มี award เก็บไว้ (ผู้เล่นถึงเป้าเองตามปกติ)
    const before = (await computeDay(db, start)).find(
      (e) => e.userId === uidStr || e.userId === userId
    );

    // userId ในรอบกระโดดต้องเป็นชนิดเดียวกับที่ฝั่งผู้ใช้บันทึก (/api/sessions ค้นด้วย user.id ตรงตัว)
    const sample = await db
      .collection("jumps")
      .findOne({ userId: { $in: ids } }, { projection: { userId: 1 } });
    const uid: unknown = sample ? sample.userId : String(userDoc._id);

    // 1) แทนที่รอบทั้งหมดของวันนั้นด้วยรอบเดียว (เวลา 12:00 น. ไทย อยู่ในวันเกมเดียวกันแน่นอน)
    await db.collection("jumps").deleteMany(range);
    await db.collection("dept_jumps").deleteMany(range);

    const ts = start + 12 * 3600e3;
    if (total > 0) {
      await db.collection("jumps").insertOne({
        userId: uid,
        ts,
        total,
        durationMs: 60_000,
        perMin: 0,
        best: 0,
        mode: "count",
        kcal: Math.round(total * 0.1),
        adminEdited: true,
      });

      const departmentId =
        (userDoc as Record<string, unknown>).departmentId ?? null;
      const branchId = (userDoc as Record<string, unknown>).branchId ?? null;
      if (departmentId != null || branchId != null) {
        await db.collection("dept_jumps").insertOne({
          userId: uid,
          departmentId,
          branchId,
          ts,
          total,
        });
      }
    }

    // 2) บันทึกถึงเป้า + point
    const goal = goalOfDate(date);
    const reached = total >= goal;
    const hits = db.collection("goal_hits");
    const hit = await hits.findOne({ userId: { $in: ids }, day: date });
    // point เดิมของวันนี้ = award ที่บันทึกไว้ ถ้าไม่มีใช้ point ตามกติกาก่อนแก้
    const old =
      hit && typeof hit.award === "number" ? hit.award : (before?.basePoints ?? 0);
    let want = 0;

    if (reached) {
      want = award ? POINT_REWARD : 0;
      if (hit) {
        // ติดธง adminEdited เสมอ ให้หน้าสรุปของ admin ใช้ award ที่ admin ตั้ง (รวมกรณีไม่ให้ point)
        await hits.updateOne(
          { _id: hit._id },
          { $set: { award: want, adminEdited: true } }
        );
      } else {
        // จองลำดับต่อท้ายของวันนั้น (คนที่ถึงเป้าจริงก่อนหน้ายังได้ลำดับเดิม)
        const res = await db
          .collection<{ _id: string; seq: number }>("goal_counters")
          .findOneAndUpdate(
            { _id: date },
            { $inc: { seq: 1 } },
            { upsert: true, returnDocument: "after" }
          );
        const doc = (res && "value" in (res as object)
          ? (res as unknown as { value: { seq: number } | null }).value
          : res) as { seq: number } | null;
        await hits.insertOne({
          userId: uid,
          day: date,
          seq: doc?.seq ?? 1,
          reachedAt: ts,
          award: want,
          adminEdited: true,
        });
      }
    } else if (hit) {
      // ไม่ถึงเป้า: ลบบันทึกถึงเป้า วันนี้ไม่นับเป็นวันที่ได้ point
      await hits.deleteOne({ _id: hit._id });
    }

    // รายการหัก point (ลบ 50) ของวันนั้นถูกล้างทิ้งเพราะผลของวันถูกตั้งใหม่ทั้งหมด
    // point ที่เคยถูกหักไปแล้วต้องคืนให้ครบ (ไม่ว่าจะหักจาก point ตามกติกาหรือจาก point ที่ admin ส่ง)
    // ไม่งั้นรายการส่ง (+) ยังค้างในหน้า admin แต่รายการหัก (-) หายไป และ point ผู้เล่นไม่ตรงกัน
    // (point ที่ admin ส่งเพิ่ม (+) ไม่ถูกแตะต้อง)
    const grantsCol = db.collection("point_grants");
    const deductRows = await grantsCol
      .find({ userId: uidStr, day: date, amount: { $lt: 0 } })
      .toArray();
    const deducted = deductRows.reduce(
      (a, r) => a + Math.abs(Number(r.amount) || 0),
      0
    );
    // point ของวันนี้ที่ผู้เล่นถืออยู่ = old - deducted (+ ส่วนที่ admin ส่ง ซึ่งไม่เปลี่ยน)
    // หลังล้างรายการหัก ต้องเป็น want => ส่วนต่าง = want - old + deducted
    const delta = want - old + deducted;
    if (delta > 0) {
      await addUserPoints(uid, delta);
    } else if (delta < 0) {
      // ดึง point คืน แต่ไม่ให้ยอดผู้เล่นติดลบ (หักเท่าที่มี ต่ำสุด 0)
      await deductUserPoints(uid, -delta);
    }
    if (deductRows.length > 0) {
      await grantsCol.deleteMany({ _id: { $in: deductRows.map((r) => r._id) } });
    }

    return NextResponse.json(
      { ok: true, total, reached, awarded: want > 0 },
      { headers: noStore }
    );
  } catch (e) {
    console.error("admin user-day PUT failed", e);
    return fail("เซิร์ฟเวอร์ผิดพลาด", 500);
  }
}

// ส่ง point ให้ผู้เล่นสำหรับวันนั้น (ย้อนหลังได้) แล้วให้ผู้เล่นเห็น popup แจ้งจำนวนที่ได้รับ
export async function PATCH(req: Request) {
  await connection();
  try {
    if (!(await isAdminSession())) return fail("ไม่ได้รับอนุญาต", 401);

    let b: Record<string, unknown>;
    try {
      b = (await req.json()) as Record<string, unknown>;
    } catch {
      return fail("ข้อมูลไม่ถูกต้อง", 400);
    }

    const userId = b.userId;
    const date = b.date;
    const amount = b.amount;
    if (!userIdOk(userId)) return fail("userId ไม่ถูกต้อง", 400);
    if (!validYmd(date)) return fail("วันที่ไม่ถูกต้อง", 400);
    if (date > ymdOf(Date.now())) return fail("ส่ง point ให้วันที่ยังไม่มาไม่ได้", 400);
    if (
      typeof amount !== "number" ||
      !Number.isInteger(amount) ||
      amount < 1 ||
      amount > GRANT_MAX
    ) {
      return fail("จำนวน point ต้องเป็นเลขจำนวนเต็ม 1 – 100,000", 400);
    }

    const db = await getDb();
    const userDoc = await findUser(db, userId);
    if (!userDoc) return fail("ไม่พบผู้เล่น", 404);

    await addUserPoints(userDoc._id, amount);
    await db.collection("point_grants").insertOne({
      userId: String(userDoc._id),
      day: date,
      amount,
      createdAt: Date.now(),
      seen: false,
    });

    return NextResponse.json({ ok: true, amount }, { headers: noStore });
  } catch (e) {
    console.error("admin user-day PATCH failed", e);
    return fail("เซิร์ฟเวอร์ผิดพลาด", 500);
  }
}

// ลบ 50 point ของวันนั้น (ย้อนหลังได้) แล้วให้ผู้เล่นเห็น popup แจ้งการถูกหัก point
export async function DELETE(req: Request) {
  await connection();
  try {
    if (!(await isAdminSession())) return fail("ไม่ได้รับอนุญาต", 401);

    let b: Record<string, unknown>;
    try {
      b = (await req.json()) as Record<string, unknown>;
    } catch {
      return fail("ข้อมูลไม่ถูกต้อง", 400);
    }

    const userId = b.userId;
    const date = b.date;
    if (!userIdOk(userId)) return fail("userId ไม่ถูกต้อง", 400);
    if (!validYmd(date)) return fail("วันที่ไม่ถูกต้อง", 400);
    if (date > ymdOf(Date.now())) return fail("หัก point วันที่ยังไม่มาไม่ได้", 400);

    const db = await getDb();
    const userDoc = await findUser(db, userId);
    if (!userDoc) return fail("ไม่พบผู้เล่น", 404);
    const uidStr = String(userDoc._id);

    // วันที่ถูกแบนถูกตัดคะแนนและดึง point คืนไปแล้ว ไม่ต้องหักซ้ำ
    const dayBans = await bansOfDay(db, date);
    if (dayBans.some((x) => String(x.userId) === userId || String(x.userId) === uidStr)) {
      return fail("ผู้เล่นถูกแบนในวันนี้ point ของวันนั้นถูกตัดอยู่แล้ว", 409);
    }

    // point ของวันนั้นตอนนี้ = ตามกติกา (หรือที่ admin ตั้ง) + ที่ admin ส่ง/หักไปแล้ว
    const entries = await computeDay(db, dayStartOf(date));
    const live = entries.find((e) => e.userId === userId || e.userId === uidStr);
    const hit = await db
      .collection("goal_hits")
      .findOne({ userId: { $in: idVariants(userId) }, day: date });
    const base = dayBaseOf(live, hit, date);
    const grantNet =
      (await grantsByDay(db, date, date)).get(date)?.get(uidStr)?.amount ?? 0;
    const dayNet = base + grantNet;
    if (dayNet <= 0) return fail("วันนั้นผู้เล่นไม่มี point ให้ลบ", 409);

    // หักได้ไม่เกิน 50, ไม่เกิน point ของวันนั้น และไม่เกินที่ผู้เล่นมี (ต่ำสุด 0)
    const deducted = await deductUserPoints(
      userDoc._id,
      Math.min(POINT_REWARD, dayNet)
    );
    if (deducted <= 0) return fail("ผู้เล่นไม่มี point ให้หัก", 409);

    // บันทึกเป็นจำนวนติดลบ: ถูกรวมเข้า point ของวัน/สัปดาห์/เดือนนั้นในหน้า admin
    // และผู้เล่นจะเห็น popup แจ้งการถูกหัก (ดู /api/notices)
    await db.collection("point_grants").insertOne({
      userId: uidStr,
      day: date,
      amount: -deducted,
      createdAt: Date.now(),
      seen: false,
      adminDeduct: true,
    });

    return NextResponse.json(
      { ok: true, deducted, requested: POINT_REWARD },
      { headers: noStore }
    );
  } catch (e) {
    console.error("admin user-day DELETE failed", e);
    return fail("เซิร์ฟเวอร์ผิดพลาด", 500);
  }
}

// อัปโหลดรูปยืนยันแทนที่รูปเดิมของวันนั้น
export async function POST(req: Request) {
  await connection();
  try {
    if (!(await isAdminSession())) return fail("ไม่ได้รับอนุญาต", 401);

    let fd: FormData;
    try {
      fd = await req.formData();
    } catch {
      return fail("ข้อมูลไม่ถูกต้อง", 400);
    }

    const userId = fd.get("userId");
    const date = fd.get("date");
    const kindRaw = fd.get("kind");
    const photo = fd.get("photo");
    if (!userIdOk(userId)) return fail("userId ไม่ถูกต้อง", 400);
    if (!validYmd(date)) return fail("วันที่ไม่ถูกต้อง", 400);
    if (typeof kindRaw !== "string" || !KINDS.includes(kindRaw as Kind)) {
      return fail("ชนิดรูปไม่ถูกต้อง", 400);
    }
    const kind = kindRaw as Kind;
    if (!(photo instanceof File) || photo.size === 0) {
      return fail("ไม่พบไฟล์รูป", 400);
    }
    if (!EXT[photo.type]) return fail("ไฟล์ต้องเป็นรูป JPG, PNG หรือ WebP", 400);
    if (photo.size > PHOTO_MAX_BYTES) {
      return fail("ขนาดไฟล์รูปภาพต้องไม่เกิน 5MB", 400);
    }

    const db = await getDb();
    const userDoc = await findUser(db, userId);
    if (!userDoc) return fail("ไม่พบผู้เล่น", 404);

    const up = await uploadToDrive(
      photo,
      kind,
      String(userDoc.username ?? "user"),
      date
    );
    if (!up) return fail("อัปโหลดรูปไม่สำเร็จ ลองใหม่อีกครั้ง", 502);

    // userId ใน snapshots เป็น ObjectId หรือ string รองรับทั้งสองแบบ แล้วแทนที่รูปเดิม
    const ids: (ObjectId | string)[] = [userId];
    if (ObjectId.isValid(userId)) ids.unshift(new ObjectId(userId));

    await db.collection("snapshots").updateOne(
      { userId: { $in: ids }, date, kind },
      {
        $set: {
          imageUrl: up.imageUrl,
          driveFileId: up.fileId,
          createdAt: new Date(),
          adminEdited: true,
        },
        $setOnInsert: { userId: userDoc._id },
      },
      { upsert: true }
    );

    return NextResponse.json(
      { ok: true, imageUrl: up.imageUrl, date, kind },
      { headers: noStore }
    );
  } catch (e) {
    console.error("admin user-day POST failed", e);
    return fail("เซิร์ฟเวอร์ผิดพลาด", 500);
  }
}