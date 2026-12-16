import { ObjectId } from "mongodb";
import { getDb } from "./mongodb";

const toId = (id: unknown) =>
  typeof id === "string" && ObjectId.isValid(id) ? new ObjectId(id) : id;

export async function getUserPoints(userId: unknown): Promise<number> {
  try {
    const db = await getDb();
    const u = await db
      .collection("users")
      .findOne({ _id: toId(userId) as any }, { projection: { points: 1 } });
    return typeof u?.points === "number" ? u.points : 0;
  } catch (e) {
    console.error("getUserPoints failed", e);
    return 0;
  }
}

export async function addUserPoints(userId: unknown, amount: number) {
  const db = await getDb();
  const r = await db
    .collection("users")
    .updateOne({ _id: toId(userId) as any }, { $inc: { points: amount } });
  if (r.matchedCount === 0) console.error("addUserPoints: user not found", userId);
}

// หัก point ได้ไม่เกินที่ผู้เล่นมี (ต่ำสุด 0) คืนจำนวนที่หักจริง (0 = ไม่มี point ให้หัก)
export async function deductUserPoints(
  userId: unknown,
  amount: number
): Promise<number> {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const db = await getDb();
  const users = db.collection("users");
  const _id = toId(userId) as any;

  // อ่านยอดปัจจุบัน แล้วหักด้วยเงื่อนไขว่ายอดต้องยังพอ กันหักเกินเมื่อมีคำสั่งซ้อนกัน
  for (let i = 0; i < 3; i++) {
    const u = await users.findOne({ _id }, { projection: { points: 1 } });
    const cur = typeof u?.points === "number" ? u.points : 0;
    const d = Math.min(amount, cur);
    if (d <= 0) return 0;
    const r = await users.updateOne(
      { _id, points: { $gte: d } },
      { $inc: { points: -d } }
    );
    if (r.matchedCount > 0) return d;
  }
  console.error("deductUserPoints: retries exhausted", userId);
  return 0;
}