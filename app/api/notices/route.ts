import { NextResponse, connection } from "next/server";
import { ObjectId } from "mongodb";
import { currentUser } from "../../../lib/auth";
import { getDb } from "../../../lib/mongodb";
import { getUserPoints } from "../../../lib/points";

// วางที่ app/api/notices/route.ts
// GET  คืน point ที่ผู้ดูแลส่งให้และผู้เล่นยังไม่เคยเห็น (ไว้ให้หน้าแอปเด้ง popup) พร้อม point รวมล่าสุด
// POST { ids: string[] } ยืนยันว่าผู้เล่นเห็นแล้ว จะไม่เด้งซ้ำ

const noStore = { "Cache-Control": "no-store" };

const unauthorized = () =>
  NextResponse.json({ error: "กรุณาเข้าสู่ระบบ" }, { status: 401, headers: noStore });

export async function GET() {
  await connection();
  try {
    const u = await currentUser();
    if (!u) return unauthorized();

    const db = await getDb();
    const rows = await db
      .collection("point_grants")
      .find({ userId: String(u.id), seen: false })
      .sort({ createdAt: 1 })
      .limit(20)
      .toArray();

    const grants = rows.map((r) => ({
      id: String(r._id),
      day: String(r.day),
      amount: Number(r.amount) || 0,
    }));
    const points = grants.length > 0 ? await getUserPoints(u.id) : null;

    return NextResponse.json({ grants, points }, { headers: noStore });
  } catch (e) {
    console.error("notices GET failed", e);
    return NextResponse.json(
      { error: "เซิร์ฟเวอร์ผิดพลาด" },
      { status: 500, headers: noStore }
    );
  }
}

export async function POST(req: Request) {
  await connection();
  try {
    const u = await currentUser();
    if (!u) return unauthorized();

    let b: { ids?: unknown };
    try {
      b = (await req.json()) as { ids?: unknown };
    } catch {
      return NextResponse.json({ error: "ข้อมูลไม่ถูกต้อง" }, { status: 400, headers: noStore });
    }
    const ids = Array.isArray(b.ids)
      ? b.ids.filter((x): x is string => typeof x === "string" && ObjectId.isValid(x))
      : [];
    if (ids.length === 0) return NextResponse.json({ ok: true }, { headers: noStore });

    const db = await getDb();
    await db
      .collection("point_grants")
      .updateMany(
        { _id: { $in: ids.map((x) => new ObjectId(x)) }, userId: String(u.id) },
        { $set: { seen: true, seenAt: Date.now() } }
      );

    return NextResponse.json({ ok: true }, { headers: noStore });
  } catch (e) {
    console.error("notices POST failed", e);
    return NextResponse.json(
      { error: "เซิร์ฟเวอร์ผิดพลาด" },
      { status: 500, headers: noStore }
    );
  }
}