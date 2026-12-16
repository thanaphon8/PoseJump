"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { APP_SHORT, ICONS, Icon, Logo } from "./auth-shared";

// popup แจ้งผู้เล่นว่าผู้ดูแลส่ง point ให้ (amount เป็นบวก) หรือหัก point (amount เป็นลบ) พร้อมจำนวน
// ดึงจาก GET /api/notices (เฉพาะที่ยังไม่เคยเห็น) แล้วยืนยันด้วย POST /api/notices เมื่อผู้เล่นกดปิด
// ตรวจตอนเปิดแอป ทุก 1 นาที และตอนกลับมาเปิดแท็บ

type Grant = { id: string; day: string; amount: number };

const fmtNum = (n: number) => n.toLocaleString("en-US");

const fmtDay = (ymd: string) =>
  new Date(`${ymd}T00:00:00Z`).toLocaleDateString("th-TH", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });

export default function GrantNotice({
  onPoints,
}: {
  // อัปเดตแต้มรวมบนหน้าจอเมื่อมี point เข้าใหม่
  onPoints?: (points: number) => void;
}) {
  const [queue, setQueue] = useState<Grant[]>([]);
  // id ที่เคยดึงมาแล้วในหน้านี้ กันเด้งซ้ำระหว่างรอการยืนยัน
  const knownRef = useRef<Set<string>>(new Set());
  const onPointsRef = useRef(onPoints);
  useEffect(() => {
    onPointsRef.current = onPoints;
  });

  const check = useCallback(async () => {
    try {
      const r = await fetch("/api/notices", { cache: "no-store" });
      if (!r.ok) return;
      const d = (await r.json()) as { grants?: Grant[]; points?: number | null };
      const fresh = (d.grants ?? []).filter((g) => !knownRef.current.has(g.id));
      if (fresh.length === 0) return;
      fresh.forEach((g) => knownRef.current.add(g.id));
      setQueue((q) => [...q, ...fresh]);
      if (typeof d.points === "number") onPointsRef.current?.(d.points);
    } catch {}
  }, []);

  useEffect(() => {
    check();
    const t = setInterval(check, 60000);
    const onVis = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [check]);

  const cur = queue[0];
  if (!cur) return null;

  // amount ติดลบ = ผู้ดูแลหัก point
  const neg = cur.amount < 0;

  const close = () => {
    fetch("/api/notices", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids: [cur.id] }),
    }).catch(() => {});
    setQueue((q) => q.slice(1));
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={neg ? "ถูกหัก point" : "ได้รับ point"}
      className="pj-in fixed inset-0 z-[70] flex items-center justify-center bg-[#1B2A21]/90 p-5"
    >
      <div className="relative w-full max-w-sm rounded-[32px] bg-[#F3F6EC] p-6 text-center text-[#1B2A21] shadow-2xl">
        <div className="flex flex-col items-center gap-1 text-[15px] font-bold tracking-tight text-[#3F5E1F]">
          <Logo size={56} />
          <span className="leading-tight">{APP_SHORT}</span>
        </div>
        <span
          className={`pj-stamp mx-auto mt-4 flex h-20 w-20 items-center justify-center rounded-full ring-8 ${
            neg
              ? "bg-[#FDE8E6] text-[#D92D20] ring-[#FDE8E6]/60"
              : "bg-[#C9F25B] text-[#1B2A21] ring-[#C9F25B]/40"
          }`}
        >
          <Icon d={ICONS.star} size={44} fill />
        </span>
        <h2 className="mt-4 text-[24px] font-bold leading-tight">
          {neg ? "คุณถูกหัก point" : "คุณได้รับ point!"}
        </h2>
        <p className="mt-1 text-[14px] text-[#6B7A6E]">
          {neg
            ? `ผู้ดูแลหัก point ของคุณสำหรับวันที่ ${fmtDay(cur.day)}`
            : `ผู้ดูแลส่ง point ให้คุณสำหรับวันที่ ${fmtDay(cur.day)}`}
        </p>
        <div className="mt-4 rounded-3xl bg-[#1B2A21] py-4 text-white">
          <div
            className={`text-[56px] font-semibold leading-none tabular-nums tracking-tight ${
              neg ? "text-[#FDA29B]" : "text-[#C9F25B]"
            }`}
          >
            {neg ? "−" : "+"}
            {fmtNum(Math.abs(cur.amount))}
          </div>
          <div className="mt-1 text-[14px] text-white/70">point</div>
        </div>
        {queue.length > 1 && (
          <p className="mt-3 text-[12px] text-[#6B7A6E]">
            ยังมีอีก {queue.length - 1} รายการ
          </p>
        )}
        <button
          onClick={close}
          className="mt-5 h-14 w-full rounded-full bg-[#C9F25B] text-[17px] font-semibold transition-all active:scale-[0.98] active:bg-[#B8E348]"
        >
          {queue.length > 1 ? "ถัดไป" : "รับทราบ"}
        </button>
      </div>
    </div>
  );
}